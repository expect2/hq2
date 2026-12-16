import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import { getHq2Paths } from "../shared/paths.js";
import {
  type AllowedImageMimeType,
  type FirstDraftNotice,
  type PageActor,
  type PageApplyItemResult,
  type PageApplyOp,
  type PageApplyReceipt,
  type PageApplyRequest,
  type PageAsk,
  type PageAskTask,
  type PageAssetMeta,
  type PageBackupBundle,
  type PageBlock,
  type PageBlockInput,
  type PageChangeEvent,
  type PageChangeKind,
  type PageComment,
  type PageCommentDelivery,
  type PageCommentDeliveryRef,
  type PageCommentThread,
  type PageDecisionResult,
  type PageDocumentState,
  type PageInvite,
  type PageMember,
  type PageProposal,
  type PageReadRequest,
  type PageReadResult,
  type PageRevision,
  type PageRole,
  type PageRunMetrics,
  type PageRunReceipt,
  type PageRunResult,
  type PersistedPageIndex,
  type PostCommitDispatchIntent,
  type RestoreRevisionResult,
  type RevisionKind,
  type StandingTeamAdmission,
  type TableBlock,
  type TableCell,
  type TableCellProposalItem,
  type TableColumnType,
  type TableData,
  type TableRow,
  type ThreadBinding,
  type ThreadPageResolution,
  PageAuthorityError,
} from "./types.js";

const ALLOWED_IMAGE_MIMES: ReadonlySet<string> = new Set<AllowedImageMimeType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export function detectImageMimeType(bytes: Uint8Array | Buffer): AllowedImageMimeType | null {
  if (!bytes || bytes.byteLength < 3) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a or GIF89a
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function decodeAndValidateImageBase64(
  bytesBase64: string,
  declaredMimeType: string | undefined,
  maxAssetBytes: number,
): { bytes: Buffer; mimeType: AllowedImageMimeType } {
  if (declaredMimeType !== undefined && !ALLOWED_IMAGE_MIMES.has(declaredMimeType)) {
    throw new PageAuthorityError(
      "unsupported_media_type",
      `Unsupported asset MIME type "${declaredMimeType}". Allowed: PNG, JPEG, WebP, GIF.`,
      415,
    );
  }
  const cleaned = bytesBase64.replace(/\s+/g, "");
  if (!cleaned) {
    throw new PageAuthorityError("empty_asset", "Asset cannot be empty.", 400);
  }
  if (cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new PageAuthorityError("invalid_block", "Image bytesBase64 is not valid base64.", 400);
  }
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.byteLength === 0) {
    throw new PageAuthorityError("empty_asset", "Asset cannot be empty.", 400);
  }
  if (bytes.byteLength > maxAssetBytes) {
    throw new PageAuthorityError(
      "asset_too_large",
      `Asset size ${bytes.byteLength} exceeds maximum ${maxAssetBytes} bytes.`,
      413,
    );
  }
  const detected = detectImageMimeType(bytes);
  if (!detected) {
    throw new PageAuthorityError(
      "unsupported_media_type",
      "Asset bytes do not match a supported image format (PNG, JPEG, WebP, GIF).",
      415,
    );
  }
  if (declaredMimeType !== undefined && declaredMimeType !== detected) {
    throw new PageAuthorityError(
      "unsupported_media_type",
      `Asset bytes (${detected}) do not match declared MIME type "${declaredMimeType}".`,
      415,
    );
  }
  return { bytes, mimeType: detected };
}

const ALLOWED_BLOCK_TYPES = new Set<PageBlock["type"]>([
  "paragraph",
  "heading",
  "list",
  "code",
  "callout",
  "options",
  "diagram",
  "image",
  "table",
]);

const SINGLE_VALUE_COLUMN_TYPES = new Set<TableColumnType>([
  "number",
  "checkbox",
  "status",
  "link",
  "participant",
]);

const MAX_APPLY_OPS = 100;
export const DEFAULT_MAX_ASSET_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_AGENT_TO_AGENT_TURNS = 3;
const HEARTBEAT_STALE_MS = 30_000;
const COMMENT_DELIVERY_LEASE_MS = 120_000;
const INACTIVITY_CHECKPOINT_MS = 5 * 60 * 1000;
const INTERVAL_CHECKPOINT_MS = 30 * 60 * 1000;

export interface PageAuthorityStoreOptions {
  dataDir?: string;
  maxAssetBytes?: number;
  now?: () => number;
  /** Operational log callback — NEVER receives page text, prompts, or invite tokens. */
  log?: (entry: {
    event: string;
    pageId?: string;
    actorId?: string;
    opId?: string;
    outcome: string;
  }) => void;
  /** Invoked whenever a member is removed or downgraded so live WS rooms can disconnect immediately. */
  onMemberRevoked?: (pageId: string, actorId: string) => void;
  /** Invoked whenever a page state changes (for live WS broadcast). */
  onPageEvent?: (
    pageId: string,
    event: {
      type: string;
      seq: number;
      docGeneration: number;
      payload?: unknown;
      yjsUpdateBase64?: string;
    },
  ) => void;
  /** Invoked after durable commit whenever Ask tasks produce PostCommitDispatchIntents. */
  onDispatchIntents?: (intents: PostCommitDispatchIntent[]) => void;
}

export interface AskDispatchContext {
  pageId: string;
  title: string;
  seq: number;
  docGeneration: number;
  ask: PageAsk;
  targetBlocks: Array<{
    blockId: string;
    type: PageBlock["type"];
    version: number;
    excerpt: string;
  }>;
  targetTable?: {
    blockId: string;
    tableId: string;
    title?: string;
    columns: Array<{ colId: string; name: string; type: TableColumnType; options?: string[] }>;
    rows: Array<{
      rowId: string;
      cells: Record<string, { value: unknown; version: number }>;
    }>;
  };
}

export interface PageApplyInternalOptions {
  /** The initial binding came from a public client, outside the daemon's Board resolution. */
  unverifiedThreadBinding?: boolean;
  /**
   * Optional Code Mode `page_run` receipt metadata persisted atomically in the EXACT SAME
   * disk write as proposals, task records, item outcomes, and opReceipt — strictly BEFORE
   * publishing in-memory state or emitting `page.applied`.
   */
  runReceipt?: {
    requestHash: string;
    result?: unknown;
    metrics: PageRunMetrics;
  };
}

function normalizeActiveCollectionDir(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !/^generations\/[A-Za-z0-9._-]+$/.test(raw)) {
    throw new PageAuthorityError(
      "invalid_collection_dir",
      `Invalid activeCollectionDir "${String(raw)}" in index.json.`,
      500,
    );
  }
  return raw;
}

interface YjsCellPayload {
  __hq2TableCell: true;
  tableId: string;
  rowId: string;
  colId: string;
  value: unknown;
  version: number;
  /**
   * Causal base version/author of the authoritative committed cell this offline edit series
   * started from. Kept constant across repeated offline revisions by the same author, and
   * cleared when the authority writes the committed cell back into the Y.Doc.
   */
  baseVersion?: number;
  baseUpdatedBy?: string;
  updatedAt: string;
  updatedBy: string;
  humanTouched?: boolean;
  conflicts?: TableCell["conflicts"];
}

const TABLE_CELL_WRAPPER_KEYS = new Set([
  "value",
  "version",
  "updatedAt",
  "updatedBy",
  "humanTouched",
  "conflicts",
  "__hq2TableCell",
  "tableId",
  "rowId",
  "colId",
]);

function isTableCellWrapperObject(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(obj, "value")) return false;
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  return keys.every((k) => TABLE_CELL_WRAPPER_KEYS.has(k));
}

/**
 * Unwraps accidental `{ value: ... }` wrapper objects (including nested wrappers) while
 * preserving falsy scalar values (`false`, `0`, `""`, `null`) and typed arrays (e.g. `string[]`).
 */
export function repairWrappedTableCellValue(raw: unknown): { value: unknown; repaired: boolean } {
  let cur = raw;
  let repaired = false;
  let depth = 0;
  while (depth < 16 && isTableCellWrapperObject(cur)) {
    cur = cur.value;
    repaired = true;
    depth += 1;
  }
  return { value: cur, repaired };
}

function repairBlockTableCells(block: PageBlock | undefined): boolean {
  if (!block || block.type !== "table" || !block.table?.rows) return false;
  let changed = false;
  for (const [rid, row] of Object.entries(block.table.rows)) {
    if (!row || typeof row !== "object") continue;
    if (!row.rowId) {
      row.rowId = rid;
      changed = true;
    }
    for (const [cid, rawCell] of Object.entries(row.cells ?? {})) {
      if (!rawCell || typeof rawCell !== "object" || Array.isArray(rawCell)) {
        row.cells[cid] = {
          value: rawCell,
          version: 1,
          updatedAt: row.updatedAt ?? row.createdAt ?? new Date(0).toISOString(),
          updatedBy: row.updatedBy ?? row.createdBy ?? "system",
        };
        changed = true;
        continue;
      }
      const cell = rawCell as TableCell;
      const unwrapped = repairWrappedTableCellValue(cell.value);
      if (unwrapped.repaired) {
        cell.value = unwrapped.value;
        changed = true;
      }
      if (Array.isArray(cell.conflicts)) {
        for (const conf of cell.conflicts) {
          const confUnwrapped = repairWrappedTableCellValue(conf.value);
          if (confUnwrapped.repaired) {
            conf.value = confUnwrapped.value;
            changed = true;
          }
        }
      }
    }
  }
  return changed;
}

/**
 * Safely repairs persisted `{ value: ... }` wrapped table cell payloads across live blocks,
 * proposals (draftBlocks, draftHistory, tableCellItems, proposedRow), and revisions,
 * preserving `rowId`, `version`, `updatedAt`, `updatedBy`, `humanTouched`, falsy scalars, and arrays.
 */
export function repairPageTableCells(state: PageDocumentState): boolean {
  let repaired = false;
  for (const blk of state.blocks ?? []) {
    if (repairBlockTableCells(blk)) repaired = true;
  }
  for (const prop of Object.values(state.proposals ?? {})) {
    if (repairBlockTableCells(prop.proposedBlock)) repaired = true;
    for (const db of prop.draftBlocks ?? []) {
      if (repairBlockTableCells(db)) repaired = true;
    }
    for (const hist of prop.draftHistory ?? []) {
      for (const hb of hist.blocks ?? []) {
        if (repairBlockTableCells(hb)) repaired = true;
      }
    }
    for (const item of prop.tableCellItems ?? []) {
      const exp = repairWrappedTableCellValue(item.expectedValue);
      if (exp.repaired) {
        item.expectedValue = exp.value;
        repaired = true;
      }
      const propVal = repairWrappedTableCellValue(item.proposedValue);
      if (propVal.repaired) {
        item.proposedValue = propVal.value;
        repaired = true;
      }
      if (item.currentValueAtCheck !== undefined) {
        const curVal = repairWrappedTableCellValue(item.currentValueAtCheck);
        if (curVal.repaired) {
          item.currentValueAtCheck = curVal.value;
          repaired = true;
        }
      }
    }
    if (prop.proposedRow?.cells) {
      for (const [cid, val] of Object.entries(prop.proposedRow.cells)) {
        const unw = repairWrappedTableCellValue(val);
        if (unw.repaired) {
          prop.proposedRow.cells[cid] = unw.value;
          repaired = true;
        }
      }
    }
  }
  for (const rev of state.revisions ?? []) {
    for (const sb of rev.blockSnapshots ?? []) {
      if (repairBlockTableCells(sb)) repaired = true;
    }
  }
  return repaired;
}

function hasWrappedYjsTableCells(doc: Y.Doc): boolean {
  const cellsMap = doc.getMap<string>("tableCells");
  for (const raw of cellsMap.values()) {
    if (typeof raw !== "string") continue;
    try {
      const parsed = JSON.parse(raw) as { value?: unknown };
      if (isTableCellWrapperObject(parsed?.value)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function isActorHuman(page: PageDocumentState, actorId: string | undefined): boolean {
  if (!actorId) return false;
  const member = page.members?.[actorId];
  if (member) return member.kind === "human";
  return actorId.startsWith("human:");
}

const LEGACY_NON_EDIT_CHANGE_KINDS = new Set<PageChangeKind>([
  "proposal_kept",
  "proposal_declined",
  "page_created",
]);

/**
 * Determines whether a non-table block has been touched (created or edited) by a human.
 * - Authoritative when `block.humanTouched` is an explicit boolean (`true` / `false`).
 * - Fail-safe legacy inference (`A87@2`) when `block.humanTouched === undefined`.
 */
export function isBlockHumanTouched(page: PageDocumentState, block: PageBlock): boolean {
  if (typeof block.humanTouched === "boolean") {
    return block.humanTouched;
  }
  if (isActorHuman(page, block.updatedBy)) {
    return true;
  }
  for (const ev of page.changes ?? []) {
    if (LEGACY_NON_EDIT_CHANGE_KINDS.has(ev.kind)) continue;
    if (ev.kind !== "human_edit") continue;
    if (ev.blockId && ev.blockId !== block.blockId) continue;
    return true;
  }
  return false;
}

/**
 * Determines whether a table cell `(tableBlock, rowId, colId)` has been touched by a human.
 * - Authoritative when `cell.humanTouched` is an explicit boolean (`true` / `false`).
 * - Fail-safe legacy inference (`A87@2`) when `cell.humanTouched === undefined`:
 *   inspects `updatedBy`, `row.createdBy`, and `page.changes` (ignoring `proposal_kept` /
 *   `proposal_declined` / `page_created`). If a legacy `human_edit` on `tableBlock.blockId`
 *   unambiguously identifies a single column by name or colId, only that column is marked;
 *   if ambiguous, fails safe to `true` for all cells in that table.
 */
export function isTableCellHumanTouched(
  page: PageDocumentState,
  tableBlock: TableBlock,
  rowId: string,
  colId: string,
): boolean {
  const row = tableBlock.table.rows[rowId];
  const cell = row?.cells[colId];
  if (typeof cell?.humanTouched === "boolean") {
    return cell.humanTouched;
  }
  if (cell && isActorHuman(page, cell.updatedBy)) {
    return true;
  }
  if (row && isActorHuman(page, row.createdBy)) {
    return true;
  }
  const columns = tableBlock.table.columns ?? [];
  for (const ev of page.changes ?? []) {
    if (LEGACY_NON_EDIT_CHANGE_KINDS.has(ev.kind)) continue;
    if (ev.kind !== "human_edit" && ev.kind !== "table_conflict") continue;
    if (ev.blockId && ev.blockId !== tableBlock.blockId) continue;
    if (ev.tableId && ev.tableId !== tableBlock.table.tableId) continue;

    // Structured cell coordinates recorded on newer events
    if (ev.colId) {
      if (ev.rowId && ev.rowId !== rowId) continue;
      if (ev.colId === colId) return true;
      continue;
    }

    const summary = (ev.summary ?? "").trim();
    const cellMatch = /\bupdated table cell\s+(.+)$/i.exec(summary);
    if (cellMatch) {
      const named = cellMatch[1]!.trim();
      const matchedCols = columns.filter((c) => c.name === named || c.colId === named);
      if (matchedCols.length === 1) {
        if (matchedCols[0]!.colId === colId) return true;
        continue;
      }
      // Ambiguous column reference -> fail safe to true
      return true;
    }

    const conflictMatch = /^Conflicting offline edits on\s+(.+?)\s+\(([^)]+)\)$/i.exec(summary);
    if (conflictMatch) {
      const named = conflictMatch[1]!.trim();
      const conflictRowId = conflictMatch[2]!.trim();
      const matchedCols = columns.filter((c) => c.name === named || c.colId === named);
      if (matchedCols.length === 1) {
        if (matchedCols[0]!.colId === colId && conflictRowId === rowId) return true;
        continue;
      }
      return true;
    }

    // Ambiguous human_edit on this table (or without blockId) -> fail safe to true
    return true;
  }
  return false;
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJsonStringify(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${stableJsonStringify(v)}`);
  }
  return `{${entries.join(",")}}`;
}

function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function deepClone<T>(v: T): T {
  return structuredClone(v);
}

function deepEqual(a: unknown, b: unknown): boolean {
  return stableJsonStringify(a) === stableJsonStringify(b);
}

function threadBindingKey(binding: ThreadBinding): string {
  return `${binding.workspaceId}::${binding.source}::${binding.threadId}`;
}

function commentDestination(page: PageDocumentState): ThreadBinding | undefined {
  if (page.archived || page.visibility !== "thread" || page.unverifiedThreadBinding) return undefined;
  return page.threadBinding;
}

function isBoardCommentAuthor(member: PageMember | undefined): boolean {
  if (!member) return false;
  return member.kind === "human"
    ? member.role === "owner" || member.role === "editor"
    : member.role === "admitted_agent" && !member.isolatedSessionRequired;
}

function isAskDiscussion(page: PageDocumentState, thread: PageCommentThread, commentId: string): boolean {
  if (thread.askId) return true;
  // Older answerFor-only comments recorded the link on the Ask task, not on the comment.
  const answers = new Set(Object.values(page.tasks).map((task) => task.answerContributionId));
  for (const comment of thread.comments) {
    if (comment.askId || comment.isClarification || answers.has(comment.commentId)) return true;
    // A later Ask reply cannot change the visibility of an earlier ordinary comment.
    if (comment.commentId === commentId) return false;
  }
  return true;
}

function canRelayPageComments(page: PageDocumentState, actor: PageActor, writer: PageMember): boolean {
  const binding = commentDestination(page);
  if (!binding || !isBoardCommentAuthor(writer)) return false;
  if (actor.kind === "human") return true;
  return Boolean(
    actor.sessionId && binding.teamId && actor.teamId === binding.teamId &&
    actor.sessionKind !== "assistant" && actor.audienceScope !== "page_isolated" && !actor.isolatedPageId,
  );
}

export function deterministicThreadPageId(binding: ThreadBinding): string {
  return `pg_${sha256Hex(threadBindingKey(binding)).slice(0, 16)}`;
}

export function yjsTableCellKey(tableId: string, rowId: string, colId: string): string {
  return `${tableId}:${rowId}:${colId}`;
}

/**
 * Clean public helper for Slice 2 clients to apply a cell-level table edit directly into a Y.Doc
 * at `(tableId, rowId, colId)` granularity without rewriting other rows/cells.
 */
export function applyYjsTableCellEdit(
  doc: Y.Doc,
  params: {
    tableId: string;
    rowId: string;
    colId: string;
    value: unknown;
    authorId: string;
    updatedAt?: string;
  },
): { key: string; version: number } {
  const key = yjsTableCellKey(params.tableId, params.rowId, params.colId);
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
      // Preserve the original causal base across repeated offline revisions by the same author!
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
  const version = prevVersion + 1;
  const payload: YjsCellPayload = {
    __hq2TableCell: true,
    tableId: params.tableId,
    rowId: params.rowId,
    colId: params.colId,
    value: params.value,
    version,
    baseVersion,
    ...(baseUpdatedBy !== undefined ? { baseUpdatedBy } : {}),
    updatedAt: params.updatedAt ?? new Date().toISOString(),
    updatedBy: params.authorId,
  };
  doc.transact(() => {
    cellsMap.set(key, stableJsonStringify(payload));
  }, `cell:${params.authorId}`);
  return { key, version };
}

function atomicWriteFile(filePath: string, data: string | Uint8Array): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function fileSignature(filePath: string): string | null {
  try {
    const st = statSync(filePath);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

function extractBlockText(block: PageBlock): string {
  switch (block.type) {
    case "paragraph":
    case "heading":
    case "callout":
      return block.text;
    case "list":
      return block.items.join("\n");
    case "code":
      return block.code;
    case "diagram":
      return block.source;
    case "image":
      return block.altText;
    case "options":
      return block.items.map((i) => `${i.title}: ${i.body}`).join("\n");
    case "table":
      return block.table.title ?? "";
  }
}

function validateBlockShape(raw: unknown, opts?: { allowInlineBytes?: boolean }): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PageAuthorityError("invalid_block", "Block must be an object.", 400);
  }
  const b = raw as Record<string, unknown>;
  if (typeof b.type !== "string" || !ALLOWED_BLOCK_TYPES.has(b.type as PageBlock["type"])) {
    throw new PageAuthorityError(
      "unsupported_block_type",
      `Unsupported or unsafe block type "${String(b.type)}". Interactive HTML/scripts are not allowed.`,
      400,
    );
  }
  if (b.type === "diagram") {
    if (b.format !== "mermaid" && b.format !== "labelled_text") {
      throw new PageAuthorityError(
        "invalid_diagram_format",
        "Diagrams must be declarative mermaid or labelled_text.",
        400,
      );
    }
    if (typeof b.source !== "string" || /<script[\s>]/i.test(b.source)) {
      throw new PageAuthorityError("invalid_diagram_source", "Diagram source must be declarative text.", 400);
    }
  }
  if (b.type === "image") {
    if ("filePath" in b && b.filePath !== undefined) {
      throw new PageAuthorityError(
        "invalid_block",
        "Image block must not include filePath when submitted to PageAuthorityStore.",
        400,
      );
    }
    if ("bytesBase64" in b && b.bytesBase64 !== undefined) {
      if (!opts?.allowInlineBytes) {
        throw new PageAuthorityError(
          "invalid_block",
          "Persisted image block must not contain inline bytesBase64.",
          400,
        );
      }
      if ("assetHash" in b && b.assetHash !== undefined) {
        throw new PageAuthorityError(
          "invalid_block",
          "Image block cannot specify both assetHash and bytesBase64.",
          400,
        );
      }
      if (typeof b.bytesBase64 !== "string" || !b.bytesBase64.trim()) {
        throw new PageAuthorityError("empty_asset", "Image bytesBase64 must be a non-empty base64 string.", 400);
      }
      if (b.mimeType !== undefined && (typeof b.mimeType !== "string" || !ALLOWED_IMAGE_MIMES.has(b.mimeType))) {
        throw new PageAuthorityError("unsupported_media_type", "Unsupported image MIME type.", 415);
      }
    } else {
      if (b.mimeType !== undefined) {
        if (typeof b.mimeType !== "string" || !ALLOWED_IMAGE_MIMES.has(b.mimeType)) {
          throw new PageAuthorityError("unsupported_media_type", "Unsupported image MIME type.", 415);
        }
      } else if (!opts?.allowInlineBytes) {
        throw new PageAuthorityError("unsupported_media_type", "Unsupported image MIME type.", 415);
      }
      if (typeof b.assetHash !== "string" || !/^[a-f0-9]{64}$/i.test(b.assetHash)) {
        throw new PageAuthorityError("invalid_asset_hash", "Image block requires a valid SHA-256 assetHash.", 400);
      }
    }
  }
  if (b.type === "table") {
    const tbl = b.table as TableData | undefined;
    if (!tbl || typeof tbl !== "object" || !Array.isArray(tbl.columns) || !Array.isArray(tbl.rowOrder)) {
      throw new PageAuthorityError("invalid_table", "Table block requires columns, rows, and rowOrder.", 400);
    }
  }
}

function normalizeNewBlock(
  input: PageBlockInput,
  actorId: string,
  nowIso: string,
  options?: { humanTouched?: boolean },
): PageBlock {
  validateBlockShape(input);
  const cloned = deepClone(input) as Record<string, unknown>;
  const blockId =
    typeof cloned.blockId === "string" && cloned.blockId.trim()
      ? cloned.blockId.trim()
      : `blk_${randomUUID().slice(0, 12)}`;
  const explicitHumanTouched = options?.humanTouched;
  if (cloned.type === "table") {
    const tbl = cloned.table as TableData;
    const trimmedTableId = typeof tbl.tableId === "string" ? tbl.tableId.trim() : "";
    tbl.tableId = trimmedTableId || `tbl_${randomUUID().slice(0, 10)}`;
    for (const col of tbl.columns) {
      if (!col.colId) col.colId = `col_${randomUUID().slice(0, 8)}`;
    }
    if (!tbl.rows || typeof tbl.rows !== "object") {
      tbl.rows = {};
    }
    for (const [rid, row] of Object.entries(tbl.rows)) {
      if (!row.rowId) row.rowId = rid;
      if (!row.createdAt) row.createdAt = nowIso;
      if (!row.createdBy) row.createdBy = actorId;
      if (!row.updatedAt) row.updatedAt = nowIso;
      if (!row.updatedBy) row.updatedBy = actorId;
      for (const [cid, rawCell] of Object.entries(row.cells ?? {})) {
        if (isTableCellWrapperObject(rawCell)) {
          const cellObj = rawCell as Partial<TableCell> & { value: unknown };
          const unwrapped = repairWrappedTableCellValue(cellObj.value).value;
          const cellHumanTouched =
            explicitHumanTouched !== undefined
              ? explicitHumanTouched
              : typeof cellObj.humanTouched === "boolean"
                ? cellObj.humanTouched
                : undefined;
          row.cells[cid] = {
            value: unwrapped,
            version: typeof cellObj.version === "number" && cellObj.version >= 1 ? cellObj.version : 1,
            updatedAt: typeof cellObj.updatedAt === "string" && cellObj.updatedAt ? cellObj.updatedAt : nowIso,
            updatedBy: typeof cellObj.updatedBy === "string" && cellObj.updatedBy ? cellObj.updatedBy : actorId,
            ...(cellHumanTouched !== undefined ? { humanTouched: cellHumanTouched } : {}),
            ...(Array.isArray(cellObj.conflicts) ? { conflicts: cellObj.conflicts } : {}),
          };
        } else {
          row.cells[cid] = {
            value: rawCell,
            version: 1,
            updatedAt: nowIso,
            updatedBy: actorId,
            ...(explicitHumanTouched !== undefined ? { humanTouched: explicitHumanTouched } : {}),
          };
        }
      }
    }
    if (tbl.rowOrder.length === 0 && Object.keys(tbl.rows).length > 0) {
      tbl.rowOrder = Object.keys(tbl.rows);
    }
  }
  const blockHumanTouched =
    explicitHumanTouched !== undefined
      ? explicitHumanTouched
      : typeof cloned.humanTouched === "boolean"
        ? cloned.humanTouched
        : undefined;
  return {
    ...(cloned as unknown as PageBlock),
    blockId,
    version: 1,
    updatedAt: nowIso,
    updatedBy: actorId,
    ...(blockHumanTouched !== undefined ? { humanTouched: blockHumanTouched } : {}),
  };
}

function validateCellValueForType(value: unknown, colType: TableColumnType, options?: string[]): boolean {
  if (value === null || value === undefined || value === "") return true;
  switch (colType) {
    case "text":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "checkbox":
      return typeof value === "boolean";
    case "status":
      if (typeof value !== "string") return false;
      if (options && options.length > 0) return options.includes(value);
      return true;
    case "link":
      return typeof value === "string" && /^https?:\/\/|^\/|^#/i.test(value);
    case "participant":
      return typeof value === "string" && value.trim().length > 0;
  }
}

/**
 * Syncs authoritative blocks into a Y.Doc's content maps:
 * - `doc.getText("title")`, `doc.getArray("blockOrder")`, `doc.getMap("blocks")`
 * - `doc.getText("text:<blockId>")` for collaborative prose
 * - `doc.getMap("tableMeta")` keyed by `tableId` & `doc.getMap("tableCells")` keyed by `tableId:rowId:colId`
 *   for cell-level CRDT table synchronization!
 *
 * Authoritative metadata (members, proposals, tasks, revisions, audit) is NEVER stored in the Y.Doc.
 */
function isProseBlock(block: PageBlock): boolean {
  return (
    block.type === "paragraph" ||
    block.type === "heading" ||
    block.type === "list" ||
    block.type === "code"
  );
}

function getXmlTextPlain(t: Y.XmlText): string {
  let out = "";
  const delta = t.toDelta() as Array<{ insert?: unknown }>;
  for (const op of delta) {
    if (typeof op.insert === "string") {
      out += op.insert;
    } else if (op.insert instanceof Y.XmlElement) {
      if (op.insert.nodeName === "hardBreak") out += "\n";
      else out += getXmlElementPlainText(op.insert);
    }
  }
  return out;
}

function getXmlElementPlainText(el: Y.XmlElement): string {
  let out = "";
  for (let i = 0; i < el.length; i++) {
    const child = el.get(i);
    if (child instanceof Y.XmlText) out += getXmlTextPlain(child);
    else if (child instanceof Y.XmlElement) {
      if (child.nodeName === "hardBreak") out += "\n";
      else out += getXmlElementPlainText(child);
    }
  }
  return out;
}

function serializeXmlElementDeep(el: Y.XmlElement): string {
  const parts: string[] = [];
  for (let i = 0; i < el.length; i++) {
    const child = el.get(i);
    if (child instanceof Y.XmlText) {
      parts.push(JSON.stringify(child.toDelta()));
    } else if (child instanceof Y.XmlElement) {
      parts.push(
        `${child.nodeName}:${JSON.stringify(child.getAttributes())}:${serializeXmlElementDeep(child)}`,
      );
    }
  }
  return parts.join(",");
}

function serializeXmlFragmentSignature(frag: Y.XmlFragment): string {
  const parts: string[] = [];
  for (let i = 0; i < frag.length; i++) {
    const child = frag.get(i);
    if (child instanceof Y.XmlElement) {
      parts.push(
        `${child.nodeName}:${JSON.stringify(child.getAttributes())}:${serializeXmlElementDeep(child)}`,
      );
    } else if (child instanceof Y.XmlText) {
      parts.push(JSON.stringify(child.toDelta()));
    }
  }
  return parts.join("|");
}

function collectXmlElementSignaturesByBlockId(frag: Y.XmlFragment): Map<string, string> {
  const map = new Map<string, string>();
  for (let i = 0; i < frag.length; i++) {
    const child = frag.get(i);
    if (!(child instanceof Y.XmlElement)) continue;
    const bid = String(child.getAttribute("blockId") ?? "").trim();
    if (!bid) continue;
    const sig = `${child.nodeName}:${stableJsonStringify(child.getAttributes())}:${serializeXmlElementDeep(child)}`;
    map.set(bid, sig);
  }
  return map;
}

function setXmlElementPlainText(el: Y.XmlElement, text: string): void {
  if (el.length === 1 && el.get(0) instanceof Y.XmlText) {
    const t = el.get(0) as Y.XmlText;
    if (t.toString() !== text) {
      t.delete(0, t.length);
      if (text) t.insert(0, text);
    }
    return;
  }
  if (el.length > 0) el.delete(0, el.length);
  if (text) {
    const t = new Y.XmlText();
    t.insert(0, text);
    el.insert(0, [t]);
  }
}

function expectedXmlNodeNameForBlock(block: PageBlock): string {
  if (block.type === "heading") return "heading";
  if (block.type === "code") return "codeBlock";
  if (block.type === "list") return block.ordered ? "orderedList" : "bulletList";
  if (block.type === "paragraph") return "paragraph";
  return "hq2StructuredBlock";
}

function buildXmlElementForBlock(block: PageBlock): Y.XmlElement {
  const setAttr = (el: Y.XmlElement, key: string, val: unknown) => {
    (el as unknown as { setAttribute(k: string, v: unknown): void }).setAttribute(key, val);
  };
  if (!isProseBlock(block)) {
    const el = new Y.XmlElement("hq2StructuredBlock");
    setAttr(el, "blockId", block.blockId);
    setAttr(el, "blockType", block.type);
    return el;
  }
  if (block.type === "heading") {
    const el = new Y.XmlElement("heading");
    setAttr(el, "level", block.level);
    setAttr(el, "blockId", block.blockId);
    if (block.text) {
      const t = new Y.XmlText();
      t.insert(0, block.text);
      el.insert(0, [t]);
    }
    return el;
  }
  if (block.type === "code") {
    const el = new Y.XmlElement("codeBlock");
    setAttr(el, "blockId", block.blockId);
    if (block.language) setAttr(el, "language", block.language);
    if (block.code) {
      const t = new Y.XmlText();
      t.insert(0, block.code);
      el.insert(0, [t]);
    }
    return el;
  }
  if (block.type === "list") {
    const el = new Y.XmlElement(block.ordered ? "orderedList" : "bulletList");
    setAttr(el, "blockId", block.blockId);
    const items = block.items.map((itemText) => {
      const li = new Y.XmlElement("listItem");
      const p = new Y.XmlElement("paragraph");
      if (itemText) {
        const t = new Y.XmlText();
        t.insert(0, itemText);
        p.insert(0, [t]);
      }
      li.insert(0, [p]);
      return li;
    });
    if (items.length > 0) el.insert(0, items);
    return el;
  }
  // paragraph
  const el = new Y.XmlElement("paragraph");
  setAttr(el, "blockId", block.blockId);
  if (block.type === "paragraph" && block.text) {
    const t = new Y.XmlText();
    t.insert(0, block.text);
    el.insert(0, [t]);
  }
  return el;
}

/**
 * Surgically synchronizes authoritative `state.blocks` (both prose AND inline structured blocks)
 * into Tiptap's collaborative `Y.XmlFragment("default")` in exact document order.
 *
 * CRITICAL INVARIANT (A68@3 #4): NEVER recreate or mutate an existing prose `Y.XmlElement`
 * whose `blockId` still exists and whose plain text (and heading level / list items / code)
 * is unchanged — preserving all rich-text marks (`bold`, `italic`, `code`, links) 100% intact!
 */
function syncBlocksToXmlFragment(doc: Y.Doc, blocks: PageBlock[]): void {
  const frag = doc.getXmlFragment("default");
  doc.getMap("meta").set("xmlFragmentInitialized", true);
  const desiredIds = new Set(blocks.map((b) => b.blockId));

  // 1. Remove elements whose blockId was deleted (or non-element / duplicate blockId nodes)
  const seenIds = new Set<string>();
  const toDelete: number[] = [];
  for (let i = 0; i < frag.length; i++) {
    const child = frag.get(i);
    if (!(child instanceof Y.XmlElement)) {
      toDelete.push(i);
      continue;
    }
    const bid = String(child.getAttribute("blockId") ?? "");
    if (!bid || !desiredIds.has(bid) || seenIds.has(bid)) {
      toDelete.push(i);
      continue;
    }
    seenIds.add(bid);
  }
  for (let k = toDelete.length - 1; k >= 0; k--) {
    frag.delete(toDelete[k]!, 1);
  }

  // Helper to locate a blockId's current index in frag
  const findIndexByBlockId = (blockId: string, fromIdx = 0): number => {
    for (let j = fromIdx; j < frag.length; j++) {
      const c = frag.get(j);
      if (c instanceof Y.XmlElement && String(c.getAttribute("blockId") ?? "") === blockId) {
        return j;
      }
    }
    return -1;
  };

  // 2. Walk desired blocks in exact document order, inserting/updating ONLY what changed
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i]!;
    const expectedName = expectedXmlNodeNameForBlock(blk);
    const cur = i < frag.length ? frag.get(i) : null;

    if (
      cur instanceof Y.XmlElement &&
      String(cur.getAttribute("blockId") ?? "") === blk.blockId
    ) {
      // Exact slot match! Check nodeName (allowing taskList for unordered list)
      const nameCompatible =
        cur.nodeName === expectedName ||
        (blk.type === "list" && !blk.ordered && cur.nodeName === "taskList") ||
        (blk.type === "paragraph" && cur.nodeName === "blockquote");

      if (!nameCompatible) {
        frag.delete(i, 1);
        frag.insert(i, [buildXmlElementForBlock(blk)]);
        continue;
      }

      if (!isProseBlock(blk)) {
        if (cur.getAttribute("blockType") !== blk.type) {
          (cur as unknown as { setAttribute(k: string, v: unknown): void }).setAttribute(
            "blockType",
            blk.type,
          );
        }
        continue;
      }

      if (blk.type === "paragraph") {
        if (getXmlElementPlainText(cur) !== blk.text) {
          setXmlElementPlainText(cur, blk.text);
        }
      } else if (blk.type === "heading") {
        if (Number(cur.getAttribute("level")) !== blk.level) {
          (cur as unknown as { setAttribute(k: string, v: unknown): void }).setAttribute(
            "level",
            blk.level,
          );
        }
        if (getXmlElementPlainText(cur) !== blk.text) {
          setXmlElementPlainText(cur, blk.text);
        }
      } else if (blk.type === "code") {
        if (getXmlElementPlainText(cur) !== blk.code) {
          setXmlElementPlainText(cur, blk.code);
        }
      } else if (blk.type === "list") {
        const curItems: string[] = [];
        for (let j = 0; j < cur.length; j++) {
          const li = cur.get(j);
          if (li instanceof Y.XmlElement) curItems.push(getXmlElementPlainText(li));
        }
        if (!deepEqual(curItems, blk.items)) {
          frag.delete(i, 1);
          frag.insert(i, [buildXmlElementForBlock(blk)]);
        }
      }
      continue;
    }

    // Not at slot i: check if blockId exists further ahead (reorder) or is brand new (insert)
    const existingIdx = findIndexByBlockId(blk.blockId, i + 1);
    if (existingIdx === -1) {
      // Brand new block (e.g. newly added Callout/Table/Paragraph) -> insert surgically without touching siblings!
      frag.insert(i, [buildXmlElementForBlock(blk)]);
    } else {
      // Reordered block -> remove from old slot and insert at slot i
      frag.delete(existingIdx, 1);
      frag.insert(i, [buildXmlElementForBlock(blk)]);
    }
  }
}

function writeStateToYDoc(
  doc: Y.Doc,
  state: PageDocumentState,
  origin = "authority",
  opts?: { syncProseFragment?: boolean },
): void {
  doc.transact(() => {
    const meta = doc.getMap<unknown>("meta");
    meta.set("pageId", state.pageId);
    meta.set("docGeneration", state.docGeneration);

    const titleText = doc.getText("title");
    if (titleText.toString() !== state.title) {
      titleText.delete(0, titleText.length);
      titleText.insert(0, state.title);
    }

    const blockOrder = doc.getArray<string>("blockOrder");
    const desiredOrder = state.blocks.map((b) => b.blockId);
    const currentOrder = blockOrder.toArray();
    if (!deepEqual(currentOrder, desiredOrder)) {
      blockOrder.delete(0, blockOrder.length);
      if (desiredOrder.length > 0) blockOrder.insert(0, desiredOrder);
    }

    const blocksMap = doc.getMap<string>("blocks");
    const tableMetaMap = doc.getMap<string>("tableMeta");
    const tableCellsMap = doc.getMap<string>("tableCells");
    const keepIds = new Set(desiredOrder);
    const keepTableIds = new Set<string>();
    const keepCellKeys = new Set<string>();

    for (const key of Array.from(blocksMap.keys())) {
      if (!keepIds.has(key)) blocksMap.delete(key);
    }

    for (const block of state.blocks) {
      const serialized = stableJsonStringify(block);
      if (blocksMap.get(block.blockId) !== serialized) {
        blocksMap.set(block.blockId, serialized);
      }
      if (block.type === "paragraph" || block.type === "heading" || block.type === "callout") {
        const yText = doc.getText(`text:${block.blockId}`);
        if (yText.toString() !== block.text) {
          yText.delete(0, yText.length);
          yText.insert(0, block.text);
        }
      } else if (block.type === "table") {
        const tbl = block.table;
        keepTableIds.add(tbl.tableId);
        const metaJson = stableJsonStringify({
          blockId: block.blockId,
          tableId: tbl.tableId,
          title: tbl.title ?? null,
          columns: tbl.columns,
          rowOrder: tbl.rowOrder,
        });
        if (tableMetaMap.get(tbl.tableId) !== metaJson) {
          tableMetaMap.set(tbl.tableId, metaJson);
        }
        for (const [rowId, row] of Object.entries(tbl.rows)) {
          for (const [colId, cell] of Object.entries(row.cells)) {
            const cKey = yjsTableCellKey(tbl.tableId, rowId, colId);
            keepCellKeys.add(cKey);
            const cellPayload: YjsCellPayload = {
              __hq2TableCell: true,
              tableId: tbl.tableId,
              rowId,
              colId,
              value: cell.value,
              version: cell.version,
              updatedAt: cell.updatedAt,
              updatedBy: cell.updatedBy,
              ...(cell.humanTouched !== undefined ? { humanTouched: cell.humanTouched } : {}),
              ...(cell.conflicts ? { conflicts: cell.conflicts } : {}),
            };
            const cellJson = stableJsonStringify(cellPayload);
            if (tableCellsMap.get(cKey) !== cellJson) {
              tableCellsMap.set(cKey, cellJson);
            }
          }
        }
      }
    }

    for (const tid of Array.from(tableMetaMap.keys())) {
      if (!keepTableIds.has(tid)) tableMetaMap.delete(tid);
    }
    for (const ck of Array.from(tableCellsMap.keys())) {
      if (!keepCellKeys.has(ck)) tableCellsMap.delete(ck);
    }

    if (opts?.syncProseFragment !== false) {
      syncBlocksToXmlFragment(doc, state.blocks);
    }
  }, origin);
}

/**
 * Extracts raw TableBlock and cell-level `tableCells` writes directly from an incoming Yjs update
 * (independent of Yjs clientID tie-breaking so two offline clients editing different rows ALWAYS merge cleanly!).
 */
function extractIncomingTablePayloads(update: Uint8Array): {
  incomingTableBlocks: TableBlock[];
  incomingCells: YjsCellPayload[];
} {
  const incomingTableBlocks: TableBlock[] = [];
  // Keep only the FINAL (highest version / latest) write per (tableId, rowId, colId) within
  // an offline batch so discarded intermediate offline revisions never pollute conflict choices.
  const finalCellsByKey = new Map<string, YjsCellPayload>();
  try {
    const decoded = Y.decodeUpdate(update);
    for (const struct of decoded.structs) {
      const content = (struct as { content?: { arr?: unknown[] } }).content;
      if (!content || !Array.isArray(content.arr)) continue;
      for (const item of content.arr) {
        if (typeof item !== "string" || !item.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(item) as Record<string, unknown>;
          if (
            parsed.__hq2TableCell === true &&
            typeof parsed.tableId === "string" &&
            typeof parsed.rowId === "string" &&
            typeof parsed.colId === "string"
          ) {
            const cell = parsed as unknown as YjsCellPayload;
            const cKey = yjsTableCellKey(cell.tableId, cell.rowId, cell.colId);
            const prev = finalCellsByKey.get(cKey);
            if (!prev || cell.version >= prev.version) {
              finalCellsByKey.set(cKey, cell);
            }
          } else if (parsed.type === "table" && parsed.table && typeof parsed.table === "object") {
            incomingTableBlocks.push(parsed as unknown as TableBlock);
          }
        } catch {
          // ignore non-table JSON strings
        }
      }
    }
  } catch {
    // ignore decode failure; standard Y.applyUpdate validates syntax right after
  }
  return { incomingTableBlocks, incomingCells: Array.from(finalCellsByKey.values()) };
}

function mergeIncomingTableCell(
  page: PageDocumentState,
  liveTableBlock: TableBlock,
  rowId: string,
  colId: string,
  incoming: { value: unknown; version: number; baseVersion?: number; baseUpdatedBy?: string },
  actor: PageActor,
  nowIso: string,
  isTargetedCellEdit: boolean,
): { changed: boolean; conflictRecorded: boolean } {
  const col = liveTableBlock.table.columns.find((c) => c.colId === colId);
  const row = liveTableBlock.table.rows[rowId];
  if (!col || !row) return { changed: false, conflictRecorded: false };
  const incomingValue = repairWrappedTableCellValue(incoming.value).value;
  if (!validateCellValueForType(incomingValue, col.type, col.options)) {
    throw new PageAuthorityError("invalid_cell_value", `Invalid value for column type "${col.type}".`, 400);
  }
  const liveCell: TableCell = row.cells[colId] ?? {
    value: "",
    version: 0,
    updatedAt: nowIso,
    updatedBy: actor.actorId,
  };
  const nextHumanTouched =
    actor.kind === "human"
      ? true
      : typeof liveCell.humanTouched === "boolean"
        ? liveCell.humanTouched
        : undefined;

  // For whole-block snapshots (NOT targeted cell edits), an untouched cell from an older snapshot
  // has incoming.version < liveCell.version -> preserve live cell without overwriting!
  if (!isTargetedCellEdit && incoming.version < liveCell.version) {
    return { changed: false, conflictRecorded: false };
  }

  // Causal concurrency check (A66@4 OFFLINE_REVISIONS):
  // An offline editor who revised twice increments local version from 1 -> 2 -> 3, but its causal
  // `baseVersion` remains 1 (< liveCell.version 2). That edit NEVER observed the live commit!
  const effectiveBaseVersion =
    typeof incoming.baseVersion === "number" ? incoming.baseVersion : incoming.version - 1;
  const isConcurrent =
    effectiveBaseVersion < liveCell.version ||
    (effectiveBaseVersion === liveCell.version &&
      incoming.baseUpdatedBy !== undefined &&
      incoming.baseUpdatedBy !== liveCell.updatedBy &&
      liveCell.updatedBy !== actor.actorId);

  // Non-concurrent causal successor -> apply cleanly (clears any prior conflicts since editor acted on latest version)
  if (!isConcurrent && incoming.version > liveCell.version) {
    if (deepEqual(liveCell.value, incomingValue) && !liveCell.conflicts?.length) {
      return { changed: false, conflictRecorded: false };
    }
    row.cells[colId] = {
      value: incomingValue,
      version: Math.max(incoming.version, liveCell.version + 1),
      updatedAt: nowIso,
      updatedBy: actor.actorId,
      ...(nextHumanTouched !== undefined ? { humanTouched: nextHumanTouched } : {}),
    };
    row.updatedAt = nowIso;
    row.updatedBy = actor.actorId;
    return { changed: true, conflictRecorded: false };
  }

  // Targeted cell edit with incoming.version <= liveCell.version (or whole-block equal-version race):
  // This is an unseen concurrent offline edit from an earlier base (supports 2, 3, ..., N concurrent editors!).
  if (col.type === "text") {
    if (deepEqual(liveCell.value, incomingValue)) {
      return { changed: false, conflictRecorded: false };
    }
    const merged = `${String(liveCell.value ?? "")}\n${String(incomingValue ?? "")}`.trim();
    row.cells[colId] = {
      value: merged,
      version: liveCell.version + 1,
      updatedAt: nowIso,
      updatedBy: actor.actorId,
      ...(nextHumanTouched !== undefined ? { humanTouched: nextHumanTouched } : {}),
    };
    row.updatedAt = nowIso;
    row.updatedBy = actor.actorId;
    return { changed: true, conflictRecorded: false };
  }

  if (SINGLE_VALUE_COLUMN_TYPES.has(col.type)) {
    const hasConflicts = Boolean(liveCell.conflicts && liveCell.conflicts.length > 0);
    if (!hasConflicts && deepEqual(liveCell.value, incomingValue) && liveCell.updatedBy === actor.actorId) {
      return { changed: false, conflictRecorded: false };
    }
    const prevAuthorHandle = page.members[liveCell.updatedBy]?.handle ?? liveCell.updatedBy;
    const conflicts = liveCell.conflicts ? [...liveCell.conflicts] : [];
    if (
      !hasConflicts &&
      !conflicts.some((c) => deepEqual(c.value, liveCell.value) && c.authorId === liveCell.updatedBy)
    ) {
      conflicts.push({
        value: liveCell.value,
        authorId: liveCell.updatedBy,
        authorHandle: prevAuthorHandle,
        recordedAt: liveCell.updatedAt,
      });
    }
    if (!conflicts.some((c) => deepEqual(c.value, incomingValue) && c.authorId === actor.actorId)) {
      conflicts.push({
        value: incomingValue,
        authorId: actor.actorId,
        authorHandle: actor.handle,
        recordedAt: nowIso,
      });
    }
    // If both editors picked the exact same value without prior conflicts, keep clean single value
    const distinctValues = new Set(conflicts.map((c) => stableJsonStringify(c.value)));
    if (distinctValues.size <= 1 && !hasConflicts) {
      return { changed: false, conflictRecorded: false };
    }
    liveCell.conflicts = conflicts;
    liveCell.version += 1;
    liveCell.updatedAt = nowIso;
    if (nextHumanTouched !== undefined) {
      liveCell.humanTouched = nextHumanTouched;
    }
    row.cells[colId] = liveCell;
    row.updatedAt = nowIso;
    return { changed: true, conflictRecorded: true };
  }

  return { changed: false, conflictRecorded: false };
}

/**
 * Derives canonical `PageBlock[]` and document order DIRECTLY from `Y.XmlFragment("default")`
 * as the single CRDT source of truth for collaborative Tiptap prose + inline structured blocks.
 */
function extractBlocksFromXmlFragment(
  doc: Y.Doc,
  existingBlocks: PageBlock[],
  actorId: string,
  nowIso: string,
  isHuman = true,
  prevXmlSigsByBlockId?: Map<string, string>,
): { title: string; blocks: PageBlock[]; changedBlockIds: string[] } {
  const title = doc.getText("title").toString();
  const frag = doc.getXmlFragment("default");
  const blocksMap = doc.getMap<string>("blocks");
  const existingById = new Map(existingBlocks.map((b) => [b.blockId, b]));
  const seen = new Set<string>();
  const blocks: PageBlock[] = [];
  const changedBlockIds: string[] = [];

  for (let i = 0; i < frag.length; i++) {
    const child = frag.get(i);
    if (!(child instanceof Y.XmlElement)) continue;

    let blockId = String(child.getAttribute("blockId") ?? "").trim();
    if (!blockId || seen.has(blockId)) {
      blockId = `blk_${randomUUID().slice(0, 12)}`;
      child.setAttribute("blockId", blockId);
    }
    seen.add(blockId);

    const nodeName = child.nodeName;
    if (nodeName === "hq2StructuredBlock") {
      const existing = existingById.get(blockId);
      if (existing) {
        blocks.push(deepClone(existing));
      } else {
        const raw = blocksMap.get(blockId);
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as PageBlock;
            validateBlockShape(parsed);
            parsed.blockId = blockId;
            if (isHuman && parsed.humanTouched === undefined) {
              parsed.humanTouched = true;
            }
            blocks.push(parsed);
          } catch {
            // ignore malformed structured block
          }
        }
      }
      continue;
    }

    let nextBlock: PageBlock;
    if (nodeName === "heading") {
      const rawLevel = Number(child.getAttribute("level"));
      const level: 1 | 2 | 3 = rawLevel === 1 || rawLevel === 2 || rawLevel === 3 ? rawLevel : 2;
      nextBlock = {
        blockId,
        type: "heading",
        level,
        text: getXmlElementPlainText(child),
        version: 1,
        updatedAt: nowIso,
        updatedBy: actorId,
      };
    } else if (nodeName === "codeBlock") {
      const lang = child.getAttribute("language");
      nextBlock = {
        blockId,
        type: "code",
        ...(typeof lang === "string" && lang ? { language: lang } : {}),
        code: getXmlElementPlainText(child),
        version: 1,
        updatedAt: nowIso,
        updatedBy: actorId,
      };
    } else if (nodeName === "bulletList" || nodeName === "orderedList" || nodeName === "taskList") {
      const items: string[] = [];
      for (let j = 0; j < child.length; j++) {
        const li = child.get(j);
        if (li instanceof Y.XmlElement) items.push(getXmlElementPlainText(li));
      }
      nextBlock = {
        blockId,
        type: "list",
        ordered: nodeName === "orderedList",
        items,
        version: 1,
        updatedAt: nowIso,
        updatedBy: actorId,
      };
    } else {
      nextBlock = {
        blockId,
        type: "paragraph",
        text: getXmlElementPlainText(child),
        version: 1,
        updatedAt: nowIso,
        updatedBy: actorId,
      };
    }

    const prev = existingById.get(blockId);
    if (!prev) {
      nextBlock.humanTouched = isHuman;
      changedBlockIds.push(blockId);
    } else {
      const prevNorm = { ...prev, version: 0, updatedAt: "", updatedBy: "", humanTouched: undefined };
      const nextNorm = { ...nextBlock, version: 0, updatedAt: "", updatedBy: "", humanTouched: undefined };
      const curXmlSig = `${child.nodeName}:${stableJsonStringify(child.getAttributes())}:${serializeXmlElementDeep(child)}`;
      const prevXmlSig = prevXmlSigsByBlockId?.get(blockId);
      const richXmlChanged = prevXmlSig !== undefined && prevXmlSig !== curXmlSig;
      if (!deepEqual(prevNorm, nextNorm) || richXmlChanged) {
        nextBlock.version = prev.version + 1;
        nextBlock.humanTouched = isHuman ? true : prev.humanTouched;
        changedBlockIds.push(blockId);
      } else {
        nextBlock.version = prev.version;
        nextBlock.updatedAt = prev.updatedAt;
        nextBlock.updatedBy = prev.updatedBy;
        if (prev.humanTouched !== undefined) {
          nextBlock.humanTouched = prev.humanTouched;
        }
      }
    }
    blocks.push(nextBlock);
  }

  return { title, blocks, changedBlockIds };
}

function extractBlocksFromYDoc(
  doc: Y.Doc,
  existingBlocks: PageBlock[],
  actorId: string,
  nowIso: string,
  isHuman = true,
): { title: string; blocks: PageBlock[]; changedBlockIds: string[] } {
  const title = doc.getText("title").toString();
  const blockOrder = doc.getArray<string>("blockOrder").toArray();
  const blocksMap = doc.getMap<string>("blocks");
  const existingById = new Map(existingBlocks.map((b) => [b.blockId, b]));
  const seen = new Set<string>();
  const blocks: PageBlock[] = [];
  const changedBlockIds: string[] = [];

  for (const blockId of blockOrder) {
    if (seen.has(blockId)) continue;
    seen.add(blockId);
    const rawJson = blocksMap.get(blockId);
    if (!rawJson) continue;
    let parsed: PageBlock;
    try {
      parsed = JSON.parse(rawJson) as PageBlock;
    } catch {
      throw new PageAuthorityError("invalid_yjs_payload", `Corrupt block payload for ${blockId}.`, 400);
    }
    validateBlockShape(parsed);
    parsed.blockId = blockId;

    // Overlay collaborative Y.Text edits for text blocks
    if (parsed.type === "paragraph" || parsed.type === "heading" || parsed.type === "callout") {
      const yText = doc.getText(`text:${blockId}`);
      if (yText.length > 0 || doc.share.has(`text:${blockId}`)) {
        parsed.text = yText.toString();
      }
    }

    const prev = existingById.get(blockId);
    if (!prev) {
      parsed.version = 1;
      parsed.updatedAt = nowIso;
      parsed.updatedBy = actorId;
      parsed.humanTouched = isHuman;
      changedBlockIds.push(blockId);
    } else if (prev.type === "table" && parsed.type === "table") {
      // Preserve live table baseline here; cell-level 3-way merge runs right after!
      blocks.push(deepClone(prev));
      continue;
    } else {
      const prevNorm = { ...prev, version: 0, updatedAt: "", updatedBy: "", humanTouched: undefined };
      const nextNorm = { ...parsed, version: 0, updatedAt: "", updatedBy: "", humanTouched: undefined };
      if (!deepEqual(prevNorm, nextNorm)) {
        parsed.version = prev.version + 1;
        parsed.updatedAt = nowIso;
        parsed.updatedBy = actorId;
        parsed.humanTouched = isHuman ? true : prev.humanTouched;
        changedBlockIds.push(blockId);
      } else {
        parsed.version = prev.version;
        parsed.updatedAt = prev.updatedAt;
        parsed.updatedBy = prev.updatedBy;
        if (prev.humanTouched !== undefined) {
          parsed.humanTouched = prev.humanTouched;
        }
      }
    }
    blocks.push(parsed);
  }

  return { title, blocks, changedBlockIds };
}

function cloneYDoc(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  const state = Y.encodeStateAsUpdate(doc);
  if (state.length > 0) Y.applyUpdate(copy, state);
  return copy;
}

/**
 * Serialized-per-page durable Living Pages Authority & Room Service store (`A57@10` + `A57@11` + `A66@1`).
 *
 * Durability & consistency invariants:
 * - Fail-closed transactions: every mutation stages on cloned state + cloned Y.Doc, writes atomically
 *   to disk FIRST, and ONLY after disk commit succeeds publishes in-memory state and emits events.
 * - Cross-process disk refresh + commit lock: detects on-disk updates from another process before reads
 *   and mutations so acknowledged writes are never overwritten.
 * - Cell-level Yjs CRDT table synchronization preserving independent offline row edits in either order.
 * - Atomic persistence of proposals + tasks + opReceipt + Code Mode PageRunReceipt BEFORE `page.applied`.
 * - Full validation of first contribution BEFORE materializing a lazy thread page.
 */
export class PageAuthorityStore {
  readonly dataDir: string;
  private activeCollectionDir: string | undefined;
  private pagesDir: string;
  private assetsDir: string;
  private readonly indexPath: string;
  private readonly commitLockPath: string;
  private readonly maxAssetBytes: number;
  private readonly nowFn: () => number;
  private readonly logFn?: PageAuthorityStoreOptions["log"];
  private readonly onMemberRevokedCb?: PageAuthorityStoreOptions["onMemberRevoked"];
  private readonly onPageEventCb?: PageAuthorityStoreOptions["onPageEvent"];
  private readonly onDispatchIntentsCb?: PageAuthorityStoreOptions["onDispatchIntents"];

  private readonly threadBindings = new Map<string, string>(); // bindingKey -> pageId
  private readonly standingAdmissions = new Map<string, StandingTeamAdmission>(); // teamId -> admission
  private readonly workspaceFallbackOwners = new Map<
    string,
    { actorId: string; handle: string; displayName?: string }
  >();
  private readonly pages = new Map<string, PageDocumentState>();
  private readonly ydocs = new Map<string, Y.Doc>();
  private readonly pageLocks = new Map<string, Promise<unknown>>();
  private readonly revokedMembersListeners = new Set<(pageId: string, actorId: string) => void>();
  private readonly pageEventListeners = new Set<
    (
      pageId: string,
      event: {
        type: string;
        seq: number;
        docGeneration: number;
        payload?: unknown;
        yjsUpdateBase64?: string;
      },
    ) => void
  >();
  private readonly dispatchIntentListeners = new Set<(intents: PostCommitDispatchIntent[]) => void>();
  private readonly commentDeliveryListeners = new Set<(refs: PageCommentDeliveryRef[]) => void>();
  private indexDiskSig: string | null = null;
  private readonly pageDiskSigs = new Map<string, string>();

  constructor(options?: PageAuthorityStoreOptions) {
    this.dataDir = options?.dataDir ?? getHq2Paths().pagesDir;
    this.activeCollectionDir = undefined;
    this.pagesDir = join(this.dataDir, "pages");
    this.assetsDir = join(this.dataDir, "assets");
    this.indexPath = join(this.dataDir, "index.json");
    this.commitLockPath = join(this.dataDir, ".commit.lock");
    this.maxAssetBytes = options?.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES;
    this.nowFn = options?.now ?? (() => Date.now());
    this.logFn = options?.log;
    this.onMemberRevokedCb = options?.onMemberRevoked;
    this.onPageEventCb = options?.onPageEvent;
    this.onDispatchIntentsCb = options?.onDispatchIntents;

    mkdirSync(this.pagesDir, { recursive: true });
    mkdirSync(this.assetsDir, { recursive: true });
    this.loadFromDisk();
  }

  private applyActiveCollectionDir(activeCollectionDir: string | undefined): void {
    this.activeCollectionDir = activeCollectionDir;
    const base = activeCollectionDir ? join(this.dataDir, activeCollectionDir) : this.dataDir;
    this.pagesDir = join(base, "pages");
    this.assetsDir = join(base, "assets");
  }

  onMemberRevoked(listener: (pageId: string, actorId: string) => void): () => void {
    this.revokedMembersListeners.add(listener);
    return () => this.revokedMembersListeners.delete(listener);
  }

  onPageEvent(
    listener: (
      pageId: string,
      event: {
        type: string;
        seq: number;
        docGeneration: number;
        payload?: unknown;
        yjsUpdateBase64?: string;
      },
    ) => void,
  ): () => void {
    this.pageEventListeners.add(listener);
    return () => this.pageEventListeners.delete(listener);
  }

  onDispatchIntents(listener: (intents: PostCommitDispatchIntent[]) => void): () => void {
    this.dispatchIntentListeners.add(listener);
    return () => this.dispatchIntentListeners.delete(listener);
  }

  onCommentDeliveries(listener: (refs: PageCommentDeliveryRef[]) => void): () => void {
    this.commentDeliveryListeners.add(listener);
    return () => this.commentDeliveryListeners.delete(listener);
  }

  private emitDispatchIntents(intents: PostCommitDispatchIntent[]): void {
    if (intents.length === 0) return;
    const cloned = deepClone(intents);
    try {
      this.onDispatchIntentsCb?.(cloned);
    } catch {
      // isolate listener errors
    }
    for (const cb of this.dispatchIntentListeners) {
      try {
        cb(deepClone(intents));
      } catch {
        // isolate listener errors
      }
    }
  }

  private emitMemberRevoked(pageId: string, actorId: string): void {
    this.onMemberRevokedCb?.(pageId, actorId);
    for (const cb of this.revokedMembersListeners) {
      try {
        cb(pageId, actorId);
      } catch {
        // isolate listener errors
      }
    }
  }

  private emitPageEvent(
    pageId: string,
    event: {
      type: string;
      seq: number;
      docGeneration: number;
      payload?: unknown;
      yjsUpdateBase64?: string;
    },
  ): void {
    this.onPageEventCb?.(pageId, event);
    for (const cb of this.pageEventListeners) {
      try {
        cb(pageId, event);
      } catch {
        // isolate listener errors
      }
    }
  }

  private nowIso(): string {
    return new Date(this.nowFn()).toISOString();
  }

  private opLog(
    event: string,
    outcome: string,
    meta?: { pageId?: string; actorId?: string; opId?: string },
  ): void {
    this.logFn?.({
      event,
      outcome,
      ...(meta?.pageId ? { pageId: meta.pageId } : {}),
      ...(meta?.actorId ? { actorId: meta.actorId } : {}),
      ...(meta?.opId ? { opId: meta.opId } : {}),
    });
  }

  private isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  /** Acquires a short cross-process lockfile around disk refresh+commit for multi-instance safety. */
  private withCrossProcessLock<T>(fn: () => T): T {
    mkdirSync(this.dataDir, { recursive: true });
    const deadline = Date.now() + 5_000;
    let fd: number | null = null;
    while (fd === null) {
      try {
        fd = openSync(this.commitLockPath, "wx", 0o600);
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
        } catch {
          // best-effort metadata write; lock is still exclusively held by fd
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw err;
        // Only reclaim a lock if its owning PID is dead, or if an uninitialized lockfile is >5s stale.
        try {
          let ownerPid: number | null = null;
          try {
            const raw = readFileSync(this.commitLockPath, "utf8").trim();
            if (raw) {
              const parsed = JSON.parse(raw) as { pid?: unknown };
              if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
                ownerPid = parsed.pid;
              }
            }
          } catch {
            // unreadable or partially written lockfile; fall back to mtime check below
          }
          if (ownerPid !== null) {
            if (!this.isProcessAlive(ownerPid)) {
              unlinkSync(this.commitLockPath);
              continue;
            }
          } else {
            const st = statSync(this.commitLockPath);
            if (Date.now() - st.mtimeMs > 5_000) {
              unlinkSync(this.commitLockPath);
              continue;
            }
          }
        } catch {
          continue;
        }
        if (Date.now() > deadline) {
          throw new PageAuthorityError("lock_timeout", "Timed out acquiring page store commit lock.", 503);
        }
        // Brief synchronous backoff
        const spinUntil = Date.now() + 5;
        while (Date.now() < spinUntil) {
          // busy wait 5ms
        }
      }
    }
    try {
      return fn();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(this.commitLockPath);
      } catch {
        // ignore
      }
    }
  }

  /** Serializes all in-process mutations targeting a given pageId (or thread binding key). */
  private async withPageLock<T>(lockKey: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.pageLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.pageLocks.set(lockKey, chained);
    await prev;
    try {
      this.refreshFromDiskIfChanged();
      return await fn();
    } finally {
      release();
      if (this.pageLocks.get(lockKey) === chained) {
        this.pageLocks.delete(lockKey);
      }
    }
  }

  private loadPageFromDisk(pageId: string): void {
    const statePath = join(this.pagesDir, `${pageId}.json`);
    if (!existsSync(statePath)) return;
    const sig = fileSignature(statePath);
    if (sig && this.pageDiskSigs.get(pageId) === sig && this.pages.has(pageId)) {
      return;
    }
    const state = JSON.parse(readFileSync(statePath, "utf8")) as PageDocumentState;
    const repaired = repairPageTableCells(state);
    this.pages.set(pageId, state);
    if (sig) this.pageDiskSigs.set(pageId, sig);
    const ydoc = new Y.Doc();
    if (typeof state.yjsStateBase64 === "string" && state.yjsStateBase64.length > 0) {
      const embedded = Buffer.from(state.yjsStateBase64, "base64");
      if (embedded.length > 0) Y.applyUpdate(ydoc, new Uint8Array(embedded));
    } else {
      const yjsPath = join(this.pagesDir, `${pageId}.yjs`);
      if (existsSync(yjsPath)) {
        const buf = readFileSync(yjsPath);
        if (buf.length > 0) Y.applyUpdate(ydoc, new Uint8Array(buf));
      } else {
        writeStateToYDoc(ydoc, state);
      }
    }
    if (repaired || hasWrappedYjsTableCells(ydoc)) {
      writeStateToYDoc(ydoc, state, "authority-repair", { syncProseFragment: false });
      state.yjsStateBase64 = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
    }
    this.ydocs.set(pageId, ydoc);
  }

  private loadFromDisk(): void {
    if (!existsSync(this.indexPath)) return;
    try {
      const idxSig = fileSignature(this.indexPath);
      const idx = JSON.parse(readFileSync(this.indexPath, "utf8")) as PersistedPageIndex;
      const nextCollectionDir = normalizeActiveCollectionDir(idx.activeCollectionDir);
      const switchedGeneration = nextCollectionDir !== this.activeCollectionDir;
      this.applyActiveCollectionDir(nextCollectionDir);
      this.indexDiskSig = idxSig;
      this.threadBindings.clear();
      this.standingAdmissions.clear();
      this.workspaceFallbackOwners.clear();
      for (const [k, v] of Object.entries(idx.threadBindings ?? {})) {
        this.threadBindings.set(k, v);
      }
      for (const [k, v] of Object.entries(idx.standingAdmissions ?? {})) {
        this.standingAdmissions.set(k, v);
      }
      for (const [k, v] of Object.entries(idx.workspaceFallbackOwners ?? {})) {
        this.workspaceFallbackOwners.set(k, v);
      }
      if (switchedGeneration) {
        this.pages.clear();
        this.ydocs.clear();
        this.pageDiskSigs.clear();
      } else {
        const validIds = new Set(idx.pageIds ?? []);
        for (const existingId of Array.from(this.pages.keys())) {
          if (!validIds.has(existingId)) {
            this.pages.delete(existingId);
            this.ydocs.delete(existingId);
            this.pageDiskSigs.delete(existingId);
          }
        }
      }
      for (const pageId of idx.pageIds ?? []) {
        this.loadPageFromDisk(pageId);
      }
    } catch {
      // Ignore corrupt index on fresh load; caller can restore from backup
    }
  }

  /** Reloads index or changed page files if another process wrote to `dataDir`. */
  refreshFromDiskIfChanged(pageId?: string): void {
    const idxSig = fileSignature(this.indexPath);
    if (idxSig && idxSig !== this.indexDiskSig) {
      this.loadFromDisk();
      return;
    }
    if (pageId) {
      const pSig = fileSignature(join(this.pagesDir, `${pageId}.json`));
      if (pSig && pSig !== this.pageDiskSigs.get(pageId)) {
        this.loadPageFromDisk(pageId);
      }
    }
  }

  private buildIndexPayload(extra?: { pageId?: string; threadBinding?: ThreadBinding }): PersistedPageIndex {
    const threadBindings = Object.fromEntries(this.threadBindings.entries());
    if (extra?.threadBinding && extra.pageId) {
      threadBindings[threadBindingKey(extra.threadBinding)] = extra.pageId;
    }
    const pageIdSet = new Set(this.pages.keys());
    if (extra?.pageId) pageIdSet.add(extra.pageId);
    return {
      formatVersion: 1,
      ...(this.activeCollectionDir ? { activeCollectionDir: this.activeCollectionDir } : {}),
      threadBindings,
      standingAdmissions: Object.fromEntries(this.standingAdmissions.entries()),
      workspaceFallbackOwners: Object.fromEntries(this.workspaceFallbackOwners.entries()),
      pageIds: Array.from(pageIdSet).sort(),
    };
  }

  private persistIndexOnly(): void {
    this.withCrossProcessLock(() => {
      const idx = this.buildIndexPayload();
      atomicWriteFile(this.indexPath, JSON.stringify(idx, null, 2));
      this.indexDiskSig = fileSignature(this.indexPath);
    });
  }

  /**
   * Fail-closed atomic disk commit (A66@2 PARTIAL_SAVE):
   * 1. Encodes canonical Yjs state and embeds `yjsStateBase64` inside `draftState`.
   * 2. Writes mirrored `pages/<pageId>.yjs` FIRST — if `.yjs` write/rename fails (e.g. EISDIR),
   *    aborts BEFORE touching `pages/<pageId>.json`, `index.json`, or in-memory state!
   * 3. Atomically writes `pages/<pageId>.json` (which acts as the single atomic commit point for
   *    record + Yjs document + receipts) and `index.json`.
   * 4. ONLY AFTER ALL disk writes succeed does it publish into live in-memory maps.
   */
  private commitPageTransaction(
    draftState: PageDocumentState,
    draftYDoc: Y.Doc,
    options?: { newThreadBinding?: ThreadBinding },
  ): void {
    this.withCrossProcessLock(() => {
      const pageId = draftState.pageId;
      const pageJsonPath = join(this.pagesDir, `${pageId}.json`);
      const pageYjsPath = join(this.pagesDir, `${pageId}.yjs`);
      const yjsBytes = Y.encodeStateAsUpdate(draftYDoc);
      draftState.yjsStateBase64 = Buffer.from(yjsBytes).toString("base64");

      const idxPayload = this.buildIndexPayload({
        pageId,
        ...(options?.newThreadBinding ? { threadBinding: options.newThreadBinding } : {}),
      });

      // Write mirrored .yjs FIRST so any .yjs failure aborts BEFORE .json (and its receipts) ever commits!
      atomicWriteFile(pageYjsPath, yjsBytes);
      atomicWriteFile(pageJsonPath, JSON.stringify(draftState, null, 2));
      atomicWriteFile(this.indexPath, JSON.stringify(idxPayload, null, 2));

      // Publish to live in-memory state ONLY after durable disk writes succeeded
      this.pages.set(pageId, draftState);
      this.ydocs.set(pageId, draftYDoc);
      if (options?.newThreadBinding) {
        this.threadBindings.set(threadBindingKey(options.newThreadBinding), pageId);
      }
      const pSig = fileSignature(pageJsonPath);
      if (pSig) this.pageDiskSigs.set(pageId, pSig);
      this.indexDiskSig = fileSignature(this.indexPath);
    });
  }

  private ensureYDoc(
    pageId: string,
    state: PageDocumentState,
    options?: { persistIfMigrated?: boolean },
  ): Y.Doc {
    let doc = this.ydocs.get(pageId);
    if (!doc) {
      const fresh = new Y.Doc();
      writeStateToYDoc(fresh, state);
      const hasPersistedPage = existsSync(join(this.pagesDir, `${pageId}.json`));
      if (options?.persistIfMigrated && hasPersistedPage) {
        this.commitPageTransaction(deepClone(state), fresh);
        return this.ydocs.get(pageId) ?? fresh;
      }
      if (!hasPersistedPage) {
        this.ydocs.set(pageId, fresh);
      }
      return fresh;
    }
    if (!doc.getMap("meta").get("xmlFragmentInitialized")) {
      const migrated = cloneYDoc(doc);
      migrated.transact(() => {
        if (state.blocks.length > 0 && migrated.getXmlFragment("default").length === 0) {
          syncBlocksToXmlFragment(migrated, state.blocks);
        }
        migrated.getMap("meta").set("xmlFragmentInitialized", true);
      }, "authority-xml-migrate");
      if (options?.persistIfMigrated && existsSync(join(this.pagesDir, `${pageId}.json`))) {
        // Persist migrated XmlFragment + format marker durably BEFORE returning the first snapshot
        // so a room restart before any user edit reloads the exact same CRDT clientID & clocks.
        this.commitPageTransaction(deepClone(state), migrated);
        return this.ydocs.get(pageId) ?? migrated;
      }
      // Keep detached until durably committed (e.g. read-only createBackup or in-flight mutator).
      return migrated;
    }
    return doc;
  }

  // -------------------------------------------------------------------------
  // Standing Team Admission & Workspace Configuration
  // -------------------------------------------------------------------------

  setStandingTeamAdmission(admission: StandingTeamAdmission): void {
    this.refreshFromDiskIfChanged();
    const affectedPages = Array.from(this.pages.values()).filter(
      (p) =>
        p.visibility === "thread" &&
        p.threadBinding?.teamId === admission.teamId &&
        p.workspaceId === admission.workspaceId,
    );
    const beforeRosters = new Map<string, Map<string, PageMember>>();
    for (const page of affectedPages) {
      beforeRosters.set(page.pageId, this.getEffectiveMembers(page));
    }

    const prev = this.standingAdmissions.get(admission.teamId);
    this.standingAdmissions.set(admission.teamId, deepClone(admission));
    try {
      this.persistIndexOnly();
    } catch (err) {
      if (prev) this.standingAdmissions.set(admission.teamId, prev);
      else this.standingAdmissions.delete(admission.teamId);
      throw err;
    }

    // Enforce live membership revocations and role changes on already-materialized team thread pages
    for (const page of affectedPages) {
      const before = beforeRosters.get(page.pageId);
      if (!before) continue;
      const after = this.getEffectiveMembers(page);
      for (const [actorId, prevMember] of before.entries()) {
        const nextMember = after.get(actorId);
        if (!nextMember) {
          this.emitMemberRevoked(page.pageId, actorId);
        } else if (prevMember.role !== nextMember.role) {
          this.emitPageEvent(page.pageId, {
            type: "member.role_changed",
            seq: page.seq,
            docGeneration: page.docGeneration,
            payload: { actorId, role: nextMember.role },
          });
        }
      }
    }

    this.opLog("standing_admission.set", "ok", { actorId: admission.grantedBy });
  }

  getStandingTeamAdmission(teamId: string): StandingTeamAdmission | undefined {
    this.refreshFromDiskIfChanged();
    const found = this.standingAdmissions.get(teamId);
    return found ? deepClone(found) : undefined;
  }

  setWorkspaceFallbackOwner(
    workspaceId: string,
    owner: { actorId: string; handle: string; displayName?: string },
  ): void {
    this.refreshFromDiskIfChanged();
    const prev = this.workspaceFallbackOwners.get(workspaceId);
    this.workspaceFallbackOwners.set(workspaceId, deepClone(owner));
    try {
      this.persistIndexOnly();
    } catch (err) {
      if (prev) this.workspaceFallbackOwners.set(workspaceId, prev);
      else this.workspaceFallbackOwners.delete(workspaceId);
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Access Control & Audience Isolation
  // -------------------------------------------------------------------------

  private assertNotWorkHelper(actor: PageActor): void {
    if (actor.sessionKind === "work") {
      throw new PageAuthorityError(
        "work_helper_forbidden",
        "Ephemeral work helpers do not have access to Living Pages.",
        403,
      );
    }
  }

  private isInheritedMember(member: PageMember): boolean {
    return member.source === "inherited" || (member.source === undefined && Boolean(member.inheritedFromTeam));
  }

  /**
   * Computes the live effective membership roster for a page:
   * - For non-standalone thread pages bound to a team, inherits live human & agent roles
   *   from `StandingTeamAdmission`, skipping page-level `revokedActorIds`.
   * - Preserves explicit `source: "direct"` page grants (e.g., `addHumanMember`, redeemed invites,
   *   explicit agent admission, explicit role overrides) unless revoked.
   * - Always preserves `page.ownerId` with role `"owner"`.
   */
  private getEffectiveMembers(page: PageDocumentState): Map<string, PageMember> {
    const effective = new Map<string, PageMember>();
    const revoked = new Set(page.revokedActorIds ?? []);

    if (page.visibility === "thread" && page.threadBinding?.teamId) {
      const standing = this.standingAdmissions.get(page.threadBinding.teamId);
      if (standing && standing.workspaceId === page.workspaceId) {
        for (const hm of standing.humanMembers) {
          if (revoked.has(hm.actorId) && hm.actorId !== page.ownerId) continue;
          effective.set(hm.actorId, {
            actorId: hm.actorId,
            kind: "human",
            handle: hm.handle,
            displayName: hm.displayName,
            role: hm.role,
            addedAt: standing.grantedAt,
            addedBy: standing.grantedBy,
            source: "inherited",
            inheritedFromTeam: standing.teamId,
          });
        }
        const designated = standing.designatedHumanOwner;
        if (
          !effective.has(designated.actorId) &&
          (!revoked.has(designated.actorId) || designated.actorId === page.ownerId)
        ) {
          effective.set(designated.actorId, {
            actorId: designated.actorId,
            kind: "human",
            handle: designated.handle,
            displayName: designated.displayName,
            role: "editor",
            addedAt: standing.grantedAt,
            addedBy: standing.grantedBy,
            source: "inherited",
            inheritedFromTeam: standing.teamId,
          });
        }
        for (const ag of standing.agents) {
          if (revoked.has(ag.actorId)) continue;
          effective.set(ag.actorId, {
            actorId: ag.actorId,
            kind: "agent",
            handle: ag.handle,
            displayName: ag.displayName,
            role: "admitted_agent",
            harness: ag.harness,
            addedAt: standing.grantedAt,
            addedBy: standing.grantedBy,
            source: "inherited",
            inheritedFromTeam: standing.teamId,
          });
        }
      }
    }

    for (const member of Object.values(page.members)) {
      if (this.isInheritedMember(member)) continue;
      if (revoked.has(member.actorId) && member.actorId !== page.ownerId) continue;
      effective.set(member.actorId, member);
    }

    const ownerRecord = page.members[page.ownerId] ?? effective.get(page.ownerId);
    if (ownerRecord) {
      effective.set(page.ownerId, {
        ...ownerRecord,
        role: "owner",
      });
    }

    return effective;
  }

  private resolveEffectiveMember(actor: PageActor, page: PageDocumentState): PageMember | null {
    this.assertNotWorkHelper(actor);
    const member = this.getEffectiveMembers(page).get(actor.actorId) ?? null;
    if (!member || member.kind !== actor.kind) return null;
    return member;
  }

  private assertAccess(
    actor: PageActor,
    page: PageDocumentState,
    capability: "read" | "human_edit" | "agent_write" | "decide" | "owner",
  ): PageMember {
    this.assertNotWorkHelper(actor);
    const member = this.resolveEffectiveMember(actor, page);
    if (!member) {
      this.opLog("access.denied", "not_member", { pageId: page.pageId, actorId: actor.actorId });
      throw new PageAuthorityError("access_denied", "You do not have access to this page.", 403);
    }

    // Enforce private-page agent audience isolation on EVERY access
    if (actor.kind === "agent" && (page.visibility === "private" || member.isolatedSessionRequired)) {
      const isIsolated =
        actor.audienceScope === "page_isolated" && actor.isolatedPageId === page.pageId;
      if (!isIsolated) {
        this.opLog("access.denied", "isolated_session_required", {
          pageId: page.pageId,
          actorId: actor.actorId,
        });
        throw new PageAuthorityError(
          "isolated_session_required",
          "Private page requires a page-isolated agent session whose delivery audience does not extend outside this page.",
          403,
        );
      }
    }

    switch (capability) {
      case "read":
        return member;
      case "human_edit":
        if (actor.kind !== "human" || (member.role !== "owner" && member.role !== "editor")) {
          throw new PageAuthorityError("forbidden", "Editor access is required to edit this page.", 403);
        }
        return member;
      case "decide":
        if (actor.kind !== "human" || (member.role !== "owner" && member.role !== "editor")) {
          throw new PageAuthorityError(
            "forbidden",
            "Human editor or owner access is required for review decisions.",
            403,
          );
        }
        return member;
      case "agent_write":
        if (member.role === "viewer") {
          throw new PageAuthorityError("forbidden", "Viewers cannot modify or propose on this page.", 403);
        }
        return member;
      case "owner":
        if (actor.kind !== "human" || member.role !== "owner" || page.ownerId !== actor.actorId) {
          throw new PageAuthorityError("forbidden", "Page owner access is required for this action.", 403);
        }
        return member;
    }
  }

  private assertNotArchived(page: PageDocumentState): void {
    if (page.archived) {
      throw new PageAuthorityError("page_archived", "This page is archived and read-only.", 409);
    }
  }

  // -------------------------------------------------------------------------
  // Lazy 1:1 Thread Binding & Page Creation
  // -------------------------------------------------------------------------

  /**
   * Looks up an existing bound Page for `(workspaceId, threadId)`:
   * 1. Checks exact `threadBindingKey(binding)` first.
   * 2. Falls back to scanning `this.threadBindings` / `this.pages` for any binding matching
   *    the same `(workspaceId, threadId)` regardless of `source` (e.g. `"board"` vs `"hq/team-a"`),
   *    ensuring TUI, MCP, and CLI always land on the exact same `pageId`.
   */
  findExistingThreadPage(
    binding: ThreadBinding,
  ): { pageId: string; threadBinding: ThreadBinding } | null {
    this.refreshFromDiskIfChanged();
    const exactKey = threadBindingKey(binding);
    const exactId = this.threadBindings.get(exactKey);
    if (exactId) {
      this.refreshFromDiskIfChanged(exactId);
      const page = this.pages.get(exactId);
      return {
        pageId: exactId,
        threadBinding: deepClone(page?.threadBinding ?? binding),
      };
    }
    return this.findThreadPageBinding(binding.workspaceId, binding.threadId);
  }

  /**
   * Returns the canonical bound Page ID and `ThreadBinding` if a Page is already bound to
   * `(workspaceId, threadId)`, regardless of `source`.
   */
  findThreadPageBinding(
    workspaceId: string,
    threadId: string,
  ): { pageId: string; threadBinding: ThreadBinding } | null {
    this.refreshFromDiskIfChanged();
    const ws = workspaceId.trim();
    const tid = threadId.trim();
    if (!ws || !tid) return null;
    const prefix = `${ws}::`;
    const suffix = `::${tid}`;
    for (const [k, pageId] of this.threadBindings.entries()) {
      if (!k.startsWith(prefix) || !k.endsWith(suffix)) continue;
      if (k.length < prefix.length + suffix.length) continue;
      this.refreshFromDiskIfChanged(pageId);
      const page = this.pages.get(pageId);
      if (
        page?.threadBinding &&
        page.threadBinding.workspaceId === ws &&
        page.threadBinding.threadId === tid
      ) {
        return { pageId, threadBinding: deepClone(page.threadBinding) };
      }
      const source = k.slice(prefix.length, k.length - suffix.length);
      return {
        pageId,
        threadBinding: {
          workspaceId: ws,
          source,
          threadId: tid,
        },
      };
    }
    for (const page of this.pages.values()) {
      if (page.threadBinding?.workspaceId === ws && page.threadBinding?.threadId === tid) {
        return { pageId: page.pageId, threadBinding: deepClone(page.threadBinding) };
      }
    }
    return null;
  }

  /**
   * Resolves an existing bound Page by plain `threadId` (with optional `workspaceId`) strictly
   * enforcing actor admission. Used by authenticated remote HTTP/CLI `--thread` calls.
   */
  findAccessibleThreadPageByThreadId(
    actor: PageActor,
    threadId: string,
    workspaceId?: string,
  ): { pageId: string; threadBinding: ThreadBinding } {
    this.assertNotWorkHelper(actor);
    this.refreshFromDiskIfChanged();
    const tid = threadId.trim();
    const ws = workspaceId?.trim() || undefined;
    if (!tid) {
      throw new PageAuthorityError("invalid_request", "threadId is required.", 400);
    }

    const allMatches: PageDocumentState[] = [];
    for (const page of this.pages.values()) {
      if (!page.threadBinding || page.threadBinding.threadId !== tid) continue;
      if (ws && page.workspaceId !== ws) continue;
      allMatches.push(page);
    }

    const accessible = allMatches.filter((page) => {
      try {
        this.assertAccess(actor, page, "read");
        return true;
      } catch {
        return false;
      }
    });
    if (accessible.length === 1) {
      const page = accessible[0]!;
      return { pageId: page.pageId, threadBinding: deepClone(page.threadBinding!) };
    }
    if (accessible.length > 1) {
      const workspaces = [...new Set(accessible.map((p) => p.workspaceId))];
      throw new PageAuthorityError(
        "ambiguous_thread",
        `Ambiguous thread "${tid}": bound in multiple workspaces (${workspaces.join(", ")}). Pass an explicit pageId or workspaceId.`,
        400,
      );
    }
    if (allMatches.length > 0) {
      throw new PageAuthorityError("forbidden", "You do not have access to this thread's Living Page.", 403);
    }
    throw new PageAuthorityError(
      "page_not_found",
      `No Living Page is bound to thread "${tid}". Pass an explicit pageId or threadBinding.`,
      404,
    );
  }

  /** Lists all pages with a durable pending first-draft thread pointer notice. */
  listPendingFirstDraftNotices(): FirstDraftNotice[] {
    this.refreshFromDiskIfChanged();
    const out: FirstDraftNotice[] = [];
    for (const page of this.pages.values()) {
      if (page.firstDraftNotice?.status === "pending") {
        out.push(deepClone(page.firstDraftNotice));
      }
    }
    return out.sort((a, b) => a.triggeredAt.localeCompare(b.triggeredAt));
  }

  /** Reconnect and watchdog replay use only pending pointers written with the original operation. */
  listPendingCommentDeliveries(): PageCommentDeliveryRef[] {
    this.refreshFromDiskIfChanged();
    const refs: PageCommentDeliveryRef[] = [];
    const now = this.nowFn();
    for (const page of this.pages.values()) {
      if (!commentDestination(page)) continue;
      for (const [commentId, entry] of Object.entries(page.pendingCommentDeliveries ?? {})) {
        if (!entry.claim || entry.claim.expiresAt <= now) {
          refs.push({ pageId: page.pageId, commentId });
        }
      }
    }
    return refs;
  }

  async claimCommentDelivery(
    pageId: string,
    commentId: string,
    claimId: string,
  ): Promise<PageCommentDelivery | null> {
    return this.withPageLock(pageId, () => {
      this.refreshFromDiskIfChanged(pageId);
      const page = this.pages.get(pageId);
      const entry = page?.pendingCommentDeliveries?.[commentId];
      if (!claimId || !page || !entry) return null;
      const binding = commentDestination(page);
      if (!binding) return null;
      const now = this.nowFn();
      if (entry.claim && entry.claim.expiresAt > now && entry.claim.id !== claimId) return null;
      const thread = page.commentThreads[entry.commentThreadId];
      // A retried parent or earlier reply must reach Board before a later reply in this discussion.
      const comment = thread?.comments.find((c) => page.pendingCommentDeliveries![c.commentId]);
      if (!thread || comment?.commentId !== commentId) return null;
      const members = this.getEffectiveMembers(page);
      const author = members.get(comment.authorId);
      if (
        author?.kind !== comment.authorKind || !isBoardCommentAuthor(author) || isAskDiscussion(page, thread, commentId) ||
        (comment.authorKind === "agent" && (!entry.authorSessionId || !binding.teamId))
      ) {
        // Revocation or a discussion becoming Ask-scoped also fences pending retries.
        const draft = deepClone(page);
        delete draft.pendingCommentDeliveries![commentId];
        this.commitPageTransaction(draft, this.ensureYDoc(pageId, page));
        return null;
      }
      if (!entry.claim || entry.claim.expiresAt <= now) {
        const draft = deepClone(page);
        draft.pendingCommentDeliveries![commentId]!.claim = {
          id: claimId,
          expiresAt: now + COMMENT_DELIVERY_LEASE_MS,
        };
        this.commitPageTransaction(draft, this.ensureYDoc(pageId, page));
      }
      return {
        pageId,
        commentId,
        threadBinding: deepClone(binding),
        commentThreadId: thread.commentThreadId,
        authorId: comment.authorId,
        authorHandle: comment.authorHandle,
        authorKind: comment.authorKind,
        ...(comment.authorKind === "agent" ? { authorSessionId: entry.authorSessionId } : {}),
        text: comment.text,
        quotedText: typeof thread.quotedText === "string" ? thread.quotedText : "",
        isReply: thread.comments[0]?.commentId !== commentId,
        createdAt: comment.createdAt,
        agentActorIds: Array.from(members.values())
          .filter((m) => m.kind === "agent" && m.role === "admitted_agent" && !m.isolatedSessionRequired)
          .map((m) => m.actorId),
      };
    });
  }

  async completeCommentDelivery(pageId: string, commentId: string, claimId: string): Promise<boolean> {
    return this.withPageLock(pageId, () => {
      this.refreshFromDiskIfChanged(pageId);
      const page = this.pages.get(pageId);
      if (!claimId || page?.pendingCommentDeliveries?.[commentId]?.claim?.id !== claimId) return false;
      const draft = deepClone(page);
      delete draft.pendingCommentDeliveries![commentId];
      this.commitPageTransaction(draft, this.ensureYDoc(pageId, page));
      return true;
    });
  }

  /** Marks a page's first-draft thread pointer notice as durably posted (idempotent). */
  async markFirstDraftNoticePosted(
    pageId: string,
    messageId?: string,
  ): Promise<FirstDraftNotice | null> {
    return this.withPageLock(pageId, () => {
      this.refreshFromDiskIfChanged(pageId);
      const page = this.pages.get(pageId);
      if (!page || !page.firstDraftNotice) return null;
      if (page.firstDraftNotice.status === "posted") {
        return deepClone(page.firstDraftNotice);
      }
      const draft = deepClone(page);
      draft.firstDraftNotice = {
        ...draft.firstDraftNotice!,
        status: "posted",
        postedAt: this.nowIso(),
        ...(messageId ? { messageId } : {}),
      };
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(draft.pageId, page)));
      return deepClone(draft.firstDraftNotice);
    });
  }

  private buildThreadAudiencePreview(binding: ThreadBinding): PageMember[] {
    const members: PageMember[] = [];
    const standing = binding.teamId ? this.standingAdmissions.get(binding.teamId) : undefined;
    if (standing && standing.workspaceId === binding.workspaceId) {
      const seen = new Set<string>();
      for (const h of standing.humanMembers) {
        seen.add(h.actorId);
        members.push({
          actorId: h.actorId,
          kind: "human",
          handle: h.handle,
          displayName: h.displayName,
          role: h.role,
          addedAt: standing.grantedAt,
          addedBy: standing.grantedBy,
          source: "inherited",
          inheritedFromTeam: standing.teamId,
        });
      }
      if (!seen.has(standing.designatedHumanOwner.actorId)) {
        members.push({
          actorId: standing.designatedHumanOwner.actorId,
          kind: "human",
          handle: standing.designatedHumanOwner.handle,
          displayName: standing.designatedHumanOwner.displayName,
          role: "editor",
          addedAt: standing.grantedAt,
          addedBy: standing.grantedBy,
          source: "inherited",
          inheritedFromTeam: standing.teamId,
        });
      }
      for (const ag of standing.agents) {
        members.push({
          actorId: ag.actorId,
          kind: "agent",
          handle: ag.handle,
          displayName: ag.displayName,
          role: "admitted_agent",
          harness: ag.harness,
          addedAt: standing.grantedAt,
          addedBy: standing.grantedBy,
          source: "inherited",
          inheritedFromTeam: standing.teamId,
        });
      }
    }
    return members;
  }

  private checkUnmaterializedThreadAccess(actor: PageActor, binding: ThreadBinding): PageRole {
    this.assertNotWorkHelper(actor);
    const audience = this.buildThreadAudiencePreview(binding);
    const found = audience.find((m) => m.actorId === actor.actorId);
    if (found) return found.role;

    const fallback = this.workspaceFallbackOwners.get(binding.workspaceId);
    if (actor.kind === "human" && fallback && fallback.actorId === actor.actorId) {
      return "editor";
    }

    if (actor.kind === "human" && !binding.teamId) {
      return "editor";
    }

    throw new PageAuthorityError(
      "access_denied",
      "Actor is not authorized for this thread's Page.",
      403,
    );
  }

  resolveThreadPage(actor: PageActor, binding: ThreadBinding): ThreadPageResolution {
    this.assertNotWorkHelper(actor);
    this.refreshFromDiskIfChanged();
    const found = this.findExistingThreadPage(binding);
    const existingId = found?.pageId ?? deterministicThreadPageId(binding);
    const existing = this.pages.get(existingId);

    if (existing) {
      this.assertAccess(actor, existing, "read");
      return {
        materialized: true,
        pageId: existing.pageId,
        title: existing.title,
        workspaceId: existing.workspaceId,
        threadBinding: deepClone(existing.threadBinding ?? binding),
        audiencePreview: Array.from(this.getEffectiveMembers(existing).values()).map((m) => ({
          actorId: m.actorId,
          handle: m.handle,
          kind: m.kind,
          role: m.role,
          ...(m.harness ? { harness: m.harness } : {}),
        })),
        page: this.buildReadResult(existing, {
          includeBlocks: true,
          includeProposals: true,
          includeComments: true,
          includeAsks: true,
        }),
      };
    }

    const callerRole = this.checkUnmaterializedThreadAccess(actor, binding);
    const audience = this.buildThreadAudiencePreview(binding);
    if (!audience.some((m) => m.actorId === actor.actorId)) {
      audience.push({
        actorId: actor.actorId,
        kind: actor.kind,
        handle: actor.handle,
        displayName: actor.displayName,
        role: callerRole,
        ...(actor.harness ? { harness: actor.harness } : {}),
        addedAt: this.nowIso(),
        addedBy: actor.actorId,
      });
    }

    return {
      materialized: false,
      pageId: existingId,
      title: binding.threadTitle?.trim() || `Thread ${binding.threadId}`,
      workspaceId: binding.workspaceId,
      threadBinding: deepClone(binding),
      audiencePreview: audience.map((m) => ({
        actorId: m.actorId,
        handle: m.handle,
        kind: m.kind,
        role: m.role,
        ...(m.harness ? { harness: m.harness } : {}),
      })),
    };
  }

  /**
   * Explicitly materializes a 1:1 thread page on human/editor request (idempotent if already materialized).
   */
  async materializeThreadPage(
    actor: PageActor,
    binding: ThreadBinding,
    options?: { unverifiedThreadBinding?: boolean },
  ): Promise<ThreadPageResolution> {
    this.assertNotWorkHelper(actor);
    const foundBefore = this.findExistingThreadPage(binding);
    const lockId = foundBefore?.pageId ?? deterministicThreadPageId(binding);
    await this.withPageLock(lockId, () => {
      this.refreshFromDiskIfChanged(lockId);
      const foundAfter = this.findExistingThreadPage(binding);
      const pageId = foundAfter?.pageId ?? lockId;
      if (this.pages.has(pageId)) {
        const existing = this.pages.get(pageId)!;
        this.assertAccess(actor, existing, "read");
        return;
      }
      const { draft, draftYDoc } = this.buildInitialThreadPageDraft(actor, binding, options);
      this.commitPageTransaction(draft, draftYDoc, { newThreadBinding: binding });
      this.opLog("page.materialized", "ok", { pageId: draft.pageId, actorId: actor.actorId });
      this.emitPageEvent(draft.pageId, {
        type: "page.materialized",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { actorId: actor.actorId },
      });
    });
    return this.resolveThreadPage(actor, binding);
  }

  /**
   * Builds an initial thread-page draft strictly in memory (NEVER mutates `this.pages`,
   * `this.threadBindings`, or disk until the full first contribution passes validation
   * and commits via `commitPageTransaction`).
   */
  private buildInitialThreadPageDraft(
    actor: PageActor,
    binding: ThreadBinding,
    options?: { requesterId?: string; unverifiedThreadBinding?: boolean },
  ): { draft: PageDocumentState; draftYDoc: Y.Doc } {
    const found = this.findExistingThreadPage(binding);
    const pageId = found?.pageId ?? deterministicThreadPageId(binding);
    const callerRole = this.checkUnmaterializedThreadAccess(actor, binding);
    if (callerRole === "viewer") {
      throw new PageAuthorityError("forbidden", "Viewers cannot materialize or write to a page.", 403);
    }

    const now = this.nowIso();
    const audience = this.buildThreadAudiencePreview(binding);
    const members: Record<string, PageMember> = {};
    for (const m of audience) {
      members[m.actorId] = m;
    }
    if (!members[actor.actorId]) {
      members[actor.actorId] = {
        actorId: actor.actorId,
        kind: actor.kind,
        handle: actor.handle,
        displayName: actor.displayName,
        role: callerRole,
        ...(actor.harness ? { harness: actor.harness } : {}),
        addedAt: now,
        addedBy: actor.actorId,
        source: "direct",
      };
    }

    let ownerId: string | undefined;
    if (actor.kind === "human") {
      ownerId = actor.actorId;
    } else {
      if (options?.requesterId) {
        const reqMember = members[options.requesterId];
        if (
          reqMember &&
          reqMember.kind === "human" &&
          (reqMember.role === "editor" || reqMember.role === "owner")
        ) {
          ownerId = reqMember.actorId;
        }
      }
      if (!ownerId && binding.teamId) {
        const standing = this.standingAdmissions.get(binding.teamId);
        if (standing && standing.workspaceId === binding.workspaceId) {
          const designated = standing.designatedHumanOwner;
          ownerId = designated.actorId;
          if (!members[designated.actorId]) {
            members[designated.actorId] = {
              actorId: designated.actorId,
              kind: "human",
              handle: designated.handle,
              displayName: designated.displayName,
              role: "owner",
              addedAt: now,
              addedBy: standing.grantedBy,
              inheritedFromTeam: standing.teamId,
            };
          }
        }
      }
      if (!ownerId) {
        const fallback = this.workspaceFallbackOwners.get(binding.workspaceId);
        if (fallback) {
          ownerId = fallback.actorId;
          if (!members[fallback.actorId]) {
            members[fallback.actorId] = {
              actorId: fallback.actorId,
              kind: "human",
              handle: fallback.handle,
              displayName: fallback.displayName,
              role: "owner",
              addedAt: now,
              addedBy: fallback.actorId,
            };
          }
        }
      }
      if (!ownerId) {
        throw new PageAuthorityError(
          "no_designated_human_owner",
          "Cannot materialize an agent-first page without a designated human owner.",
          400,
        );
      }
    }

    members[ownerId]!.role = "owner";
    members[ownerId]!.source = "direct";
    delete members[ownerId]!.inheritedFromTeam;

    const title = binding.threadTitle?.trim() || `Thread ${binding.threadId}`;
    const initialRevision: PageRevision = {
      revisionId: `rev_${randomUUID().slice(0, 12)}`,
      pageId,
      seq: 1,
      docGeneration: 1,
      kind: "initial",
      summary: "Page created",
      title,
      blockSnapshots: [],
      authors: [actor.handle],
      reviewers: [],
      createdAt: now,
      createdBy: actor.actorId,
    };

    const draft: PageDocumentState = {
      pageId,
      workspaceId: binding.workspaceId,
      title,
      visibility: "thread",
      threadBinding: deepClone(binding),
      ...(options?.unverifiedThreadBinding ? { unverifiedThreadBinding: true } : {}),
      ownerId,
      archived: false,
      seq: 1,
      docGeneration: 1,
      createdAt: now,
      updatedAt: now,
      lastCheckpointAt: now,
      blocks: [],
      members,
      invites: {},
      proposals: {},
      commentThreads: {},
      asks: {},
      tasks: {},
      revisions: [initialRevision],
      changes: [
        {
          seq: 1,
          pageId,
          kind: "page_created",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          summary: `Started page "${title}"`,
          revisionId: initialRevision.revisionId,
          createdAt: now,
        },
      ],
      readCursors: {},
      assets: {},
      receipts: {},
      runReceipts: {},
    };

    const draftYDoc = new Y.Doc();
    writeStateToYDoc(draftYDoc, draft);
    return { draft, draftYDoc };
  }

  /** Creates a standalone private draft visible only to its human creator. */
  async createPrivatePage(
    creator: PageActor,
    params: {
      workspaceId: string;
      title: string;
      initialBlocks?: PageBlockInput[];
    },
  ): Promise<PageReadResult> {
    this.assertNotWorkHelper(creator);
    if (creator.kind !== "human") {
      throw new PageAuthorityError("forbidden", "Only a human may create a standalone private page.", 403);
    }
    const pageId = `pg_${randomUUID().slice(0, 12)}`;
    return this.withPageLock(pageId, () => {
      const now = this.nowIso();
      const blocks = (params.initialBlocks ?? []).map((b) =>
        normalizeNewBlock(b, creator.actorId, now, { humanTouched: true }),
      );
      const title = params.title.trim() || "Untitled page";
      const initialRev: PageRevision = {
        revisionId: `rev_${randomUUID().slice(0, 12)}`,
        pageId,
        seq: 1,
        docGeneration: 1,
        kind: "initial",
        summary: "Initial private draft",
        title,
        blockSnapshots: deepClone(blocks),
        authors: [creator.handle],
        reviewers: [],
        createdAt: now,
        createdBy: creator.actorId,
      };
      const draft: PageDocumentState = {
        pageId,
        workspaceId: params.workspaceId,
        title,
        visibility: "private",
        ownerId: creator.actorId,
        archived: false,
        seq: 1,
        docGeneration: 1,
        createdAt: now,
        updatedAt: now,
        lastHumanEditAt: now,
        lastCheckpointAt: now,
        blocks,
        members: {
          [creator.actorId]: {
            actorId: creator.actorId,
            kind: "human",
            handle: creator.handle,
            displayName: creator.displayName,
            role: "owner",
            addedAt: now,
            addedBy: creator.actorId,
            source: "direct",
          },
        },
        invites: {},
        proposals: {},
        commentThreads: {},
        asks: {},
        tasks: {},
        revisions: [initialRev],
        changes: [
          {
            seq: 1,
            pageId,
            kind: "page_created",
            actorId: creator.actorId,
            actorHandle: creator.handle,
            summary: `Created private page "${title}"`,
            revisionId: initialRev.revisionId,
            createdAt: now,
          },
        ],
        readCursors: {
          [creator.actorId]: { actorId: creator.actorId, lastSeenSeq: 1, updatedAt: now },
        },
        assets: {},
        receipts: {},
        runReceipts: {},
      };
      const draftYDoc = new Y.Doc();
      writeStateToYDoc(draftYDoc, draft);
      this.commitPageTransaction(draft, draftYDoc);
      this.opLog("page.create_private", "ok", { pageId, actorId: creator.actorId });
      return this.buildReadResult(draft, { includeBlocks: true });
    });
  }

  // -------------------------------------------------------------------------
  // Sharing, Expiring Single-Use Invites & Agent Admission
  // -------------------------------------------------------------------------

  async createInvite(
    actor: PageActor,
    pageId: string,
    params: {
      invitedUserId: string;
      invitedHandle: string;
      role: "editor" | "viewer";
      ttlMs?: number;
    },
  ): Promise<PageInvite> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      const draft = deepClone(page);
      const nowMs = this.nowFn();
      const invite: PageInvite = {
        inviteId: `inv_${randomUUID().slice(0, 12)}`,
        pageId,
        token: randomBytes(24).toString("hex"),
        invitedUserId: params.invitedUserId,
        invitedHandle: params.invitedHandle,
        role: params.role,
        createdBy: actor.actorId,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + (params.ttlMs ?? DEFAULT_INVITE_TTL_MS)).toISOString(),
      };
      draft.invites[invite.inviteId] = invite;
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.opLog("invite.created", "ok", { pageId, actorId: actor.actorId });
      return deepClone(invite);
    });
  }

  async revokeInvite(actor: PageActor, pageId: string, inviteId: string): Promise<void> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      const draft = deepClone(page);
      const inv = draft.invites[inviteId];
      if (!inv) throw new PageAuthorityError("invite_not_found", "Invite not found.", 404);
      inv.revokedAt = this.nowIso();
      inv.revokedBy = actor.actorId;
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.opLog("invite.revoked", "ok", { pageId, actorId: actor.actorId });
    });
  }

  lookupInviteByToken(token: string): { pageId: string; invite: PageInvite } | null {
    this.refreshFromDiskIfChanged();
    for (const [pid, page] of this.pages.entries()) {
      for (const inv of Object.values(page.invites)) {
        if (inv.token === token) {
          return { pageId: pid, invite: deepClone(inv) };
        }
      }
    }
    return null;
  }

  async redeemInvite(
    redeemingHuman: PageActor,
    token: string,
  ): Promise<{ pageId: string; role: PageRole; inviteId: string }> {
    this.assertNotWorkHelper(redeemingHuman);
    if (redeemingHuman.kind !== "human") {
      throw new PageAuthorityError("forbidden", "Only a signed-in human may redeem a page invite.", 403);
    }
    this.refreshFromDiskIfChanged();

    let foundPageId: string | null = null;
    let foundInviteId: string | null = null;
    for (const [pid, page] of this.pages.entries()) {
      for (const inv of Object.values(page.invites)) {
        if (inv.token === token) {
          foundPageId = pid;
          foundInviteId = inv.inviteId;
          break;
        }
      }
      if (foundPageId) break;
    }
    if (!foundPageId || !foundInviteId) {
      throw new PageAuthorityError("invalid_invite", "Invitation link is invalid or unknown.", 404);
    }

    return this.withPageLock(foundPageId, () => {
      const page = this.requirePage(foundPageId!);
      const draft = deepClone(page);
      const inv = draft.invites[foundInviteId!];
      if (!inv) throw new PageAuthorityError("invalid_invite", "Invitation not found.", 404);
      if (inv.revokedAt) {
        throw new PageAuthorityError("invite_revoked", "This invitation was revoked by the page owner.", 403);
      }
      if (inv.redeemedAt) {
        throw new PageAuthorityError("invite_already_used", "This single-use invitation has already been redeemed.", 409);
      }
      if (this.nowFn() > Date.parse(inv.expiresAt)) {
        throw new PageAuthorityError("invite_expired", "This invitation has expired.", 410);
      }
      if (redeemingHuman.actorId !== inv.invitedUserId) {
        this.opLog("invite.forwarded_rejected", "request_access_required", {
          pageId: draft.pageId,
          actorId: redeemingHuman.actorId,
        });
        throw new PageAuthorityError(
          "request_access_required",
          "This invite was issued to a different workspace member. Request access from the page owner.",
          403,
          { pageId: draft.pageId },
        );
      }

      const now = this.nowIso();
      inv.redeemedAt = now;
      inv.redeemedBy = redeemingHuman.actorId;
      if (draft.revokedActorIds) {
        draft.revokedActorIds = draft.revokedActorIds.filter((id) => id !== redeemingHuman.actorId);
      }
      draft.members[redeemingHuman.actorId] = {
        actorId: redeemingHuman.actorId,
        kind: "human",
        handle: redeemingHuman.handle,
        displayName: redeemingHuman.displayName,
        role: inv.role,
        addedAt: now,
        addedBy: inv.createdBy,
        source: "direct",
      };
      this.appendChange(draft, {
        kind: "member_changed",
        actorId: redeemingHuman.actorId,
        actorHandle: redeemingHuman.handle,
        summary: `${redeemingHuman.handle} joined as ${inv.role}`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(draft.pageId, page)));
      this.opLog("invite.redeemed", "ok", { pageId: draft.pageId, actorId: redeemingHuman.actorId });
      return { pageId: draft.pageId, role: inv.role, inviteId: inv.inviteId };
    });
  }

  async admitAgent(
    actor: PageActor,
    pageId: string,
    agent: {
      actorId: string;
      handle: string;
      displayName?: string;
      harness: string;
      supportsIsolation?: boolean;
      isolatedSessionId?: string;
      hasBroaderAudience?: boolean;
    },
  ): Promise<PageMember> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");

      const needsIsolation = page.visibility === "private" || agent.hasBroaderAudience === true;
      if (needsIsolation && agent.supportsIsolation === false) {
        throw new PageAuthorityError(
          "isolation_unavailable",
          `Harness "${agent.harness}" does not support an isolated page-scoped session required for private pages.`,
          403,
        );
      }
      if (needsIsolation && agent.hasBroaderAudience && !agent.isolatedSessionId) {
        throw new PageAuthorityError(
          "isolated_session_required",
          "Agent's existing transcript or delivery audience extends outside this page; an isolated page-scoped session is required.",
          403,
        );
      }

      const draft = deepClone(page);
      const now = this.nowIso();
      const member: PageMember = {
        actorId: agent.actorId,
        kind: "agent",
        handle: agent.handle,
        displayName: agent.displayName,
        role: "admitted_agent",
        harness: agent.harness,
        addedAt: now,
        addedBy: actor.actorId,
        source: "direct",
        ...(needsIsolation
          ? {
              isolatedSessionRequired: true,
              ...(agent.isolatedSessionId ? { isolatedSessionId: agent.isolatedSessionId } : {}),
            }
          : {}),
      };
      draft.members[agent.actorId] = member;
      if (draft.revokedActorIds) {
        draft.revokedActorIds = draft.revokedActorIds.filter((id) => id !== agent.actorId);
      }
      this.appendChange(draft, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Admitted agent ${agent.handle} (${agent.harness})`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.opLog("member.admit_agent", "ok", { pageId, actorId: actor.actorId });
      return deepClone(member);
    });
  }

  async addHumanMember(
    actor: PageActor,
    pageId: string,
    member: { actorId: string; handle: string; displayName?: string; role: "editor" | "viewer" },
  ): Promise<PageMember> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      const draft = deepClone(page);
      const now = this.nowIso();
      const entry: PageMember = {
        actorId: member.actorId,
        kind: "human",
        handle: member.handle,
        displayName: member.displayName,
        role: member.role,
        addedAt: now,
        addedBy: actor.actorId,
        source: "direct",
      };
      draft.members[member.actorId] = entry;
      if (draft.revokedActorIds) {
        draft.revokedActorIds = draft.revokedActorIds.filter((id) => id !== member.actorId);
      }
      this.appendChange(draft, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Added ${member.handle} as ${member.role}`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      return deepClone(entry);
    });
  }

  async removeMember(actor: PageActor, pageId: string, targetActorId: string): Promise<void> {
    await this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      if (targetActorId === page.ownerId) {
        throw new PageAuthorityError("cannot_remove_owner", "Transfer ownership before removing the owner.", 400);
      }
      const draft = deepClone(page);
      const existing = draft.members[targetActorId] ?? this.getEffectiveMembers(page).get(targetActorId);
      delete draft.members[targetActorId];
      draft.revokedActorIds = Array.from(new Set([...(draft.revokedActorIds ?? []), targetActorId]));
      const now = this.nowIso();
      for (const task of Object.values(draft.tasks)) {
        if (
          task.recipientId === targetActorId &&
          (task.status === "waiting_to_deliver" || task.status === "claimed")
        ) {
          task.status = "cancelled";
          task.cancelledBy = actor.actorId;
          task.cancelledAt = now;
          task.updatedAt = now;
          task.fencedAttemptIds.push(task.attemptId);
        }
      }
      this.appendChange(draft, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Removed ${existing?.handle ?? targetActorId} from page`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.opLog("member.removed", "ok", { pageId, actorId: targetActorId });
    });
    this.emitMemberRevoked(pageId, targetActorId);
  }

  async changeMemberRole(
    actor: PageActor,
    pageId: string,
    targetActorId: string,
    newRole: "editor" | "viewer",
  ): Promise<PageMember> {
    let downgraded = false;
    const result = await this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      if (targetActorId === page.ownerId) {
        throw new PageAuthorityError("cannot_demote_owner", "Use transferOwnership to change the owner.", 400);
      }
      const draft = deepClone(page);
      const effectiveMember = this.getEffectiveMembers(page).get(targetActorId);
      if (!effectiveMember || effectiveMember.kind !== "human") {
        throw new PageAuthorityError("member_not_found", "Human member not found on page.", 404);
      }
      if (effectiveMember.role === "editor" && newRole === "viewer") downgraded = true;
      const updatedMember: PageMember = {
        ...effectiveMember,
        role: newRole,
        source: "direct",
      };
      delete updatedMember.inheritedFromTeam;
      draft.members[targetActorId] = updatedMember;
      this.appendChange(draft, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Changed ${updatedMember.handle} role to ${newRole}`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      return deepClone(updatedMember);
    });
    if (downgraded) {
      this.emitPageEvent(pageId, {
        type: "member.role_changed",
        seq: this.pages.get(pageId)?.seq ?? 0,
        docGeneration: this.pages.get(pageId)?.docGeneration ?? 1,
        payload: { actorId: targetActorId, role: newRole },
      });
    }
    return result;
  }

  async transferOwnership(actor: PageActor, pageId: string, newOwnerId: string): Promise<void> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      const draft = deepClone(page);
      const effectiveTarget = this.getEffectiveMembers(page).get(newOwnerId);
      if (!effectiveTarget || effectiveTarget.kind !== "human") {
        throw new PageAuthorityError("invalid_new_owner", "New owner must be an existing human member.", 400);
      }
      const prevOwner = draft.members[actor.actorId] ?? this.getEffectiveMembers(page).get(actor.actorId);
      if (prevOwner) {
        draft.members[actor.actorId] = { ...prevOwner, role: "editor", source: "direct" };
        delete draft.members[actor.actorId]!.inheritedFromTeam;
      }
      const nextOwner: PageMember = { ...effectiveTarget, role: "owner", source: "direct" };
      delete nextOwner.inheritedFromTeam;
      draft.members[newOwnerId] = nextOwner;
      draft.ownerId = newOwnerId;
      this.appendChange(draft, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Transferred ownership to ${nextOwner.handle}`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
    });
  }

  // -------------------------------------------------------------------------
  // Listing & Reading (`page_read`)
  // -------------------------------------------------------------------------

  listPages(
    actor: PageActor,
    options?: { workspaceId?: string; includeArchived?: boolean },
  ): Array<{
    pageId: string;
    title: string;
    visibility: "thread" | "private";
    ownerId: string;
    archived: boolean;
    threadId?: string;
    threadTitle?: string;
    seq: number;
    unreadCount: number;
    openReviewCount: number;
    stalledAskCount: number;
    updatedAt: string;
  }> {
    this.assertNotWorkHelper(actor);
    this.refreshFromDiskIfChanged();
    const out: Array<{
      pageId: string;
      title: string;
      visibility: "thread" | "private";
      ownerId: string;
      archived: boolean;
      threadId?: string;
      threadTitle?: string;
      seq: number;
      unreadCount: number;
      openReviewCount: number;
      stalledAskCount: number;
      updatedAt: string;
    }> = [];
    const nowMs = this.nowFn();
    for (const page of this.pages.values()) {
      if (options?.workspaceId && page.workspaceId !== options.workspaceId) continue;
      if (!options?.includeArchived && page.archived) continue;
      try {
        this.assertAccess(actor, page, "read");
      } catch {
        continue;
      }
      const lastSeen = page.readCursors[actor.actorId]?.lastSeenSeq ?? 0;
      const unreadCount = page.changes.filter((c) => c.seq > lastSeen).length;
      const openReviewCount =
        Object.values(page.proposals).filter((p) => p.status === "pending" || p.status === "stale").length +
        Object.values(page.commentThreads).filter((t) => t.status === "open").length;
      const stalledAskCount = Object.values(page.tasks).filter((t) => {
        const display = this.getAskTaskDisplayState(t, nowMs);
        return (
          display === "waiting_for_update" ||
          display === "host_disconnected" ||
          display === "ended_without_answer" ||
          display === "failed"
        );
      }).length;
      out.push({
        pageId: page.pageId,
        title: page.title,
        visibility: page.visibility,
        ownerId: page.ownerId,
        archived: page.archived,
        ...(page.threadBinding
          ? { threadId: page.threadBinding.threadId, threadTitle: page.threadBinding.threadTitle }
          : {}),
        seq: page.seq,
        unreadCount,
        openReviewCount,
        stalledAskCount,
        updatedAt: page.updatedAt,
      });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  pageRead(actor: PageActor, req: PageReadRequest): PageReadResult {
    this.assertNotWorkHelper(actor);
    this.refreshFromDiskIfChanged(req.pageId);
    let page: PageDocumentState | undefined;
    if (req.pageId) {
      page = this.pages.get(req.pageId);
    } else if (req.threadBinding) {
      const found = this.findExistingThreadPage(req.threadBinding);
      const boundId = found?.pageId ?? deterministicThreadPageId(req.threadBinding);
      this.refreshFromDiskIfChanged(boundId);
      page = this.pages.get(boundId);
      if (!page) {
        const preview = this.resolveThreadPage(actor, req.threadBinding);
        return {
          pageId: preview.pageId,
          materialized: false,
          title: preview.title,
          visibility: "thread",
          ownerId: "",
          archived: false,
          seq: 0,
          docGeneration: 1,
          threadBinding: preview.threadBinding,
          blocks: [],
          members: preview.audiencePreview,
        };
      }
    }
    if (!page) {
      throw new PageAuthorityError("page_not_found", "Page not found.", 404);
    }
    this.assertAccess(actor, page, "read");
    return this.buildReadResult(page, req);
  }

  private boardMentionsForPage(page: PageDocumentState): Map<string, string> {
    const mentions = new Map<string, string>();
    const teamId = page.threadBinding?.teamId;
    // A group can include individual members from several teams. The read
    // response projects these addresses onto the Page's effective roster only.
    for (const roster of this.standingAdmissions.values()) {
      if (roster.workspaceId !== page.workspaceId || (teamId && teamId !== roster.teamId)) continue;
      for (const agent of roster.agents) {
        // Older linked seats used the Board profile as both their ID and handle.
        const profile = agent.boardProfile === undefined && agent.actorId === agent.handle
          ? agent.actorId : agent.boardProfile;
        if (profile && /^[a-z0-9][\w-]*$/i.test(profile)) {
          mentions.set(agent.actorId, `@hq2/${profile}`);
        }
      }
      for (const human of [roster.designatedHumanOwner, ...roster.humanMembers]) {
        if (human.actorId.startsWith("vercel:user:") && /^[a-z0-9][\w-]*$/i.test(human.handle)
            && !/^(all|hq2)$/i.test(human.handle)) {
          mentions.set(human.actorId, `@${human.handle}`);
        }
      }
    }
    return mentions;
  }

  private buildReadResult(page: PageDocumentState, req: PageReadRequest): PageReadResult {
    let blocks: PageBlock[] = [];
    if (req.includeBlocks !== false) {
      if (req.tableId) {
        const tableBlock = page.blocks.find(
          (b): b is TableBlock => b.type === "table" && b.table.tableId === req.tableId,
        );
        if (tableBlock) {
          const cloned = deepClone(tableBlock);
          if (req.rowIds && req.rowIds.length > 0) {
            const allow = new Set(req.rowIds);
            const filteredRows: Record<string, TableRow> = {};
            for (const rid of cloned.table.rowOrder) {
              if (allow.has(rid) && cloned.table.rows[rid]) {
                filteredRows[rid] = cloned.table.rows[rid]!;
              }
            }
            cloned.table.rows = filteredRows;
            cloned.table.rowOrder = cloned.table.rowOrder.filter((rid) => allow.has(rid));
          }
          blocks = [cloned];
        }
      } else if (req.blockIds && req.blockIds.length > 0) {
        const set = new Set(req.blockIds);
        blocks = deepClone(page.blocks.filter((b) => set.has(b.blockId)));
      } else {
        blocks = deepClone(page.blocks);
      }
    }

    const commentBoardChannel = commentDestination(page)?.source;
    const boardMentions = commentBoardChannel ? this.boardMentionsForPage(page) : new Map<string, string>();
    const result: PageReadResult = {
      pageId: page.pageId,
      materialized: true,
      title: page.title,
      visibility: page.visibility,
      ownerId: page.ownerId,
      archived: page.archived,
      seq: page.seq,
      docGeneration: page.docGeneration,
      ...(page.threadBinding ? { threadBinding: deepClone(page.threadBinding) } : {}),
      blocks,
      ...(commentBoardChannel ? { commentBoardChannel } : {}),
      members: Array.from(this.getEffectiveMembers(page).values()).map((m) => ({
        actorId: m.actorId,
        handle: m.handle,
        kind: m.kind,
        role: m.role,
        ...(m.harness ? { harness: m.harness } : {}),
        ...(!m.isolatedSessionRequired && boardMentions.has(m.actorId) ? { boardMention: boardMentions.get(m.actorId) } : {}),
      })),
    };

    if (req.includeProposals !== false) {
      result.proposals = deepClone(Object.values(page.proposals));
    }
    if (req.includeComments !== false) {
      result.commentThreads = deepClone(Object.values(page.commentThreads));
    }
    if (req.includeAsks !== false) {
      result.asks = deepClone(Object.values(page.asks));
      result.tasks = deepClone(Object.values(page.tasks));
    }
    if (typeof req.sinceSeq === "number") {
      result.changesSince = deepClone(page.changes.filter((c) => c.seq > req.sinceSeq!));
    }

    return result;
  }

  // -------------------------------------------------------------------------
  // Real Yjs CRDT Sync & Cell-Level Table Synchronization
  // -------------------------------------------------------------------------

  getYjsState(
    actor: PageActor,
    pageId: string,
  ): { update: Uint8Array; stateVector: Uint8Array; docGeneration: number; seq: number } {
    this.refreshFromDiskIfChanged(pageId);
    const page = this.requirePage(pageId);
    this.assertAccess(actor, page, "read");
    const ydoc = this.ensureYDoc(pageId, page, { persistIfMigrated: true });
    return {
      update: Y.encodeStateAsUpdate(ydoc),
      stateVector: Y.encodeStateVector(ydoc),
      docGeneration: page.docGeneration,
      seq: page.seq,
    };
  }

  async applyHumanYjsUpdate(
    actor: PageActor,
    params: {
      pageId?: string;
      threadBinding?: ThreadBinding;
      update: Uint8Array;
      baseDocGeneration: number;
      opId?: string;
    },
  ): Promise<{
    pageId: string;
    seq: number;
    docGeneration: number;
    changedBlockIds: string[];
    committedUpdate: Uint8Array;
    deduplicated?: boolean;
  }> {
    const foundBeforeLock =
      !params.pageId && params.threadBinding
        ? this.findExistingThreadPage(params.threadBinding)
        : null;
    const lockId =
      params.pageId ??
      foundBeforeLock?.pageId ??
      (params.threadBinding ? deterministicThreadPageId(params.threadBinding) : "");
    if (!lockId) {
      throw new PageAuthorityError("invalid_request", "pageId or threadBinding is required.", 400);
    }

    return this.withPageLock(lockId, () => {
      this.refreshFromDiskIfChanged(lockId);
      const foundAfterLock =
        !params.pageId && params.threadBinding
          ? this.findExistingThreadPage(params.threadBinding)
          : null;
      const effectivePageId = params.pageId ?? foundAfterLock?.pageId ?? lockId;
      const existing = this.pages.get(effectivePageId);
      let isNewBinding = false;
      let draft: PageDocumentState;
      let baseDoc: Y.Doc;
      if (existing) {
        draft = deepClone(existing);
        baseDoc = cloneYDoc(this.ensureYDoc(existing.pageId, existing));
      } else {
        if (!params.threadBinding) {
          throw new PageAuthorityError("page_not_found", "Page not found.", 404);
        }
        const built = this.buildInitialThreadPageDraft(actor, params.threadBinding);
        draft = built.draft;
        baseDoc = built.draftYDoc;
        isNewBinding = true;
      }

      this.assertAccess(actor, draft, "human_edit");
      this.assertNotArchived(draft);

      if (params.opId) {
        const rKey = `${actor.actorId}::${params.opId}`;
        const existingRec = draft.receipts[rKey];
        const pHash = sha256Hex(Buffer.from(params.update));
        if (existingRec) {
          if (existingRec.payloadHash !== pHash) {
            throw new PageAuthorityError(
              "idempotency_payload_mismatch",
              "opId was already used with a different payload.",
              409,
            );
          }
          const saved = existingRec.response as {
            pageId: string;
            seq: number;
            docGeneration: number;
            changedBlockIds: string[];
            committedUpdateBase64?: string;
          };
          return {
            pageId: saved.pageId,
            seq: saved.seq,
            docGeneration: saved.docGeneration,
            changedBlockIds: saved.changedBlockIds,
            committedUpdate: saved.committedUpdateBase64
              ? new Uint8Array(Buffer.from(saved.committedUpdateBase64, "base64"))
              : Y.encodeStateAsUpdate(baseDoc),
            deduplicated: true,
          };
        }
      }

      if (params.baseDocGeneration !== draft.docGeneration) {
        this.opLog("yjs.update", "stale_generation", { pageId: draft.pageId, actorId: actor.actorId });
        throw new PageAuthorityError(
          "stale_generation",
          `Client document generation ${params.baseDocGeneration} is fenced behind current generation ${draft.docGeneration}. Recover local draft explicitly.`,
          409,
          { currentDocGeneration: draft.docGeneration },
        );
      }

      const preUpdateSv = Y.encodeStateVector(baseDoc);
      const baseFrag = baseDoc.getXmlFragment("default");
      const fragBefore = serializeXmlFragmentSignature(baseFrag);
      const prevXmlSigsByBlockId = collectXmlElementSignaturesByBlockId(baseFrag);
      const candidate = cloneYDoc(baseDoc);
      try {
        Y.applyUpdate(candidate, params.update, `human:${actor.actorId}`);
      } catch (err) {
        throw new PageAuthorityError(
          "invalid_yjs_update",
          `Malformed Yjs update: ${err instanceof Error ? err.message : String(err)}`,
          400,
        );
      }

      const now = this.nowIso();
      const isHumanActor = actor.kind === "human";
      const fragAfter = serializeXmlFragmentSignature(candidate.getXmlFragment("default"));
      const fragChanged = fragAfter !== fragBefore;
      const extracted = fragChanged
        ? extractBlocksFromXmlFragment(
            candidate,
            draft.blocks,
            actor.actorId,
            now,
            isHumanActor,
            prevXmlSigsByBlockId,
          )
        : extractBlocksFromYDoc(candidate, draft.blocks, actor.actorId, now, isHumanActor);
      const changedBlockIds = new Set(extracted.changedBlockIds);

      // Cell-level 3-way merge for BOTH `tableCells` map edits AND whole-block `blocks` table updates
      const { incomingTableBlocks, incomingCells } = extractIncomingTablePayloads(params.update);
      const tableConflicts: Array<{ blockId: string; colName: string; rowId: string }> = [];
      const changedCellsMeta: Array<{ blockId: string; tableId: string; rowId: string; colId: string; colName: string }> = [];

      // 1. Merge targeted cell-level `tableCells` updates (from applyYjsTableCellEdit / Slice 2 clients)
      for (const cellPayload of incomingCells) {
        const targetTbl = extracted.blocks.find(
          (b): b is TableBlock => b.type === "table" && b.table.tableId === cellPayload.tableId,
        );
        if (!targetTbl) continue;
        const merged = mergeIncomingTableCell(
          draft,
          targetTbl,
          cellPayload.rowId,
          cellPayload.colId,
          {
            value: cellPayload.value,
            version: cellPayload.version,
            ...(typeof cellPayload.baseVersion === "number" ? { baseVersion: cellPayload.baseVersion } : {}),
            ...(cellPayload.baseUpdatedBy !== undefined ? { baseUpdatedBy: cellPayload.baseUpdatedBy } : {}),
          },
          actor,
          now,
          true,
        );
        if (merged.changed) {
          targetTbl.version += 1;
          targetTbl.updatedAt = now;
          targetTbl.updatedBy = actor.actorId;
          changedBlockIds.add(targetTbl.blockId);
          const colName = targetTbl.table.columns.find((c) => c.colId === cellPayload.colId)?.name ?? cellPayload.colId;
          changedCellsMeta.push({
            blockId: targetTbl.blockId,
            tableId: targetTbl.table.tableId,
            rowId: cellPayload.rowId,
            colId: cellPayload.colId,
            colName,
          });
          if (merged.conflictRecorded) {
            tableConflicts.push({ blockId: targetTbl.blockId, colName, rowId: cellPayload.rowId });
          }
        }
      }

      // 2. Merge whole-block TableBlock JSON updates cell-by-cell against live table
      for (const incBlock of incomingTableBlocks) {
        const targetTbl = extracted.blocks.find(
          (b): b is TableBlock =>
            b.type === "table" &&
            (b.blockId === incBlock.blockId || b.table.tableId === incBlock.table.tableId),
        );
        if (!targetTbl) continue;
        let tableChanged = false;
        for (const [rowId, incRow] of Object.entries(incBlock.table.rows ?? {})) {
          if (!targetTbl.table.rows[rowId]) {
            const clonedRow = deepClone(incRow);
            if (isHumanActor) {
              for (const cell of Object.values(clonedRow.cells ?? {})) {
                if (cell && typeof cell === "object") {
                  cell.value = repairWrappedTableCellValue(cell.value).value;
                  cell.humanTouched = true;
                }
              }
            }
            targetTbl.table.rows[rowId] = clonedRow;
            if (!targetTbl.table.rowOrder.includes(rowId)) targetTbl.table.rowOrder.push(rowId);
            tableChanged = true;
            continue;
          }
          for (const [colId, incCell] of Object.entries(incRow.cells ?? {})) {
            const merged = mergeIncomingTableCell(
              draft,
              targetTbl,
              rowId,
              colId,
              { value: incCell.value, version: incCell.version },
              actor,
              now,
              false,
            );
            if (merged.changed) {
              tableChanged = true;
              const colName = targetTbl.table.columns.find((c) => c.colId === colId)?.name ?? colId;
              changedCellsMeta.push({
                blockId: targetTbl.blockId,
                tableId: targetTbl.table.tableId,
                rowId,
                colId,
                colName,
              });
              if (merged.conflictRecorded) {
                tableConflicts.push({ blockId: targetTbl.blockId, colName, rowId });
              }
            }
          }
        }
        if (tableChanged) {
          targetTbl.version += 1;
          targetTbl.updatedAt = now;
          targetTbl.updatedBy = actor.actorId;
          changedBlockIds.add(targetTbl.blockId);
        }
      }

      this.checkAutoCheckpoints(draft, actor, now);
      const prevBlockIds = new Set(draft.blocks.map((b) => b.blockId));
      const nextBlockIds = new Set(extracted.blocks.map((b) => b.blockId));
      for (const oldId of prevBlockIds) {
        if (!nextBlockIds.has(oldId)) {
          this.markCommentsForDeletedBlock(draft, oldId);
        }
      }

      if (extracted.title.trim()) {
        draft.title = extracted.title;
      }
      draft.blocks = extracted.blocks;
      draft.lastHumanEditAt = now;
      draft.updatedAt = now;

      const changedArr = Array.from(changedBlockIds);
      this.recheckPendingProposalsAgainstBlocks(draft, changedArr, now);
      for (const conf of tableConflicts) {
        this.appendChange(draft, {
          kind: "table_conflict",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          blockId: conf.blockId,
          summary: `Conflicting offline edits on ${conf.colName} (${conf.rowId})`,
        });
      }
      if (tableConflicts.length === 0) {
        const singleCell =
          changedCellsMeta.length === 1 && changedArr.length === 1 ? changedCellsMeta[0] : undefined;
        this.appendChange(draft, {
          kind: "human_edit",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          summary: singleCell
            ? `${actor.handle} updated table cell ${singleCell.colName}`
            : `${actor.handle} edited the page`,
          ...(singleCell
            ? {
                blockId: singleCell.blockId,
                tableId: singleCell.tableId,
                rowId: singleCell.rowId,
                colId: singleCell.colId,
              }
            : changedArr[0]
              ? { blockId: changedArr[0] }
              : {}),
        });
      }

      // Write converged state back into candidate Y.Doc (syncing both blocks & cell-level tableCells!)
      // Keep the incoming human Y.XmlFragment("default") intact when it already came from Tiptap;
      // if a programmatic Slice 1 update edited `text:<id>` directly, surgically sync it into `default`.
      writeStateToYDoc(candidate, draft, "authority", { syncProseFragment: !fragChanged });
      // Capture authoritative committed delta (causally AFTER both incoming client update and prior edits!)
      const committedUpdate = Y.encodeStateAsUpdate(candidate, preUpdateSv);

      const resp = {
        pageId: draft.pageId,
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        changedBlockIds: changedArr,
        committedUpdate,
      };
      if (params.opId) {
        draft.receipts[`${actor.actorId}::${params.opId}`] = {
          opId: params.opId,
          actorId: actor.actorId,
          pageId: draft.pageId,
          payloadHash: sha256Hex(Buffer.from(params.update)),
          response: {
            pageId: draft.pageId,
            seq: draft.seq,
            docGeneration: draft.docGeneration,
            changedBlockIds: changedArr,
            committedUpdateBase64: Buffer.from(committedUpdate).toString("base64"),
          },
          createdAt: now,
        };
      }

      this.commitPageTransaction(draft, candidate, {
        ...(isNewBinding ? { newThreadBinding: params.threadBinding } : {}),
      });
      this.emitPageEvent(draft.pageId, {
        type: "yjs.updated",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { changedBlockIds: changedArr, actorId: actor.actorId },
      });
      return resp;
    });
  }

  /**
   * High-level human block/content mutation helper (also updates Y.Doc atomically).
   * Supports lazy thread page materialization when `threadBinding` is provided.
   */
  async humanMutateBlocks(
    actor: PageActor,
    params: {
      pageId?: string;
      threadBinding?: ThreadBinding;
      opId?: string;
      title?: string;
      addBlocks?: Array<{
        afterBlockId?: string | null;
        block: PageBlockInput;
      }>;
      updateBlocks?: Array<{
        blockId: string;
        text?: string;
        items?: string[];
        code?: string;
        source?: string;
        textEquivalent?: string;
        altText?: string;
      }>;
      moveBlock?: { blockId: string; afterBlockId: string | null };
      deleteBlockIds?: string[];
    },
  ): Promise<{ pageId: string; seq: number; docGeneration: number; blocks: PageBlock[]; deduplicated?: boolean }> {
    const foundBeforeLock =
      !params.pageId && params.threadBinding
        ? this.findExistingThreadPage(params.threadBinding)
        : null;
    const lockId =
      params.pageId ??
      foundBeforeLock?.pageId ??
      (params.threadBinding ? deterministicThreadPageId(params.threadBinding) : "");
    if (!lockId) {
      throw new PageAuthorityError("invalid_request", "pageId or threadBinding is required.", 400);
    }

    return this.withPageLock(lockId, () => {
      this.refreshFromDiskIfChanged(lockId);
      const foundAfterLock =
        !params.pageId && params.threadBinding
          ? this.findExistingThreadPage(params.threadBinding)
          : null;
      const effectivePageId = params.pageId ?? foundAfterLock?.pageId ?? lockId;
      const existing = this.pages.get(effectivePageId);
      let isNewBinding = false;
      let draft: PageDocumentState;
      let draftDoc: Y.Doc;
      if (existing) {
        draft = deepClone(existing);
        draftDoc = cloneYDoc(this.ensureYDoc(existing.pageId, existing));
      } else {
        if (!params.threadBinding) {
          throw new PageAuthorityError("page_not_found", "Page not found.", 404);
        }
        const built = this.buildInitialThreadPageDraft(actor, params.threadBinding);
        draft = built.draft;
        draftDoc = built.draftYDoc;
        isNewBinding = true;
      }

      this.assertAccess(actor, draft, "human_edit");
      this.assertNotArchived(draft);

      const pHash = sha256Hex(stableJsonStringify(params));
      if (params.opId) {
        const existingRec = draft.receipts[`${actor.actorId}::${params.opId}`];
        if (existingRec) {
          if (existingRec.payloadHash !== pHash) {
            throw new PageAuthorityError(
              "idempotency_payload_mismatch",
              "opId was already used with a different payload.",
              409,
            );
          }
          return {
            ...(existingRec.response as {
              pageId: string;
              seq: number;
              docGeneration: number;
              blocks: PageBlock[];
            }),
            deduplicated: true,
          };
        }
      }

      const now = this.nowIso();
      this.checkAutoCheckpoints(draft, actor, now);
      const changedBlockIds: string[] = [];

      if (typeof params.title === "string" && params.title.trim()) {
        draft.title = params.title.trim();
      }

      const isHumanActor = actor.kind === "human";
      const liveBlockIds = new Set(draft.blocks.map((b) => b.blockId.trim()));
      const liveTableIds = new Set(
        draft.blocks
          .filter((b): b is TableBlock => b.type === "table")
          .map((b) => b.table.tableId.trim()),
      );
      const pendingAssets = new Map<string, Buffer>();
      for (const add of params.addBlocks ?? []) {
        const explicitBlockId = typeof add.block.blockId === "string" ? add.block.blockId.trim() : "";
        if (explicitBlockId && liveBlockIds.has(explicitBlockId)) {
          throw new PageAuthorityError(
            "conflict",
            `Block "${explicitBlockId}" already exists on this page.`,
            409,
          );
        }
        if (add.block.type === "table") {
          const explicitTableId =
            typeof (add.block as { table?: { tableId?: unknown } }).table?.tableId === "string"
              ? String((add.block as { table?: { tableId?: string } }).table?.tableId).trim()
              : "";
          if (explicitTableId && liveTableIds.has(explicitTableId)) {
            throw new PageAuthorityError(
              "conflict",
              `Table "${explicitTableId}" already exists on this page.`,
              409,
            );
          }
        }
        const prepared = this.prepareBlockInputsForPage(draft, actor, [add.block], now, pendingAssets);
        if (!prepared.ok) {
          throw new PageAuthorityError("asset_not_found", prepared.reason, 404);
        }
        const blk = normalizeNewBlock(prepared.blocks[0]!, actor.actorId, now, { humanTouched: isHumanActor });
        liveBlockIds.add(blk.blockId);
        if (blk.type === "table") {
          liveTableIds.add(blk.table.tableId);
        }
        if (add.afterBlockId === null) {
          draft.blocks.unshift(blk);
        } else if (add.afterBlockId) {
          const idx = draft.blocks.findIndex((b) => b.blockId === add.afterBlockId);
          if (idx >= 0) draft.blocks.splice(idx + 1, 0, blk);
          else draft.blocks.push(blk);
        } else {
          draft.blocks.push(blk);
        }
        changedBlockIds.push(blk.blockId);
      }

      for (const upd of params.updateBlocks ?? []) {
        const blk = draft.blocks.find((b) => b.blockId === upd.blockId);
        if (!blk) {
          throw new PageAuthorityError("block_not_found", `Block "${upd.blockId}" not found.`, 404);
        }
        if (
          (blk.type === "paragraph" || blk.type === "heading" || blk.type === "callout") &&
          typeof upd.text === "string"
        ) {
          blk.text = upd.text;
        } else if (blk.type === "list" && Array.isArray(upd.items)) {
          blk.items = [...upd.items];
        } else if (blk.type === "code" && typeof upd.code === "string") {
          blk.code = upd.code;
        } else if (blk.type === "diagram") {
          if (typeof upd.source === "string") blk.source = upd.source;
          if (typeof upd.textEquivalent === "string") blk.textEquivalent = upd.textEquivalent;
        } else if (blk.type === "image" && typeof upd.altText === "string") {
          blk.altText = upd.altText;
        }
        blk.version += 1;
        blk.updatedAt = now;
        blk.updatedBy = actor.actorId;
        if (isHumanActor) blk.humanTouched = true;
        changedBlockIds.push(blk.blockId);
      }

      if (params.moveBlock) {
        const idx = draft.blocks.findIndex((b) => b.blockId === params.moveBlock!.blockId);
        if (idx >= 0) {
          const [moved] = draft.blocks.splice(idx, 1);
          if (params.moveBlock.afterBlockId === null) {
            draft.blocks.unshift(moved!);
          } else {
            const targetIdx = draft.blocks.findIndex((b) => b.blockId === params.moveBlock!.afterBlockId);
            if (targetIdx >= 0) draft.blocks.splice(targetIdx + 1, 0, moved!);
            else draft.blocks.push(moved!);
          }
        }
      }

      for (const delId of params.deleteBlockIds ?? []) {
        const idx = draft.blocks.findIndex((b) => b.blockId === delId);
        if (idx >= 0) {
          draft.blocks.splice(idx, 1);
          this.markCommentsForDeletedBlock(draft, delId);
          changedBlockIds.push(delId);
        }
      }

      draft.lastHumanEditAt = now;
      draft.updatedAt = now;
      this.recheckPendingProposalsAgainstBlocks(draft, changedBlockIds, now);
      this.appendChange(draft, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `${actor.handle} updated page content`,
        ...(changedBlockIds[0] ? { blockId: changedBlockIds[0] } : {}),
      });

      const beforeSv = Y.encodeStateVector(draftDoc);
      writeStateToYDoc(draftDoc, draft);
      const yjsDelta = Y.encodeStateAsUpdate(draftDoc, beforeSv);
      const resp = {
        pageId: draft.pageId,
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        blocks: deepClone(draft.blocks),
      };
      if (params.opId) {
        draft.receipts[`${actor.actorId}::${params.opId}`] = {
          opId: params.opId,
          actorId: actor.actorId,
          pageId: draft.pageId,
          payloadHash: pHash,
          response: resp,
          createdAt: now,
        };
      }
      for (const [hash, bytes] of pendingAssets.entries()) {
        const assetPath = join(this.assetsDir, hash);
        if (!existsSync(assetPath)) {
          atomicWriteFile(assetPath, bytes);
        }
      }
      this.commitPageTransaction(draft, draftDoc, {
        ...(isNewBinding ? { newThreadBinding: params.threadBinding } : {}),
      });
      this.emitPageEvent(draft.pageId, {
        type: "content.updated",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        ...(yjsDelta.length > 0 ? { yjsUpdateBase64: Buffer.from(yjsDelta).toString("base64") } : {}),
      });
      return resp;
    });
  }

  // -------------------------------------------------------------------------
  // First-Class Table Operations
  // -------------------------------------------------------------------------

  async humanEditTableCell(
    actor: PageActor,
    pageId: string,
    params: {
      tableId: string;
      rowId: string;
      colId: string;
      value: unknown;
      expectedVersion?: number;
      resolveConflicts?: boolean;
    },
  ): Promise<{ cell: TableCell; conflictRecorded: boolean; seq: number }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);

      const draft = deepClone(page);
      const tableBlock = this.requireTableBlock(draft, params.tableId);
      const col = tableBlock.table.columns.find((c) => c.colId === params.colId);
      if (!col) throw new PageAuthorityError("column_not_found", "Table column not found.", 404);
      const row = tableBlock.table.rows[params.rowId];
      if (!row) throw new PageAuthorityError("row_not_found", "Table row not found.", 404);
      const cleanValue = repairWrappedTableCellValue(params.value).value;
      if (!validateCellValueForType(cleanValue, col.type, col.options)) {
        throw new PageAuthorityError(
          "invalid_cell_value",
          `Value does not match column type "${col.type}".`,
          400,
        );
      }

      const now = this.nowIso();
      const existing: TableCell = row.cells[params.colId] ?? {
        value: "",
        version: 0,
        updatedAt: now,
        updatedBy: actor.actorId,
      };

      let conflictRecorded = false;
      if (
        !params.resolveConflicts &&
        typeof params.expectedVersion === "number" &&
        existing.version !== params.expectedVersion &&
        !deepEqual(existing.value, cleanValue)
      ) {
        if (col.type === "text") {
          const merged = `${String(existing.value ?? "")}\n${String(cleanValue ?? "")}`.trim();
          existing.value = merged;
          existing.version += 1;
          existing.updatedAt = now;
          existing.updatedBy = actor.actorId;
        } else if (SINGLE_VALUE_COLUMN_TYPES.has(col.type)) {
          conflictRecorded = true;
          const prevAuthorHandle = draft.members[existing.updatedBy]?.handle ?? existing.updatedBy;
          const conflicts = existing.conflicts ? [...existing.conflicts] : [];
          if (!conflicts.some((c) => deepEqual(c.value, existing.value) && c.authorId === existing.updatedBy)) {
            conflicts.push({
              value: existing.value,
              authorId: existing.updatedBy,
              authorHandle: prevAuthorHandle,
              recordedAt: existing.updatedAt,
            });
          }
          conflicts.push({
            value: cleanValue,
            authorId: actor.actorId,
            authorHandle: actor.handle,
            recordedAt: now,
          });
          existing.conflicts = conflicts;
          existing.version += 1;
          existing.updatedAt = now;
          this.appendChange(draft, {
            kind: "table_conflict",
            actorId: actor.actorId,
            actorHandle: actor.handle,
            blockId: tableBlock.blockId,
            tableId: params.tableId,
            rowId: params.rowId,
            colId: params.colId,
            summary: `Conflicting offline edits on ${col.name} (${params.rowId})`,
          });
        }
      } else {
        existing.value = cleanValue;
        existing.version += 1;
        existing.updatedAt = now;
        existing.updatedBy = actor.actorId;
        if (params.resolveConflicts) {
          delete existing.conflicts;
        }
      }
      if (actor.kind === "human") {
        existing.humanTouched = true;
      }

      row.cells[params.colId] = existing;
      row.updatedAt = now;
      row.updatedBy = actor.actorId;
      tableBlock.version += 1;
      tableBlock.updatedAt = now;
      tableBlock.updatedBy = actor.actorId;
      draft.lastHumanEditAt = now;
      draft.updatedAt = now;

      if (!conflictRecorded) {
        this.appendChange(draft, {
          kind: "human_edit",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          blockId: tableBlock.blockId,
          tableId: params.tableId,
          rowId: params.rowId,
          colId: params.colId,
          summary: `${actor.handle} updated table cell ${col.name}`,
        });
      }

      const draftDoc = cloneYDoc(this.ensureYDoc(pageId, page));
      const beforeSv = Y.encodeStateVector(draftDoc);
      writeStateToYDoc(draftDoc, draft, "authority", { syncProseFragment: false });
      const yjsDelta = Y.encodeStateAsUpdate(draftDoc, beforeSv);
      this.commitPageTransaction(draft, draftDoc);
      this.emitPageEvent(pageId, {
        type: "table.patched",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { tableId: params.tableId, rowId: params.rowId, colId: params.colId, actorId: actor.actorId },
        ...(yjsDelta.length > 0 ? { yjsUpdateBase64: Buffer.from(yjsDelta).toString("base64") } : {}),
      });
      return { cell: deepClone(existing), conflictRecorded, seq: draft.seq };
    });
  }

  async humanReorderTableRows(
    actor: PageActor,
    pageId: string,
    tableId: string,
    rowOrder: string[],
  ): Promise<{ rowOrder: string[]; seq: number }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);
      const draft = deepClone(page);
      const tableBlock = this.requireTableBlock(draft, tableId);
      const existingKeys = new Set(Object.keys(tableBlock.table.rows));
      const nextOrder = rowOrder.filter((id) => existingKeys.has(id));
      for (const id of tableBlock.table.rowOrder) {
        if (!nextOrder.includes(id) && existingKeys.has(id)) nextOrder.push(id);
      }
      tableBlock.table.rowOrder = nextOrder;
      const now = this.nowIso();
      tableBlock.version += 1;
      tableBlock.updatedAt = now;
      tableBlock.updatedBy = actor.actorId;
      draft.updatedAt = now;
      draft.lastHumanEditAt = now;
      this.appendChange(draft, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: tableBlock.blockId,
        summary: `${actor.handle} reordered table rows`,
      });
      const draftDoc = cloneYDoc(this.ensureYDoc(pageId, page));
      const beforeSv = Y.encodeStateVector(draftDoc);
      writeStateToYDoc(draftDoc, draft, "authority", { syncProseFragment: false });
      const yjsDelta = Y.encodeStateAsUpdate(draftDoc, beforeSv);
      this.commitPageTransaction(draft, draftDoc);
      this.emitPageEvent(pageId, {
        type: "table.patched",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { tableId, actorId: actor.actorId, rowOrder: [...nextOrder] },
        ...(yjsDelta.length > 0 ? { yjsUpdateBase64: Buffer.from(yjsDelta).toString("base64") } : {}),
      });
      return { rowOrder: [...nextOrder], seq: draft.seq };
    });
  }

  async humanDeleteTableRow(
    actor: PageActor,
    pageId: string,
    tableId: string,
    rowId: string,
  ): Promise<{ seq: number }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);
      const draft = deepClone(page);
      const tableBlock = this.requireTableBlock(draft, tableId);
      if (!tableBlock.table.rows[rowId]) {
        throw new PageAuthorityError("row_not_found", "Table row not found.", 404);
      }
      delete tableBlock.table.rows[rowId];
      tableBlock.table.rowOrder = tableBlock.table.rowOrder.filter((id) => id !== rowId);
      const now = this.nowIso();
      tableBlock.version += 1;
      tableBlock.updatedAt = now;
      tableBlock.updatedBy = actor.actorId;
      draft.updatedAt = now;
      draft.lastHumanEditAt = now;
      this.appendChange(draft, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: tableBlock.blockId,
        summary: `${actor.handle} deleted a table row`,
      });
      const draftDoc = cloneYDoc(this.ensureYDoc(pageId, page));
      const beforeSv = Y.encodeStateVector(draftDoc);
      writeStateToYDoc(draftDoc, draft, "authority", { syncProseFragment: false });
      const yjsDelta = Y.encodeStateAsUpdate(draftDoc, beforeSv);
      this.commitPageTransaction(draft, draftDoc);
      this.emitPageEvent(pageId, {
        type: "table.patched",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { tableId, rowId, deleted: true, actorId: actor.actorId },
        ...(yjsDelta.length > 0 ? { yjsUpdateBase64: Buffer.from(yjsDelta).toString("base64") } : {}),
      });
      return { seq: draft.seq };
    });
  }

  /**
   * Atomically applies a rectangular spreadsheet paste or version-safe single-step Undo patch on a table.
   * Supports inserting rows, updating cell values (optionally guarded by `expectedVersion`),
   * unconditional row deletion (`deleteRowIds`), and version-guarded row deletion
   * (`deleteRowsIfUnmodified`, preserving any row whose cells received newer edits).
   */
  async humanBatchTablePatch(
    actor: PageActor,
    pageId: string,
    tableId: string,
    patch: {
      upsertRows?: Array<{ rowId?: string; cells: Record<string, unknown>; afterRowId?: string | null }>;
      updateCells?: Array<{
        rowId: string;
        colId: string;
        value: unknown;
        expectedVersion?: number;
      }>;
      deleteRowIds?: string[];
      deleteRowsIfUnmodified?: Array<{
        rowId: string;
        expectedCellVersions: Record<string, number>;
      }>;
      summary?: string;
    },
  ): Promise<{
    seq: number;
    insertedRowIds: string[];
    updatedCells: number;
    revertedCount: number;
    skippedCells: Array<{
      rowId: string;
      colId: string;
      reason: string;
      currentVersion: number;
      currentValue: unknown;
    }>;
    appliedCellVersions: Array<{ rowId: string; colId: string; version: number }>;
    table: TableData;
  }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);
      const draft = deepClone(page);
      const tableBlock = this.requireTableBlock(draft, tableId);
      const now = this.nowIso();
      const colById = new Map(tableBlock.table.columns.map((c) => [c.colId, c]));
      const insertedRowIds: string[] = [];
      const appliedCellVersions: Array<{ rowId: string; colId: string; version: number }> = [];
      const skippedCells: Array<{
        rowId: string;
        colId: string;
        reason: string;
        currentVersion: number;
        currentValue: unknown;
      }> = [];
      let updatedCells = 0;
      let revertedCount = 0;
      let anyMutated = false;

      if (patch.deleteRowIds && patch.deleteRowIds.length > 0) {
        const toDel = new Set(patch.deleteRowIds);
        for (const rid of toDel) {
          if (tableBlock.table.rows[rid]) {
            delete tableBlock.table.rows[rid];
            revertedCount += 1;
            anyMutated = true;
          }
        }
        tableBlock.table.rowOrder = tableBlock.table.rowOrder.filter((id) => !toDel.has(id));
      }

      if (patch.deleteRowsIfUnmodified && patch.deleteRowsIfUnmodified.length > 0) {
        const toDel = new Set<string>();
        for (const guard of patch.deleteRowsIfUnmodified) {
          const row = tableBlock.table.rows[guard.rowId];
          if (!row) continue;
          let rowHasNewerEdit = false;
          for (const [colId, cell] of Object.entries(row.cells)) {
            const expectedVer = guard.expectedCellVersions[colId];
            if (expectedVer === undefined || cell.version !== expectedVer) {
              rowHasNewerEdit = true;
              skippedCells.push({
                rowId: guard.rowId,
                colId,
                reason: "newer_edit",
                currentVersion: cell.version,
                currentValue: cell.value,
              });
            }
          }
          if (!rowHasNewerEdit) {
            toDel.add(guard.rowId);
            delete tableBlock.table.rows[guard.rowId];
            revertedCount += 1;
            anyMutated = true;
          }
        }
        if (toDel.size > 0) {
          tableBlock.table.rowOrder = tableBlock.table.rowOrder.filter((id) => !toDel.has(id));
        }
      }

      if (patch.upsertRows && patch.upsertRows.length > 0) {
        for (const spec of patch.upsertRows) {
          const rowId = spec.rowId?.trim() || `row_${randomUUID().slice(0, 10)}`;
          const cells: Record<string, TableCell> = {};
          for (const col of tableBlock.table.columns) {
            const rawVal = spec.cells[col.colId];
            if (rawVal !== undefined) {
              const cleanVal = repairWrappedTableCellValue(rawVal).value;
              if (!validateCellValueForType(cleanVal, col.type, col.options)) {
                throw new PageAuthorityError(
                  "invalid_cell_value",
                  `Value is incompatible with column "${col.name}" (${col.type}).`,
                  400,
                );
              }
              cells[col.colId] = {
                value: cleanVal,
                version: 1,
                updatedAt: now,
                updatedBy: actor.actorId,
                ...(actor.kind === "human" ? { humanTouched: true } : {}),
              };
              appliedCellVersions.push({ rowId, colId: col.colId, version: 1 });
            }
          }
          const isNew = !tableBlock.table.rows[rowId];
          tableBlock.table.rows[rowId] = {
            rowId,
            cells,
            createdAt: now,
            createdBy: actor.actorId,
            updatedAt: now,
            updatedBy: actor.actorId,
          };
          anyMutated = true;
          if (isNew) {
            insertedRowIds.push(rowId);
            if (spec.afterRowId !== undefined) {
              if (spec.afterRowId === null) {
                tableBlock.table.rowOrder.unshift(rowId);
              } else {
                const idx = tableBlock.table.rowOrder.indexOf(spec.afterRowId);
                if (idx >= 0) tableBlock.table.rowOrder.splice(idx + 1, 0, rowId);
                else tableBlock.table.rowOrder.push(rowId);
              }
            } else {
              tableBlock.table.rowOrder.push(rowId);
            }
          }
        }
      }

      if (patch.updateCells && patch.updateCells.length > 0) {
        for (const edit of patch.updateCells) {
          const row = tableBlock.table.rows[edit.rowId];
          const col = colById.get(edit.colId);
          if (!row || !col) continue;
          const prev = row.cells[edit.colId];
          const curVersion = prev?.version ?? 0;
          if (edit.expectedVersion !== undefined && curVersion !== edit.expectedVersion) {
            skippedCells.push({
              rowId: edit.rowId,
              colId: edit.colId,
              reason: "newer_edit",
              currentVersion: curVersion,
              currentValue: prev?.value,
            });
            continue;
          }
          const cleanVal = repairWrappedTableCellValue(edit.value).value;
          if (!validateCellValueForType(cleanVal, col.type, col.options)) {
            throw new PageAuthorityError(
              "invalid_cell_value",
              `Value is incompatible with column "${col.name}" (${col.type}).`,
              400,
            );
          }
          const nextVersion = curVersion + 1;
          row.cells[edit.colId] = {
            value: cleanVal,
            version: nextVersion,
            updatedAt: now,
            updatedBy: actor.actorId,
            ...(actor.kind === "human"
              ? { humanTouched: true }
              : prev?.humanTouched !== undefined
                ? { humanTouched: prev.humanTouched }
                : {}),
          };
          row.updatedAt = now;
          row.updatedBy = actor.actorId;
          appliedCellVersions.push({ rowId: edit.rowId, colId: edit.colId, version: nextVersion });
          updatedCells += 1;
          if (edit.expectedVersion !== undefined) revertedCount += 1;
          anyMutated = true;
        }
      }

      if (!anyMutated) {
        return {
          seq: page.seq,
          insertedRowIds,
          updatedCells,
          revertedCount,
          skippedCells,
          appliedCellVersions,
          table: deepClone(tableBlock.table),
        };
      }

      tableBlock.version += 1;
      tableBlock.updatedAt = now;
      tableBlock.updatedBy = actor.actorId;
      draft.updatedAt = now;
      draft.lastHumanEditAt = now;
      const singlePatchedCell =
        appliedCellVersions.length === 1 &&
        insertedRowIds.length === 0 &&
        !(patch.deleteRowIds?.length) &&
        !(patch.deleteRowsIfUnmodified?.length)
          ? appliedCellVersions[0]
          : undefined;
      this.appendChange(draft, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: tableBlock.blockId,
        tableId,
        ...(singlePatchedCell ? { rowId: singlePatchedCell.rowId, colId: singlePatchedCell.colId } : {}),
        summary: patch.summary ?? `${actor.handle} updated table ${tableBlock.table.title ?? tableId}`,
      });
      const draftDoc = cloneYDoc(this.ensureYDoc(pageId, page));
      const beforeSv = Y.encodeStateVector(draftDoc);
      writeStateToYDoc(draftDoc, draft, "authority", { syncProseFragment: false });
      const yjsDelta = Y.encodeStateAsUpdate(draftDoc, beforeSv);
      this.commitPageTransaction(draft, draftDoc);
      this.emitPageEvent(pageId, {
        type: "table.patched",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { tableId, actorId: actor.actorId },
        ...(yjsDelta.length > 0 ? { yjsUpdateBase64: Buffer.from(yjsDelta).toString("base64") } : {}),
      });
      return {
        seq: draft.seq,
        insertedRowIds,
        updatedCells,
        revertedCount,
        skippedCells,
        appliedCellVersions,
        table: deepClone(tableBlock.table),
      };
    });
  }

  async humanChangeTableColumnType(
    actor: PageActor,
    pageId: string,
    tableId: string,
    colId: string,
    newType: TableColumnType,
    options?: { options?: string[]; dryRun?: boolean },
  ): Promise<{
    incompatibleRows: Array<{ rowId: string; value: unknown }>;
    applied: boolean;
    seq: number;
  }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);
      const draft = deepClone(page);
      const tableBlock = this.requireTableBlock(draft, tableId);
      const col = tableBlock.table.columns.find((c) => c.colId === colId);
      if (!col) throw new PageAuthorityError("column_not_found", "Column not found.", 404);

      const incompatibleRows: Array<{ rowId: string; value: unknown }> = [];
      for (const rowId of tableBlock.table.rowOrder) {
        const row = tableBlock.table.rows[rowId];
        const cell = row?.cells[colId];
        if (cell && !validateCellValueForType(cell.value, newType, options?.options)) {
          incompatibleRows.push({ rowId, value: cell.value });
        }
      }

      if (options?.dryRun) {
        return { incompatibleRows, applied: false, seq: draft.seq };
      }

      col.type = newType;
      if (options?.options !== undefined) col.options = options.options;
      const now = this.nowIso();
      tableBlock.version += 1;
      tableBlock.updatedAt = now;
      tableBlock.updatedBy = actor.actorId;
      draft.updatedAt = now;
      this.appendChange(draft, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: tableBlock.blockId,
        summary: `${actor.handle} changed column "${col.name}" to ${newType}`,
      });
      const draftDoc = cloneYDoc(this.ensureYDoc(pageId, page));
      writeStateToYDoc(draftDoc, draft);
      this.commitPageTransaction(draft, draftDoc);
      return { incompatibleRows, applied: true, seq: draft.seq };
    });
  }

  // -------------------------------------------------------------------------
  // Per-Item Atomic Batch `page_apply` (A57@10 + A57@11 + A66@1)
  // -------------------------------------------------------------------------

  async pageApply(
    actor: PageActor,
    req: PageApplyRequest,
    internalOpts?: PageApplyInternalOptions,
  ): Promise<PageApplyReceipt> {
    this.assertNotWorkHelper(actor);
    if (!req.opId || typeof req.opId !== "string" || !req.opId.trim()) {
      throw new PageAuthorityError("invalid_op_id", "page_apply requires a non-empty opId.", 400);
    }
    if (!Array.isArray(req.ops) || req.ops.length === 0) {
      throw new PageAuthorityError("invalid_ops", "page_apply requires at least one operation.", 400);
    }
    if (req.ops.length > MAX_APPLY_OPS) {
      throw new PageAuthorityError(
        "batch_too_large",
        `page_apply supports at most ${MAX_APPLY_OPS} operations per batch.`,
        400,
      );
    }

    const foundBeforeLock =
      !req.pageId && req.threadBinding ? this.findExistingThreadPage(req.threadBinding) : null;
    const lockId =
      req.pageId ??
      foundBeforeLock?.pageId ??
      (req.threadBinding ? deterministicThreadPageId(req.threadBinding) : "");
    if (!lockId) {
      throw new PageAuthorityError("invalid_request", "pageId or threadBinding is required.", 400);
    }

    // Validate batch keys & shape before acquiring mutations
    const seenKeys = new Set<string>();
    for (const op of req.ops) {
      if (!op || typeof op !== "object" || typeof op.key !== "string" || !op.key.trim()) {
        throw new PageAuthorityError("invalid_op_key", "Every op requires a non-empty batch-local key.", 400);
      }
      if (seenKeys.has(op.key)) {
        throw new PageAuthorityError("duplicate_op_key", `Duplicate op key "${op.key}" in batch.`, 400);
      }
      if (op.dependsOn) {
        for (const dep of op.dependsOn) {
          const [depKey] = dep.split(":");
          if (!depKey || !seenKeys.has(depKey)) {
            throw new PageAuthorityError(
              "invalid_dependency",
              `Op "${op.key}" depends on unknown or later key "${dep}".`,
              400,
            );
          }
        }
      }
      if (
        op.op === "comment" &&
        (typeof op.text !== "string" || (op.quotedText !== undefined && typeof op.quotedText !== "string"))
      ) {
        throw new PageAuthorityError("invalid_comment", "Comment text and quoted text must be strings.", 400);
      }
      if (op.op === "propose_block") {
        if (op.block) validateBlockShape(op.block, { allowInlineBytes: true });
        if (op.draftBlocks) {
          for (const db of op.draftBlocks) validateBlockShape(db, { allowInlineBytes: true });
        }
      }
      if (op.op === "delete_block") {
        if (typeof op.blockId !== "string" || !op.blockId.trim()) {
          throw new PageAuthorityError("invalid_block", "delete_block requires a non-empty blockId.", 400);
        }
      }
      if (op.op === "update_draft") {
        if (op.blocks) {
          for (const db of op.blocks) validateBlockShape(db, { allowInlineBytes: true });
        }
        if (op.appendBlock) validateBlockShape(op.appendBlock, { allowInlineBytes: true });
      }
      seenKeys.add(op.key);
    }

    return this.withPageLock(lockId, () => {
      this.refreshFromDiskIfChanged(lockId);
      const foundAfterLock =
        !req.pageId && req.threadBinding ? this.findExistingThreadPage(req.threadBinding) : null;
      const effectivePageId = req.pageId ?? foundAfterLock?.pageId ?? lockId;
      const existing = this.pages.get(effectivePageId);
      let isNewBinding = false;
      let draft: PageDocumentState;
      let draftDoc: Y.Doc;
      if (existing) {
        draft = deepClone(existing);
        draftDoc = cloneYDoc(this.ensureYDoc(existing.pageId, existing));
      } else {
        if (!req.threadBinding) {
          throw new PageAuthorityError("page_not_found", "Page not found.", 404);
        }
        // Build strictly in-memory draft! Do NOT materialize or write to disk before full validation!
        const built = this.buildInitialThreadPageDraft(actor, req.threadBinding, {
          requesterId: req.requesterId,
          unverifiedThreadBinding: internalOpts?.unverifiedThreadBinding,
        });
        draft = built.draft;
        draftDoc = built.draftYDoc;
        isNewBinding = true;
      }

      // Live access check (applies even on idempotent replay!)
      const writer = this.assertAccess(actor, draft, "agent_write");
      this.assertNotArchived(draft);

      // Exact opId idempotency check
      const payloadHash = sha256Hex(
        stableJsonStringify({
          pageId: draft.pageId,
          ops: req.ops,
        }),
      );
      const receiptKey = `${actor.actorId}::${req.opId}`;
      const existingReceipt = draft.receipts[receiptKey];
      if (existingReceipt) {
        if (existingReceipt.payloadHash !== payloadHash) {
          this.opLog("page_apply.conflict", "idempotency_payload_mismatch", {
            pageId: draft.pageId,
            actorId: actor.actorId,
            opId: req.opId,
          });
          throw new PageAuthorityError(
            "idempotency_payload_mismatch",
            `opId "${req.opId}" was already used with a different payload.`,
            409,
          );
        }
        const saved = deepClone(existingReceipt.response as PageApplyReceipt);
        saved.deduplicated = true;
        saved.firstDraftNoticePending = draft.firstDraftNotice?.status === "pending";
        this.opLog("page_apply.replay", "deduplicated", {
          pageId: draft.pageId,
          actorId: actor.actorId,
          opId: req.opId,
        });
        return saved;
      }

      // Pre-validate ALL per-op permissions BEFORE mutating or materializing anything!
      for (const op of req.ops) {
        if (op.op === "ask_peer") {
          if (!Array.isArray(op.recipientIds) || op.recipientIds.length === 0) {
            throw new PageAuthorityError("invalid_ask", `ask_peer "${op.key}" requires at least one recipient.`, 400);
          }
          for (const rid of op.recipientIds) {
            const targetMember = this.resolveMemberById(draft, rid);
            if (!targetMember || targetMember.role !== "admitted_agent") {
              throw new PageAuthorityError(
                "recipient_not_admitted",
                `Recipient "${rid}" is not an admitted agent on this page.`,
                403,
              );
            }
          }
        }
      }

      const now = this.nowIso();
      const results: PageApplyItemResult[] = [];
      const resultsByKey = new Map<string, PageApplyItemResult>();
      const dispatchIntents: PostCommitDispatchIntent[] = [];
      const commentDeliveries: PageCommentDeliveryRef[] = [];
      const canRelayComments = canRelayPageComments(draft, actor, writer);
      const liveMutationState = {
        mutated: false,
        changedBlockIds: new Set<string>(),
        batchClaimedBlockIds: new Set<string>(),
        batchClaimedTableIds: new Set<string>(),
        batchClaimedRowIds: new Map<string, Set<string>>(),
      };
      const pendingAssets = new Map<string, Buffer>();

      for (const op of req.ops) {
        // 1. Check dependsOn prerequisites (supports both "opKey" and cell-scoped "opKey:rowId")
        if (op.dependsOn && op.dependsOn.length > 0) {
          const failedDep = op.dependsOn.find((dep) => {
            const sep = dep.indexOf(":");
            if (sep > 0) {
              const depKey = dep.slice(0, sep);
              const depRowId = dep.slice(sep + 1);
              const depRes = resultsByKey.get(depKey);
              if (!depRes || !depRes.cellOutcomes) return true;
              return !depRes.cellOutcomes.some(
                (c) => c.rowId === depRowId && c.status === "delivered",
              );
            }
            return resultsByKey.get(dep)?.status !== "delivered";
          });
          if (failedDep) {
            const depKey = failedDep.includes(":") ? failedDep.split(":")[0]! : failedDep;
            const skipped: PageApplyItemResult = {
              key: op.key,
              op: op.op,
              status: "skipped_dependency",
              reason: `Skipped because prerequisite "${failedDep}" did not succeed (${resultsByKey.get(depKey)?.status ?? "missing"}).`,
            };
            results.push(skipped);
            resultsByKey.set(op.key, skipped);
            continue;
          }
        }

        // 2. Check answerFor attempt fencing before applying contribution
        let answerTask: PageAskTask | undefined;
        if (op.answerFor) {
          const task = draft.tasks[op.answerFor.taskId];
          if (
            !task ||
            task.askId !== op.answerFor.askId ||
            task.recipientId !== actor.actorId ||
            task.status === "cancelled" ||
            task.attemptId !== op.answerFor.attemptId ||
            task.fencedAttemptIds.includes(op.answerFor.attemptId)
          ) {
            const fenced: PageApplyItemResult = {
              key: op.key,
              op: op.op,
              status: "attempt_fenced",
              reason: "Attempt is fenced, cancelled, or does not match the active task lease.",
            };
            results.push(fenced);
            resultsByKey.set(op.key, fenced);
            continue;
          }
          answerTask = task;
        }

        // 3. Execute op on staged `draft`
        let itemResult: PageApplyItemResult;
        switch (op.op) {
          case "propose_edit":
            itemResult = this.execProposeEditOp(draft, actor, op, now, liveMutationState);
            break;
          case "propose_block":
            itemResult = this.execProposeBlockOp(draft, actor, op, now, liveMutationState, pendingAssets);
            break;
          case "delete_block":
            itemResult = this.execDeleteBlockOp(draft, actor, op, now, liveMutationState);
            break;
          case "update_draft":
            itemResult = this.execUpdateDraftOp(draft, actor, op, now, pendingAssets);
            break;
          case "comment":
            itemResult = this.execCommentOp(draft, actor, op, resultsByKey, now);
            if (
              canRelayComments && itemResult.status === "delivered" && itemResult.commentId && itemResult.commentThreadId &&
              !isAskDiscussion(draft, draft.commentThreads[itemResult.commentThreadId]!, itemResult.commentId)
            ) {
              draft.pendingCommentDeliveries ??= {};
              draft.pendingCommentDeliveries[itemResult.commentId] = {
                commentThreadId: itemResult.commentThreadId,
                ...(actor.kind === "agent" ? { authorSessionId: actor.sessionId } : {}),
              };
              commentDeliveries.push({ pageId: draft.pageId, commentId: itemResult.commentId });
            }
            break;
          case "ask_peer":
            itemResult = this.execAskPeerOp(draft, actor, op, resultsByKey, dispatchIntents, now);
            break;
        }

        // 4. Mark Ask task answered ONLY if contribution succeeded AND was explicitly bound via answerFor
        if (
          answerTask &&
          itemResult.status === "delivered" &&
          !(op.op === "comment" && op.isClarification)
        ) {
          const contributionId =
            itemResult.proposalId ??
            itemResult.revisionId ??
            itemResult.blockIds?.[0] ??
            itemResult.commentId ??
            itemResult.askId ??
            op.key;
          answerTask.status = "answered";
          answerTask.answeredAt = now;
          answerTask.updatedAt = now;
          answerTask.answerContributionId = contributionId;
          answerTask.endedWithoutAnswer = false;
          answerTask.disconnected = false;
          this.appendChange(draft, {
            kind: "ask_answered",
            actorId: actor.actorId,
            actorHandle: actor.handle,
            askId: answerTask.askId,
            taskId: answerTask.taskId,
            ...(itemResult.proposalId ? { proposalId: itemResult.proposalId } : {}),
            ...(itemResult.revisionId ? { revisionId: itemResult.revisionId } : {}),
            summary: `${actor.handle} answered Ask`,
          });
        }

        results.push(itemResult);
        resultsByKey.set(op.key, itemResult);
      }

      draft.updatedAt = now;

      let yjsDeltaBase64: string | undefined;
      if (liveMutationState.mutated) {
        const beforeSv = Y.encodeStateVector(draftDoc);
        writeStateToYDoc(draftDoc, draft);
        const yjsDelta = Y.encodeStateAsUpdate(draftDoc, beforeSv);
        if (yjsDelta.length > 0) {
          yjsDeltaBase64 = Buffer.from(yjsDelta).toString("base64");
        }
      }

      const hasAcceptedDraftContribution = results.some(
        (r) =>
          (r.op === "propose_block" || r.op === "propose_edit" || r.op === "update_draft") &&
          r.status === "delivered",
      );
      let triggeredFirstDraftNotice = false;
      if (hasAcceptedDraftContribution && draft.threadBinding && !draft.firstDraftNotice) {
        draft.firstDraftNotice = {
          status: "pending",
          pageId: draft.pageId,
          threadId: draft.threadBinding.threadId,
          channel: draft.threadBinding.source,
          ...(draft.threadBinding.teamId ? { teamId: draft.threadBinding.teamId } : {}),
          title: draft.title,
          authorId: actor.actorId,
          authorHandle: actor.handle,
          triggeredAt: now,
        };
        triggeredFirstDraftNotice = true;
      }

      const receipt: PageApplyReceipt = {
        ok: results.every((r) => r.status === "delivered"),
        pageId: draft.pageId,
        opId: req.opId,
        actorId: actor.actorId,
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        deduplicated: false,
        materialized: isNewBinding,
        firstDraftNoticePending: triggeredFirstDraftNotice,
        results,
        dispatchIntents,
      };

      draft.receipts[receiptKey] = {
        opId: req.opId,
        actorId: actor.actorId,
        pageId: draft.pageId,
        payloadHash,
        response: deepClone(receipt),
        createdAt: now,
      };

      // A66@1 RECEIPT: Persist Code Mode PageRunReceipt atomically in the EXACT SAME disk write
      // BEFORE publishing in-memory state or emitting `page.applied`!
      if (internalOpts?.runReceipt) {
        draft.runReceipts = draft.runReceipts ?? {};
        const runResult: PageRunResult = {
          ok: true,
          result: internalOpts.runReceipt.result,
          applyReceipt: deepClone(receipt),
          deduplicated: false,
          metrics: {
            ...internalOpts.runReceipt.metrics,
            applyCalls: 1,
          },
        };
        draft.runReceipts[receiptKey] = {
          opId: req.opId,
          actorId: actor.actorId,
          pageId: draft.pageId,
          requestHash: internalOpts.runReceipt.requestHash,
          result: runResult,
          createdAt: now,
        };
      }

      // Single fail-closed durable disk commit BEFORE publishing in-memory state or emitting events
      for (const [hash, bytes] of pendingAssets.entries()) {
        const assetPath = join(this.assetsDir, hash);
        if (!existsSync(assetPath)) {
          atomicWriteFile(assetPath, bytes);
        }
      }
      this.commitPageTransaction(draft, draftDoc, {
        ...(isNewBinding ? { newThreadBinding: req.threadBinding } : {}),
      });
      if (isNewBinding) {
        this.opLog("page.materialized", "ok", { pageId: draft.pageId, actorId: actor.actorId });
      }
      this.opLog("page_apply.commit", receipt.ok ? "ok" : "partial", {
        pageId: draft.pageId,
        actorId: actor.actorId,
        opId: req.opId,
      });
      this.emitPageEvent(draft.pageId, {
        type: "page.applied",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: {
          opId: req.opId,
          actorId: actor.actorId,
          ...(liveMutationState.mutated
            ? { appliedLive: true, changedBlockIds: Array.from(liveMutationState.changedBlockIds) }
            : {}),
        },
        ...(yjsDeltaBase64 ? { yjsUpdateBase64: yjsDeltaBase64 } : {}),
      });
      if (receipt.dispatchIntents.length > 0) {
        this.emitDispatchIntents(receipt.dispatchIntents);
      }
      if (commentDeliveries.length > 0) {
        for (const listener of this.commentDeliveryListeners) {
          try {
            listener(deepClone(commentDeliveries));
          } catch {
            // Delivery can resume from the durable pointers on the next sweep.
          }
        }
      }
      return receipt;
    });
  }

  private execProposeEditOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "propose_edit" }>,
    now: string,
    liveMutationState: {
      mutated: boolean;
      changedBlockIds: Set<string>;
      batchClaimedBlockIds: Set<string>;
      batchClaimedRowIds: Map<string, Set<string>>;
    },
  ): PageApplyItemResult {
    const forceProposal = op.forceProposal === true;
    const isHumanActor = actor.kind === "human";

    if (op.tableId && Array.isArray(op.cells)) {
      const tableBlock = page.blocks.find(
        (b): b is TableBlock => b.type === "table" && b.table.tableId === op.tableId,
      );
      if (!tableBlock) {
        return {
          key: op.key,
          op: op.op,
          status: "missing_target",
          reason: `Table "${op.tableId}" not found.`,
        };
      }

      const cellOutcomes: NonNullable<PageApplyItemResult["cellOutcomes"]> = [];
      const proposalItems: TableCellProposalItem[] = [];
      let deliveredCount = 0;
      let liveAppliedCount = 0;
      let stagedProposalCount = 0;

      for (const c of op.cells) {
        const col = tableBlock.table.columns.find((x) => x.colId === c.colId);
        const row = tableBlock.table.rows[c.rowId];
        const expectedValue = repairWrappedTableCellValue(c.expectedValue).value;
        const proposedValue = repairWrappedTableCellValue(c.proposedValue).value;
        if (!col || !row) {
          const reason = !row ? `Row "${c.rowId}" no longer exists.` : `Column "${c.colId}" no longer exists.`;
          cellOutcomes.push({ rowId: c.rowId, colId: c.colId, status: "missing_target", reason });
          proposalItems.push({
            itemId: `ci_${randomUUID().slice(0, 10)}`,
            tableId: op.tableId,
            rowId: c.rowId,
            colId: c.colId,
            expectedValue,
            expectedType: c.expectedType,
            expectedVersion: c.expectedVersion,
            proposedValue,
            rationale: c.rationale ?? op.rationale,
            status: "missing_target",
            conflictReason: reason,
          });
          continue;
        }
        const liveCell = row.cells[c.colId];
        const liveVal = repairWrappedTableCellValue(liveCell?.value ?? "").value;
        const liveVer = liveCell?.version ?? 0;
        if (col.type !== c.expectedType) {
          const reason = `Column "${col.name}" type changed from "${c.expectedType}" to "${col.type}".`;
          cellOutcomes.push({
            rowId: c.rowId,
            colId: c.colId,
            status: "stale_target",
            reason,
            currentValue: liveVal,
          });
          proposalItems.push({
            itemId: `ci_${randomUUID().slice(0, 10)}`,
            tableId: op.tableId,
            rowId: c.rowId,
            colId: c.colId,
            expectedValue,
            expectedType: c.expectedType,
            expectedVersion: c.expectedVersion,
            proposedValue,
            rationale: c.rationale ?? op.rationale,
            status: "stale",
            conflictReason: reason,
            currentValueAtCheck: liveVal,
          });
          continue;
        }
        if (
          !deepEqual(liveVal, expectedValue) ||
          (typeof c.expectedVersion === "number" && liveVer !== c.expectedVersion)
        ) {
          const reason = `Cell (${c.rowId}, ${col.name}) changed since agent read it.`;
          cellOutcomes.push({
            rowId: c.rowId,
            colId: c.colId,
            status: "stale_target",
            reason,
            currentValue: liveVal,
          });
          proposalItems.push({
            itemId: `ci_${randomUUID().slice(0, 10)}`,
            tableId: op.tableId,
            rowId: c.rowId,
            colId: c.colId,
            expectedValue,
            expectedType: c.expectedType,
            expectedVersion: c.expectedVersion,
            proposedValue,
            rationale: c.rationale ?? op.rationale,
            status: "stale",
            conflictReason: reason,
            currentValueAtCheck: liveVal,
          });
          continue;
        }
        if (!validateCellValueForType(proposedValue, col.type, col.options)) {
          const reason = `Proposed value is invalid for column type "${col.type}".`;
          cellOutcomes.push({
            rowId: c.rowId,
            colId: c.colId,
            status: "stale_target",
            reason,
            currentValue: liveVal,
          });
          continue;
        }

        const cellHumanTouched = isTableCellHumanTouched(page, tableBlock, c.rowId, c.colId);
        if (!forceProposal && (isHumanActor || !cellHumanTouched)) {
          // Direct-to-canvas live edit for untouched agent-only cells (or authenticated human edits)
          row.cells[c.colId] = {
            value: proposedValue,
            version: liveVer + 1,
            updatedAt: now,
            updatedBy: actor.actorId,
            humanTouched: isHumanActor ? true : (liveCell?.humanTouched ?? false),
          };
          row.updatedAt = now;
          row.updatedBy = actor.actorId;
          liveAppliedCount += 1;
          deliveredCount += 1;
          cellOutcomes.push({
            rowId: c.rowId,
            colId: c.colId,
            status: "delivered",
            disposition: "applied_live",
          });
        } else {
          // Stage human-touched (or forceProposal) cell for human review
          stagedProposalCount += 1;
          deliveredCount += 1;
          cellOutcomes.push({
            rowId: c.rowId,
            colId: c.colId,
            status: "delivered",
            disposition: "proposed",
          });
          proposalItems.push({
            itemId: `ci_${randomUUID().slice(0, 10)}`,
            tableId: op.tableId,
            rowId: c.rowId,
            colId: c.colId,
            expectedValue,
            expectedType: c.expectedType,
            expectedVersion: liveVer,
            proposedValue,
            rationale: c.rationale ?? op.rationale,
            status: "pending",
          });
        }
      }

      if (deliveredCount === 0) {
        const allMissing = cellOutcomes.every((c) => c.status === "missing_target");
        return {
          key: op.key,
          op: op.op,
          status: allMissing ? "missing_target" : "stale_target",
          reason: cellOutcomes[0]?.reason ?? "All targeted table cells are stale or missing.",
          cellOutcomes,
        };
      }

      let liveRevisionId: string | undefined;
      if (liveAppliedCount > 0) {
        tableBlock.version += 1;
        tableBlock.updatedAt = now;
        tableBlock.updatedBy = actor.actorId;
        if (isHumanActor) page.lastHumanEditAt = now;
        liveMutationState.mutated = true;
        liveMutationState.changedBlockIds.add(tableBlock.blockId);

        const rev = this.appendRevision(page, {
          kind: "agent_edit",
          summary: op.rationale ?? `${actor.handle} updated ${liveAppliedCount} table cell(s)`,
          authors: [actor.handle],
          reviewers: [],
          createdBy: actor.actorId,
        });
        liveRevisionId = rev.revisionId;
        const singleLiveCell =
          liveAppliedCount === 1
            ? cellOutcomes.find((c) => c.disposition === "applied_live")
            : undefined;
        this.appendChange(page, {
          kind: isHumanActor ? "human_edit" : "agent_edit",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          blockId: tableBlock.blockId,
          tableId: op.tableId,
          ...(singleLiveCell ? { rowId: singleLiveCell.rowId, colId: singleLiveCell.colId } : {}),
          revisionId: rev.revisionId,
          summary: op.rationale ?? `${actor.handle} updated ${liveAppliedCount} table cell(s)`,
        });
      }

      let proposalId: string | undefined;
      if (stagedProposalCount > 0) {
        proposalId = `prop_${randomUUID().slice(0, 12)}`;
        const proposal: PageProposal = {
          proposalId,
          pageId: page.pageId,
          kind: "table_cells",
          status: "pending",
          authorId: actor.actorId,
          authorHandle: actor.handle,
          authorKind: actor.kind,
          ...(op.requesterId ? { requesterId: op.requesterId } : {}),
          ...(op.rationale ? { rationale: op.rationale } : {}),
          ...(op.answerFor ? { answerFor: deepClone(op.answerFor) } : {}),
          tableId: op.tableId,
          tableCellItems: proposalItems,
          createdAt: now,
          updatedAt: now,
        };
        page.proposals[proposalId] = proposal;
        this.appendChange(page, {
          kind: "proposal_created",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          blockId: tableBlock.blockId,
          tableId: op.tableId,
          proposalId,
          summary: `${actor.handle} proposed ${stagedProposalCount} table cell edit(s)`,
        });
      }

      return {
        key: op.key,
        op: op.op,
        status: "delivered",
        ...(proposalId ? { proposalId } : {}),
        ...(liveAppliedCount > 0 ? { appliedLive: true, blockIds: [tableBlock.blockId] } : {}),
        ...(liveRevisionId ? { revisionId: liveRevisionId } : {}),
        cellOutcomes,
      };
    }

    if (!op.blockId) {
      return { key: op.key, op: op.op, status: "rejected", reason: "propose_edit requires blockId or tableId+cells." };
    }
    if (typeof op.proposedText !== "string") {
      return {
        key: op.key,
        op: op.op,
        status: "rejected",
        appliedLive: false,
        reason: "propose_edit on a block requires a string proposedText (pass an empty string explicitly to clear text).",
      };
    }
    const targetBlock = page.blocks.find((b) => b.blockId === op.blockId);
    if (!targetBlock) {
      return {
        key: op.key,
        op: op.op,
        status: "missing_target",
        reason: `Block "${op.blockId}" no longer exists (never matches identical text elsewhere).`,
      };
    }
    const currentText = extractBlockText(targetBlock);
    if (
      (typeof op.expectedVersion === "number" && targetBlock.version !== op.expectedVersion) ||
      (typeof op.expectedText === "string" && !currentText.includes(op.expectedText))
    ) {
      return {
        key: op.key,
        op: op.op,
        status: "stale_target",
        reason: `Target passage in block "${op.blockId}" changed since agent read it.`,
      };
    }

    const blockHumanTouched = isBlockHumanTouched(page, targetBlock);
    if (!forceProposal && (isHumanActor || !blockHumanTouched)) {
      const expected = op.expectedText ?? currentText;
      const replaced =
        typeof op.expectedText === "string"
          ? currentText.replace(expected, op.proposedText ?? "")
          : (op.proposedText ?? "");
      if (
        targetBlock.type === "paragraph" ||
        targetBlock.type === "heading" ||
        targetBlock.type === "callout"
      ) {
        targetBlock.text = replaced;
      } else if (targetBlock.type === "code") {
        targetBlock.code = replaced;
      } else if (targetBlock.type === "diagram") {
        targetBlock.source = replaced;
      } else if (targetBlock.type === "list") {
        targetBlock.items = replaced.split("\n");
      } else if (targetBlock.type === "image") {
        targetBlock.altText = replaced;
      }
      targetBlock.version += 1;
      targetBlock.updatedAt = now;
      targetBlock.updatedBy = actor.actorId;
      targetBlock.humanTouched = isHumanActor ? true : (targetBlock.humanTouched ?? false);
      if (isHumanActor) page.lastHumanEditAt = now;

      this.recheckPendingProposalsAgainstBlocks(page, [targetBlock.blockId], now);
      liveMutationState.mutated = true;
      liveMutationState.changedBlockIds.add(targetBlock.blockId);

      const rev = this.appendRevision(page, {
        kind: "agent_edit",
        summary: op.rationale ?? `${actor.handle} edited ${targetBlock.type} block`,
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
      this.appendChange(page, {
        kind: isHumanActor ? "human_edit" : "agent_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: targetBlock.blockId,
        quotedText: expected,
        revisionId: rev.revisionId,
        summary: op.rationale ?? `${actor.handle} edited ${targetBlock.type} block`,
      });
      return {
        key: op.key,
        op: op.op,
        status: "delivered",
        appliedLive: true,
        blockIds: [targetBlock.blockId],
        revisionId: rev.revisionId,
      };
    }

    const proposalId = `prop_${randomUUID().slice(0, 12)}`;
    const proposal: PageProposal = {
      proposalId,
      pageId: page.pageId,
      kind: "wording_suggestion",
      status: "pending",
      authorId: actor.actorId,
      authorHandle: actor.handle,
      authorKind: actor.kind,
      ...(op.requesterId ? { requesterId: op.requesterId } : {}),
      ...(op.rationale ? { rationale: op.rationale } : {}),
      ...(op.answerFor ? { answerFor: deepClone(op.answerFor) } : {}),
      blockId: targetBlock.blockId,
      anchor: op.anchor ?? `blk:${targetBlock.blockId}:v${targetBlock.version}`,
      expectedText: op.expectedText ?? currentText,
      expectedVersion: op.expectedVersion ?? targetBlock.version,
      proposedText: op.proposedText ?? "",
      createdAt: now,
      updatedAt: now,
    };
    page.proposals[proposalId] = proposal;
    this.appendChange(page, {
      kind: "proposal_created",
      actorId: actor.actorId,
      actorHandle: actor.handle,
      blockId: targetBlock.blockId,
      quotedText: proposal.expectedText,
      proposalId,
      summary: `${actor.handle} suggested wording on block`,
    });
    return { key: op.key, op: op.op, status: "delivered", proposalId };
  }

  private prepareBlockInputsForPage(
    page: PageDocumentState,
    actor: PageActor,
    rawBlocks: PageBlockInput[],
    now: string,
    pendingAssets: Map<string, Buffer>,
  ): { ok: true; blocks: PageBlockInput[] } | { ok: false; reason: string } {
    const stagedAssets = new Map<string, Buffer>();
    const stagedMeta = new Map<string, PageAssetMeta>();
    const preparedBlocks: PageBlockInput[] = [];

    for (const rawBlock of rawBlocks) {
      validateBlockShape(rawBlock, { allowInlineBytes: true });
      if (rawBlock.type !== "image") {
        preparedBlocks.push(rawBlock);
        continue;
      }
      if ("bytesBase64" in rawBlock && rawBlock.bytesBase64 !== undefined) {
        const { bytes, mimeType } = decodeAndValidateImageBase64(
          rawBlock.bytesBase64,
          rawBlock.mimeType,
          this.maxAssetBytes,
        );
        const hash = sha256Hex(bytes);
        stagedAssets.set(hash, bytes);
        if (!page.assets[hash] && !stagedMeta.has(hash)) {
          stagedMeta.set(hash, {
            hash,
            mimeType,
            sizeBytes: bytes.byteLength,
            ...(typeof rawBlock.width === "number" ? { width: rawBlock.width } : {}),
            ...(typeof rawBlock.height === "number" ? { height: rawBlock.height } : {}),
            uploadedBy: actor.actorId,
            uploadedAt: now,
          });
        }
        preparedBlocks.push({
          type: "image",
          assetHash: hash,
          mimeType,
          altText: typeof rawBlock.altText === "string" ? rawBlock.altText : "",
          ...(rawBlock.blockId !== undefined ? { blockId: rawBlock.blockId } : {}),
          ...(rawBlock.humanTouched !== undefined ? { humanTouched: rawBlock.humanTouched } : {}),
          ...(typeof rawBlock.width === "number" ? { width: rawBlock.width } : {}),
          ...(typeof rawBlock.height === "number" ? { height: rawBlock.height } : {}),
          ...(typeof rawBlock.caption === "string" ? { caption: rawBlock.caption } : {}),
        });
      } else {
        const rawHash = (rawBlock as { assetHash: string }).assetHash;
        const normalizedHash = rawHash.toLowerCase();
        const existingMeta =
          stagedMeta.get(normalizedHash) ?? page.assets[normalizedHash] ?? page.assets[rawHash];
        if (!existingMeta) {
          return {
            ok: false,
            reason: `asset_not_found: Asset "${rawHash}" does not exist on this page.`,
          };
        }
        if (rawBlock.mimeType !== undefined && rawBlock.mimeType !== existingMeta.mimeType) {
          throw new PageAuthorityError(
            "unsupported_media_type",
            `Declared MIME type "${rawBlock.mimeType}" does not match stored asset MIME type "${existingMeta.mimeType}".`,
            415,
          );
        }
        preparedBlocks.push({
          type: "image",
          assetHash: existingMeta.hash,
          mimeType: existingMeta.mimeType,
          altText: typeof rawBlock.altText === "string" ? rawBlock.altText : "",
          ...(rawBlock.blockId !== undefined ? { blockId: rawBlock.blockId } : {}),
          ...(rawBlock.humanTouched !== undefined ? { humanTouched: rawBlock.humanTouched } : {}),
          ...(typeof rawBlock.width === "number" ? { width: rawBlock.width } : {}),
          ...(typeof rawBlock.height === "number" ? { height: rawBlock.height } : {}),
          ...(typeof rawBlock.caption === "string" ? { caption: rawBlock.caption } : {}),
        });
      }
    }

    for (const [hash, bytes] of stagedAssets.entries()) {
      pendingAssets.set(hash, bytes);
    }
    for (const [hash, meta] of stagedMeta.entries()) {
      page.assets[hash] = meta;
    }
    return { ok: true, blocks: preparedBlocks };
  }

  private execProposeBlockOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "propose_block" }>,
    now: string,
    liveMutationState: {
      mutated: boolean;
      changedBlockIds: Set<string>;
      batchClaimedBlockIds: Set<string>;
      batchClaimedTableIds: Set<string>;
      batchClaimedRowIds: Map<string, Set<string>>;
    },
    pendingAssets: Map<string, Buffer>,
  ): PageApplyItemResult {
    const forceProposal = op.forceProposal === true;
    const isHumanActor = actor.kind === "human";
    const existingBlockIds = new Set(page.blocks.map((b) => b.blockId.trim()));
    const existingTableIds = new Set(
      page.blocks
        .filter((b): b is TableBlock => b.type === "table")
        .map((b) => b.table.tableId.trim()),
    );

    if (op.tableRow) {
      const tableBlock = page.blocks.find(
        (b): b is TableBlock => b.type === "table" && b.table.tableId === op.tableRow!.tableId,
      );
      if (!tableBlock) {
        return {
          key: op.key,
          op: op.op,
          status: "missing_target",
          reason: `Table "${op.tableRow.tableId}" not found.`,
        };
      }
      const explicitRowId = op.tableRow.rowId?.trim();
      const rowId = explicitRowId || `row_${randomUUID().slice(0, 10)}`;
      let claimedRows = liveMutationState.batchClaimedRowIds.get(op.tableRow.tableId);
      if (
        tableBlock.table.rows[rowId] ||
        (claimedRows && claimedRows.has(rowId))
      ) {
        return {
          key: op.key,
          op: op.op,
          status: "rejected",
          appliedLive: false,
          reason: `Row "${rowId}" already exists in table "${op.tableRow.tableId}". Use propose_edit to update an existing row.`,
        };
      }

      const cleanedCells: Record<string, unknown> = {};
      for (const [cid, val] of Object.entries(op.tableRow.cells ?? {})) {
        cleanedCells[cid] = repairWrappedTableCellValue(val).value;
      }

      if (!forceProposal) {
        const colById = new Map(tableBlock.table.columns.map((c) => [c.colId, c]));
        const cells: Record<string, TableCell> = {};
        for (const [cid, val] of Object.entries(cleanedCells)) {
          const col = colById.get(cid);
          if (col && !validateCellValueForType(val, col.type, col.options)) {
            return {
              key: op.key,
              op: op.op,
              status: "rejected",
              appliedLive: false,
              reason: `Value for column "${col.name}" does not match type "${col.type}".`,
            };
          }
          cells[cid] = {
            value: val,
            version: 1,
            updatedAt: now,
            updatedBy: actor.actorId,
            humanTouched: isHumanActor,
          };
        }
        tableBlock.table.rows[rowId] = {
          rowId,
          cells,
          createdAt: now,
          createdBy: actor.actorId,
          updatedAt: now,
          updatedBy: actor.actorId,
        };
        if (op.tableRow.afterRowId === null) {
          tableBlock.table.rowOrder.unshift(rowId);
        } else if (typeof op.tableRow.afterRowId === "string") {
          const idx = tableBlock.table.rowOrder.indexOf(op.tableRow.afterRowId);
          if (idx >= 0) tableBlock.table.rowOrder.splice(idx + 1, 0, rowId);
          else tableBlock.table.rowOrder.push(rowId);
        } else {
          tableBlock.table.rowOrder.push(rowId);
        }
        tableBlock.version += 1;
        tableBlock.updatedAt = now;
        tableBlock.updatedBy = actor.actorId;
        if (isHumanActor) page.lastHumanEditAt = now;

        if (!claimedRows) {
          claimedRows = new Set<string>();
          liveMutationState.batchClaimedRowIds.set(op.tableRow.tableId, claimedRows);
        }
        claimedRows.add(rowId);
        liveMutationState.mutated = true;
        liveMutationState.changedBlockIds.add(tableBlock.blockId);
        const rev = this.appendRevision(page, {
          kind: "agent_draft",
          summary: op.rationale ?? `${actor.handle} added a table row`,
          authors: [actor.handle],
          reviewers: [],
          createdBy: actor.actorId,
        });
        this.appendChange(page, {
          kind: isHumanActor ? "human_edit" : "agent_draft",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          blockId: tableBlock.blockId,
          tableId: op.tableRow.tableId,
          rowId,
          revisionId: rev.revisionId,
          summary: op.rationale ?? `${actor.handle} added a table row`,
        });
        return {
          key: op.key,
          op: op.op,
          status: "delivered",
          appliedLive: true,
          blockIds: [tableBlock.blockId],
          revisionId: rev.revisionId,
        };
      }

      if (!claimedRows) {
        claimedRows = new Set<string>();
        liveMutationState.batchClaimedRowIds.set(op.tableRow.tableId, claimedRows);
      }
      claimedRows.add(rowId);

      const proposalId = `prop_${randomUUID().slice(0, 12)}`;
      const proposal: PageProposal = {
        proposalId,
        pageId: page.pageId,
        kind: "table_row",
        status: "pending",
        authorId: actor.actorId,
        authorHandle: actor.handle,
        authorKind: actor.kind,
        ...(op.requesterId ? { requesterId: op.requesterId } : {}),
        ...(op.rationale ? { rationale: op.rationale } : {}),
        ...(op.answerFor ? { answerFor: deepClone(op.answerFor) } : {}),
        tableId: op.tableRow.tableId,
        proposedRow: {
          rowId,
          cells: cleanedCells,
          afterRowId: op.tableRow.afterRowId,
        },
        createdAt: now,
        updatedAt: now,
      };
      page.proposals[proposalId] = proposal;
      this.appendChange(page, {
        kind: "proposal_created",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: tableBlock.blockId,
        tableId: op.tableRow.tableId,
        proposalId,
        summary: `${actor.handle} proposed adding a table row`,
      });
      return { key: op.key, op: op.op, status: "delivered", proposalId };
    }

    if (Array.isArray(op.draftBlocks) && op.draftBlocks.length > 0) {
      const localBlockIds = new Set<string>();
      const localTableIds = new Set<string>();
      for (const rawBlock of op.draftBlocks) {
        const explicitId = typeof rawBlock.blockId === "string" ? rawBlock.blockId.trim() : "";
        if (explicitId) {
          if (
            existingBlockIds.has(explicitId) ||
            liveMutationState.batchClaimedBlockIds.has(explicitId) ||
            localBlockIds.has(explicitId)
          ) {
            return {
              key: op.key,
              op: op.op,
              status: "rejected",
              appliedLive: false,
              reason: `Block "${explicitId}" already exists. Use propose_edit to modify an existing block or choose a unique blockId.`,
            };
          }
          localBlockIds.add(explicitId);
        }
        if (rawBlock.type === "table") {
          const explicitTableId =
            typeof (rawBlock as { table?: { tableId?: unknown } }).table?.tableId === "string"
              ? String((rawBlock as { table?: { tableId?: string } }).table?.tableId).trim()
              : "";
          if (explicitTableId) {
            if (
              existingTableIds.has(explicitTableId) ||
              liveMutationState.batchClaimedTableIds.has(explicitTableId) ||
              localTableIds.has(explicitTableId)
            ) {
              return {
                key: op.key,
                op: op.op,
                status: "rejected",
                appliedLive: false,
                reason: `Table "${explicitTableId}" already exists on this page. Choose a unique tableId.`,
              };
            }
            localTableIds.add(explicitTableId);
          }
        }
      }

      const preparedDraft = this.prepareBlockInputsForPage(page, actor, op.draftBlocks, now, pendingAssets);
      if (!preparedDraft.ok) {
        return {
          key: op.key,
          op: op.op,
          status: "rejected",
          appliedLive: false,
          reason: preparedDraft.reason,
        };
      }
      const normalized = preparedDraft.blocks.map((b) =>
        normalizeNewBlock(b, actor.actorId, now, { humanTouched: isHumanActor }),
      );
      const blockIds = normalized.map((b) => b.blockId);
      for (const bid of blockIds) liveMutationState.batchClaimedBlockIds.add(bid);
      for (const nb of normalized) {
        if (nb.type === "table") {
          liveMutationState.batchClaimedTableIds.add(nb.table.tableId);
        }
      }

      if (!forceProposal) {
        if (op.afterBlockId === null) {
          page.blocks.unshift(...normalized);
        } else if (typeof op.afterBlockId === "string") {
          const idx = page.blocks.findIndex((b) => b.blockId === op.afterBlockId);
          if (idx >= 0) page.blocks.splice(idx + 1, 0, ...normalized);
          else page.blocks.push(...normalized);
        } else {
          page.blocks.push(...normalized);
        }
        if (isHumanActor) page.lastHumanEditAt = now;
        liveMutationState.mutated = true;
        for (const bid of blockIds) liveMutationState.changedBlockIds.add(bid);

        const rev = this.appendRevision(page, {
          kind: "agent_draft",
          summary: op.rationale ?? `${actor.handle} drafted ${normalized.length} block(s)`,
          authors: [actor.handle],
          reviewers: [],
          createdBy: actor.actorId,
        });
        this.appendChange(page, {
          kind: isHumanActor ? "human_edit" : "agent_draft",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          ...(blockIds[0] ? { blockId: blockIds[0] } : {}),
          revisionId: rev.revisionId,
          summary: op.rationale ?? `${actor.handle} drafted ${normalized.length} block(s)`,
        });
        return {
          key: op.key,
          op: op.op,
          status: "delivered",
          appliedLive: true,
          blockIds,
          revisionId: rev.revisionId,
        };
      }

      const missingInsertionPoint =
        typeof op.afterBlockId === "string" &&
        !page.blocks.some((b) => b.blockId === op.afterBlockId);
      const proposalId = `prop_${randomUUID().slice(0, 12)}`;
      const proposal: PageProposal = {
        proposalId,
        pageId: page.pageId,
        kind: "draft_section",
        status: "pending",
        authorId: actor.actorId,
        authorHandle: actor.handle,
        authorKind: actor.kind,
        ...(op.requesterId ? { requesterId: op.requesterId } : {}),
        ...(op.rationale ? { rationale: op.rationale } : {}),
        ...(op.answerFor ? { answerFor: deepClone(op.answerFor) } : {}),
        afterBlockId: op.afterBlockId,
        ...(missingInsertionPoint ? { missingInsertionPoint: true } : {}),
        draftBlocks: normalized,
        draftVersion: 1,
        draftHistory: [
          {
            version: 1,
            updatedAt: now,
            updatedBy: actor.actorId,
            authorHandle: actor.handle,
            blocks: deepClone(normalized),
            summary: op.rationale ?? "Initial draft",
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      page.proposals[proposalId] = proposal;
      this.appendChange(page, {
        kind: "proposal_created",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        proposalId,
        summary: `${actor.handle} started a draft section`,
      });
      return { key: op.key, op: op.op, status: "delivered", proposalId, draftVersion: 1 };
    }

    if (!op.block) {
      return {
        key: op.key,
        op: op.op,
        status: "rejected",
        appliedLive: false,
        reason: "propose_block requires block, draftBlocks, or tableRow.",
      };
    }
    const explicitBlockId = typeof op.block.blockId === "string" ? op.block.blockId.trim() : "";
    if (
      explicitBlockId &&
      (existingBlockIds.has(explicitBlockId) || liveMutationState.batchClaimedBlockIds.has(explicitBlockId))
    ) {
      return {
        key: op.key,
        op: op.op,
        status: "rejected",
        appliedLive: false,
        reason: `Block "${explicitBlockId}" already exists. Use propose_edit to modify an existing block or choose a unique blockId.`,
      };
    }
    if (op.block.type === "table") {
      const explicitTableId =
        typeof (op.block as { table?: { tableId?: unknown } }).table?.tableId === "string"
          ? String((op.block as { table?: { tableId?: string } }).table?.tableId).trim()
          : "";
      if (
        explicitTableId &&
        (existingTableIds.has(explicitTableId) || liveMutationState.batchClaimedTableIds.has(explicitTableId))
      ) {
        return {
          key: op.key,
          op: op.op,
          status: "rejected",
          appliedLive: false,
          reason: `Table "${explicitTableId}" already exists on this page. Choose a unique tableId.`,
        };
      }
    }
    const preparedBlock = this.prepareBlockInputsForPage(page, actor, [op.block], now, pendingAssets);
    if (!preparedBlock.ok) {
      return {
        key: op.key,
        op: op.op,
        status: "rejected",
        appliedLive: false,
        reason: preparedBlock.reason,
      };
    }
    const normalizedBlock = normalizeNewBlock(preparedBlock.blocks[0]!, actor.actorId, now, {
      humanTouched: isHumanActor,
    });
    liveMutationState.batchClaimedBlockIds.add(normalizedBlock.blockId);
    if (normalizedBlock.type === "table") {
      liveMutationState.batchClaimedTableIds.add(normalizedBlock.table.tableId);
    }
    if (!forceProposal) {
      if (op.afterBlockId === null) {
        page.blocks.unshift(normalizedBlock);
      } else if (typeof op.afterBlockId === "string") {
        const idx = page.blocks.findIndex((b) => b.blockId === op.afterBlockId);
        if (idx >= 0) page.blocks.splice(idx + 1, 0, normalizedBlock);
        else page.blocks.push(normalizedBlock);
      } else {
        page.blocks.push(normalizedBlock);
      }
      if (isHumanActor) page.lastHumanEditAt = now;
      liveMutationState.mutated = true;
      liveMutationState.changedBlockIds.add(normalizedBlock.blockId);

      const rev = this.appendRevision(page, {
        kind: "agent_draft",
        summary: op.rationale ?? `${actor.handle} added a ${normalizedBlock.type} block`,
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
      this.appendChange(page, {
        kind: isHumanActor ? "human_edit" : "agent_draft",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: normalizedBlock.blockId,
        revisionId: rev.revisionId,
        summary: op.rationale ?? `${actor.handle} added a ${normalizedBlock.type} block`,
      });
      return {
        key: op.key,
        op: op.op,
        status: "delivered",
        appliedLive: true,
        blockIds: [normalizedBlock.blockId],
        revisionId: rev.revisionId,
      };
    }

    const missingInsertionPoint =
      typeof op.afterBlockId === "string" &&
      !page.blocks.some((b) => b.blockId === op.afterBlockId);
    const proposalId = `prop_${randomUUID().slice(0, 12)}`;
    const proposal: PageProposal = {
      proposalId,
      pageId: page.pageId,
      kind: "block_proposal",
      status: "pending",
      authorId: actor.actorId,
      authorHandle: actor.handle,
      authorKind: actor.kind,
      ...(op.requesterId ? { requesterId: op.requesterId } : {}),
      ...(op.rationale ? { rationale: op.rationale } : {}),
      ...(op.answerFor ? { answerFor: deepClone(op.answerFor) } : {}),
      afterBlockId: op.afterBlockId,
      ...(missingInsertionPoint ? { missingInsertionPoint: true } : {}),
      proposedBlock: normalizedBlock,
      createdAt: now,
      updatedAt: now,
    };
    page.proposals[proposalId] = proposal;
    this.appendChange(page, {
      kind: "proposal_created",
      actorId: actor.actorId,
      actorHandle: actor.handle,
      blockId: normalizedBlock.blockId,
      proposalId,
      summary: `${actor.handle} proposed a ${normalizedBlock.type} block`,
    });
    return { key: op.key, op: op.op, status: "delivered", proposalId };
  }

  private execDeleteBlockOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "delete_block" }>,
    now: string,
    liveMutationState: {
      mutated: boolean;
      changedBlockIds: Set<string>;
      batchClaimedBlockIds: Set<string>;
      batchClaimedTableIds: Set<string>;
      batchClaimedRowIds: Map<string, Set<string>>;
    },
  ): PageApplyItemResult {
    const forceProposal = op.forceProposal === true;
    const isHumanActor = actor.kind === "human";
    const targetIdx = page.blocks.findIndex((b) => b.blockId === op.blockId);
    if (targetIdx < 0) {
      return {
        key: op.key,
        op: op.op,
        status: "missing_target",
        reason: `Block "${op.blockId}" no longer exists.`,
      };
    }
    const targetBlock = page.blocks[targetIdx]!;
    const currentText = extractBlockText(targetBlock);
    if (
      (typeof op.expectedVersion === "number" && targetBlock.version !== op.expectedVersion) ||
      (typeof op.expectedText === "string" && !currentText.includes(op.expectedText))
    ) {
      return {
        key: op.key,
        op: op.op,
        status: "stale_target",
        reason: `Target block "${op.blockId}" changed since agent read it.`,
      };
    }

    const blockHumanTouched = isBlockHumanTouched(page, targetBlock);
    const targetSummary = op.expectedText ?? (currentText || `[${targetBlock.type} block]`);
    if (!forceProposal && (isHumanActor || (!blockHumanTouched && targetBlock.type !== "table"))) {
      page.blocks.splice(targetIdx, 1);
      if (isHumanActor) page.lastHumanEditAt = now;
      this.markCommentsForDeletedBlock(page, targetBlock.blockId);
      this.recheckPendingProposalsAgainstBlocks(page, [targetBlock.blockId], now);
      liveMutationState.mutated = true;
      liveMutationState.changedBlockIds.add(targetBlock.blockId);

      const rev = this.appendRevision(page, {
        kind: "agent_edit",
        summary: op.rationale ?? `${actor.handle} deleted ${targetBlock.type} block`,
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
      this.appendChange(page, {
        kind: isHumanActor ? "human_edit" : "agent_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: targetBlock.blockId,
        quotedText: targetSummary,
        revisionId: rev.revisionId,
        summary: op.rationale ?? `${actor.handle} deleted ${targetBlock.type} block`,
      });
      return {
        key: op.key,
        op: op.op,
        status: "delivered",
        appliedLive: true,
        blockIds: [targetBlock.blockId],
        revisionId: rev.revisionId,
      };
    }

    const proposalId = `prop_${randomUUID().slice(0, 12)}`;
    const proposal: PageProposal = {
      proposalId,
      pageId: page.pageId,
      kind: "block_deletion",
      status: "pending",
      authorId: actor.actorId,
      authorHandle: actor.handle,
      authorKind: actor.kind,
      ...(op.requesterId ? { requesterId: op.requesterId } : {}),
      ...(op.rationale ? { rationale: op.rationale } : {}),
      ...(op.answerFor ? { answerFor: deepClone(op.answerFor) } : {}),
      blockId: targetBlock.blockId,
      expectedVersion: op.expectedVersion ?? targetBlock.version,
      expectedText: targetSummary,
      createdAt: now,
      updatedAt: now,
    };
    page.proposals[proposalId] = proposal;
    this.appendChange(page, {
      kind: "proposal_created",
      actorId: actor.actorId,
      actorHandle: actor.handle,
      blockId: targetBlock.blockId,
      quotedText: targetSummary,
      proposalId,
      summary: `${actor.handle} proposed deleting a ${targetBlock.type} block`,
    });
    return { key: op.key, op: op.op, status: "delivered", proposalId };
  }

  private execUpdateDraftOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "update_draft" }>,
    now: string,
    pendingAssets: Map<string, Buffer>,
  ): PageApplyItemResult {
    const proposal = page.proposals[op.proposalId];
    if (!proposal || proposal.kind !== "draft_section") {
      return {
        key: op.key,
        op: op.op,
        status: "missing_target",
        reason: `Draft proposal "${op.proposalId}" not found.`,
      };
    }
    if (proposal.status !== "pending") {
      return {
        key: op.key,
        op: op.op,
        status: "stale_target",
        reason: `Draft "${op.proposalId}" is already ${proposal.status}.`,
      };
    }
    const currentVer = proposal.draftVersion ?? 1;
    if (op.expectedDraftVersion !== currentVer) {
      return {
        key: op.key,
        op: op.op,
        status: "stale_target",
        reason: `Draft version moved from ${op.expectedDraftVersion} to ${currentVer}.`,
      };
    }

    const blocks = deepClone(proposal.draftBlocks ?? []);
    const isHumanActor = actor.kind === "human";
    if (op.blocks) {
      const prepared = this.prepareBlockInputsForPage(page, actor, op.blocks, now, pendingAssets);
      if (!prepared.ok) {
        return {
          key: op.key,
          op: op.op,
          status: "rejected",
          appliedLive: false,
          reason: prepared.reason,
        };
      }
      blocks.length = 0;
      for (const b of prepared.blocks) {
        blocks.push(normalizeNewBlock(b, actor.actorId, now, { humanTouched: isHumanActor }));
      }
    }
    if (op.appendBlock) {
      const prepared = this.prepareBlockInputsForPage(page, actor, [op.appendBlock], now, pendingAssets);
      if (!prepared.ok) {
        return {
          key: op.key,
          op: op.op,
          status: "rejected",
          appliedLive: false,
          reason: prepared.reason,
        };
      }
      blocks.push(normalizeNewBlock(prepared.blocks[0]!, actor.actorId, now, { humanTouched: isHumanActor }));
    }
    if (op.patchTableCell) {
      const tblBlock = blocks.find(
        (b): b is TableBlock => b.type === "table" && b.table.tableId === op.patchTableCell!.tableId,
      );
      if (!tblBlock) {
        return {
          key: op.key,
          op: op.op,
          status: "missing_target",
          reason: `Draft table "${op.patchTableCell.tableId}" not found.`,
        };
      }
      const col = tblBlock.table.columns.find((c) => c.colId === op.patchTableCell!.colId);
      const row = tblBlock.table.rows[op.patchTableCell.rowId];
      if (!col || !row) {
        return {
          key: op.key,
          op: op.op,
          status: "missing_target",
          reason: "Target row or column not found in draft table.",
        };
      }
      if (op.patchTableCell.expectedType && col.type !== op.patchTableCell.expectedType) {
        return {
          key: op.key,
          op: op.op,
          status: "stale_target",
          reason: `Column type changed to ${col.type}.`,
        };
      }
      const curCell = row.cells[op.patchTableCell.colId];
      if (
        op.patchTableCell.expectedValue !== undefined &&
        !deepEqual(curCell?.value ?? "", op.patchTableCell.expectedValue)
      ) {
        return {
          key: op.key,
          op: op.op,
          status: "stale_target",
          reason: "Draft table cell changed since read.",
        };
      }
      row.cells[op.patchTableCell.colId] = {
        value: repairWrappedTableCellValue(op.patchTableCell.value).value,
        version: (curCell?.version ?? 0) + 1,
        updatedAt: now,
        updatedBy: actor.actorId,
        humanTouched: isHumanActor,
      };
      row.updatedAt = now;
      row.updatedBy = actor.actorId;
    }
    if (op.addTableRow) {
      const tblBlock = blocks.find(
        (b): b is TableBlock => b.type === "table" && b.table.tableId === op.addTableRow!.tableId,
      );
      if (!tblBlock) {
        return {
          key: op.key,
          op: op.op,
          status: "missing_target",
          reason: `Draft table "${op.addTableRow.tableId}" not found.`,
        };
      }
      const rowId = op.addTableRow.rowId?.trim() || `row_${randomUUID().slice(0, 10)}`;
      const cells: Record<string, TableCell> = {};
      for (const [cid, val] of Object.entries(op.addTableRow.cells)) {
        cells[cid] = {
          value: repairWrappedTableCellValue(val).value,
          version: 1,
          updatedAt: now,
          updatedBy: actor.actorId,
          humanTouched: isHumanActor,
        };
      }
      tblBlock.table.rows[rowId] = {
        rowId,
        cells,
        createdAt: now,
        createdBy: actor.actorId,
        updatedAt: now,
        updatedBy: actor.actorId,
      };
      tblBlock.table.rowOrder.push(rowId);
    }

    const nextVer = currentVer + 1;
    proposal.draftBlocks = blocks;
    proposal.draftVersion = nextVer;
    proposal.updatedAt = now;
    proposal.draftHistory = proposal.draftHistory ?? [];
    proposal.draftHistory.push({
      version: nextVer,
      updatedAt: now,
      updatedBy: actor.actorId,
      authorHandle: actor.handle,
      blocks: deepClone(blocks),
      summary: op.summary,
    });

    this.appendChange(page, {
      kind: "draft_updated",
      actorId: actor.actorId,
      actorHandle: actor.handle,
      proposalId: proposal.proposalId,
      summary: `${actor.handle} updated draft (v${nextVer})`,
    });
    return {
      key: op.key,
      op: op.op,
      status: "delivered",
      proposalId: proposal.proposalId,
      draftVersion: nextVer,
    };
  }

  private execCommentOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "comment" }>,
    resultsByKey: Map<string, PageApplyItemResult>,
    now: string,
  ): PageApplyItemResult {
    const commentId = `cmt_${randomUUID().slice(0, 12)}`;
    const refRes = op.refOpKey ? resultsByKey.get(op.refOpKey) : undefined;
    const askId = op.askId || op.answerFor?.askId || refRes?.askId;
    const comment: PageComment = {
      commentId,
      authorId: actor.actorId,
      authorHandle: actor.handle,
      authorKind: actor.kind,
      text: op.text,
      createdAt: now,
      ...(op.isClarification ? { isClarification: true } : {}),
      ...(askId ? { askId } : {}),
    };

    if (op.commentThreadId) {
      const thread = page.commentThreads[op.commentThreadId];
      if (!thread) {
        return {
          key: op.key,
          op: op.op,
          status: "missing_target",
          reason: `Comment thread "${op.commentThreadId}" not found.`,
        };
      }
      thread.comments.push(comment);
      thread.updatedAt = now;
      if (actor.kind === "human" && thread.askId && page.asks[thread.askId]) {
        page.asks[thread.askId]!.agentTurnCount = 0;
      }
      this.appendChange(page, {
        kind: "comment_added",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        commentThreadId: thread.commentThreadId,
        ...(thread.blockId ? { blockId: thread.blockId } : {}),
        quotedText: thread.quotedText,
        summary: `${actor.handle} replied to a comment`,
      });
      return {
        key: op.key,
        op: op.op,
        status: "delivered",
        commentThreadId: thread.commentThreadId,
        commentId,
      };
    }

    const block = op.blockId ? page.blocks.find((b) => b.blockId === op.blockId) : undefined;
    const quotedText =
      op.quotedText ??
      (block ? extractBlockText(block).slice(0, 200) : "") ??
      (refRes?.proposalId ? `Proposal ${refRes.proposalId}` : "");

    const commentThreadId = `cth_${randomUUID().slice(0, 12)}`;
    const thread: PageCommentThread = {
      commentThreadId,
      pageId: page.pageId,
      ...(op.blockId ? { blockId: op.blockId } : {}),
      ...(op.anchor ? { anchor: op.anchor } : {}),
      ...(op.rowId ? { rowId: op.rowId } : {}),
      quotedText,
      status: "open",
      ...(op.askId ? { askId: op.askId } : {}),
      comments: [comment],
      createdAt: now,
      updatedAt: now,
    };
    page.commentThreads[commentThreadId] = thread;
    if (actor.kind === "human" && op.askId && page.asks[op.askId]) {
      page.asks[op.askId]!.agentTurnCount = 0;
    }
    this.appendChange(page, {
      kind: "comment_added",
      actorId: actor.actorId,
      actorHandle: actor.handle,
      commentThreadId,
      ...(op.blockId ? { blockId: op.blockId } : {}),
      quotedText,
      summary: `${actor.handle} commented on page`,
    });
    return {
      key: op.key,
      op: op.op,
      status: "delivered",
      commentThreadId,
      commentId,
    };
  }

  private execAskPeerOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "ask_peer" }>,
    resultsByKey: Map<string, PageApplyItemResult>,
    dispatchIntents: PostCommitDispatchIntent[],
    now: string,
  ): PageApplyItemResult {
    let nextAgentTurnCount = actor.kind === "agent" ? 1 : 0;
    if (actor.kind === "agent" && op.parentAskId) {
      const parentAsk = page.asks[op.parentAskId];
      if (parentAsk) {
        if (parentAsk.agentTurnCount >= MAX_AGENT_TO_AGENT_TURNS) {
          return {
            key: op.key,
            op: op.op,
            status: "rejected",
            reason: `Agent-to-agent follow-up limit (${MAX_AGENT_TO_AGENT_TURNS} turns) reached until a human continues.`,
          };
        }
        nextAgentTurnCount = parentAsk.agentTurnCount + 1;
        parentAsk.agentTurnCount = nextAgentTurnCount;
      }
    }

    const refRes = op.refOpKey ? resultsByKey.get(op.refOpKey) : undefined;
    const askId = `ask_${randomUUID().slice(0, 12)}`;
    const taskIds: string[] = [];

    const uniqueRecipients = Array.from(new Set(op.recipientIds));
    for (const rid of uniqueRecipients) {
      const member = this.resolveMemberById(page, rid)!;
      const taskId = `tsk_${randomUUID().slice(0, 12)}`;
      const attemptId = `att_${randomUUID().slice(0, 12)}`;
      const task: PageAskTask = {
        taskId,
        askId,
        pageId: page.pageId,
        recipientId: member.actorId,
        recipientHandle: member.handle,
        status: "waiting_to_deliver",
        attemptId,
        attemptNumber: 1,
        fencedAttemptIds: [],
        createdAt: now,
        updatedAt: now,
        agentTurnCount: nextAgentTurnCount,
      };
      page.tasks[taskId] = task;
      taskIds.push(taskId);
      dispatchIntents.push({
        taskId,
        askId,
        pageId: page.pageId,
        recipientId: member.actorId,
        recipientHandle: member.handle,
        attemptId,
        instruction: op.instruction,
      });
    }

    const ask: PageAsk = {
      askId,
      pageId: page.pageId,
      requesterId: actor.actorId,
      requesterHandle: actor.handle,
      requesterKind: actor.kind,
      instruction: op.instruction,
      ...(op.blockId ? { blockId: op.blockId } : {}),
      ...(op.anchor ? { anchor: op.anchor } : {}),
      ...(op.quotedText ? { quotedText: op.quotedText } : {}),
      ...(typeof op.expectedVersion === "number" ? { expectedVersion: op.expectedVersion } : {}),
      ...(op.tableId ? { tableId: op.tableId } : {}),
      ...(op.targetRowIds ? { targetRowIds: [...op.targetRowIds] } : {}),
      ...(op.proposalId || refRes?.proposalId
        ? { proposalId: op.proposalId ?? refRes?.proposalId }
        : {}),
      agentTurnCount: nextAgentTurnCount,
      createdAt: now,
      taskIds,
    };
    page.asks[askId] = ask;
    this.appendChange(page, {
      kind: "ask_created",
      actorId: actor.actorId,
      actorHandle: actor.handle,
      askId,
      ...(ask.blockId ? { blockId: ask.blockId } : {}),
      ...(ask.quotedText ? { quotedText: ask.quotedText } : {}),
      summary: `${actor.handle} asked ${uniqueRecipients.length} agent(s)`,
    });

    return {
      key: op.key,
      op: op.op,
      status: "delivered",
      askId,
      taskIds,
    };
  }

  // -------------------------------------------------------------------------
  // Atomic Keep / Decline
  // -------------------------------------------------------------------------

  async decideProposal(
    actor: PageActor,
    pageId: string,
    params: {
      proposalId: string;
      decision: "keep" | "decline";
      decisionOpId: string;
      itemIds?: string[];
      expectedDraftVersion?: number;
      insertAfterBlockId?: string | null;
    },
  ): Promise<PageDecisionResult> {
    if (!params.decisionOpId?.trim()) {
      throw new PageAuthorityError("invalid_op_id", "decisionOpId is required.", 400);
    }

    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "decide");
      this.assertNotArchived(page);

      const pHash = sha256Hex(
        stableJsonStringify({
          proposalId: params.proposalId,
          decision: params.decision,
          itemIds: params.itemIds,
          expectedDraftVersion: params.expectedDraftVersion,
          insertAfterBlockId: params.insertAfterBlockId,
        }),
      );
      const receiptKey = `${actor.actorId}::${params.decisionOpId}`;
      const existingReceipt = page.receipts[receiptKey];
      if (existingReceipt) {
        if (existingReceipt.payloadHash !== pHash) {
          throw new PageAuthorityError(
            "idempotency_payload_mismatch",
            "decisionOpId was already used with a different decision.",
            409,
          );
        }
        const saved = deepClone(existingReceipt.response as PageDecisionResult);
        saved.deduplicated = true;
        return saved;
      }

      const draft = deepClone(page);
      const draftDoc = cloneYDoc(this.ensureYDoc(pageId, page));
      const proposal = draft.proposals[params.proposalId];
      if (!proposal) {
        throw new PageAuthorityError("proposal_not_found", `Proposal "${params.proposalId}" not found.`, 404);
      }

      const now = this.nowIso();

      if (proposal.status === "kept" || proposal.status === "declined") {
        const verb = proposal.status === "kept" ? "kept" : "declined";
        const winner = proposal.decidedByHandle ?? proposal.decidedBy ?? "Someone";
        const result: PageDecisionResult = {
          ok: false,
          status: "already_decided",
          proposalId: proposal.proposalId,
          decisionOpId: params.decisionOpId,
          deduplicated: false,
          message: `${winner} ${verb} this a moment ago`,
          decidedBy: proposal.decidedBy,
          decidedByHandle: proposal.decidedByHandle,
          winningOutcome: proposal.status,
          seq: draft.seq,
        };
        draft.receipts[receiptKey] = {
          opId: params.decisionOpId,
          actorId: actor.actorId,
          pageId,
          payloadHash: pHash,
          response: deepClone(result),
          createdAt: now,
        };
        this.commitPageTransaction(draft, draftDoc);
        return result;
      }

      if (params.decision === "decline") {
        if (proposal.kind === "table_cells" && params.itemIds && params.itemIds.length > 0) {
          const targetSet = new Set(params.itemIds);
          const outcomes: NonNullable<PageDecisionResult["cellOutcomes"]> = [];
          for (const item of proposal.tableCellItems ?? []) {
            if (!targetSet.has(item.itemId) || item.status !== "pending") continue;
            item.status = "declined";
            item.decidedBy = actor.actorId;
            item.decidedAt = now;
            outcomes.push({ itemId: item.itemId, rowId: item.rowId, colId: item.colId, status: "declined" });
          }
          if (!(proposal.tableCellItems ?? []).some((i) => i.status === "pending")) {
            proposal.status = "declined";
            proposal.decidedBy = actor.actorId;
            proposal.decidedByHandle = actor.handle;
            proposal.decidedAt = now;
            proposal.decisionOpId = params.decisionOpId;
          }
          proposal.updatedAt = now;
          this.appendChange(draft, {
            kind: "proposal_declined",
            actorId: actor.actorId,
            actorHandle: actor.handle,
            proposalId: proposal.proposalId,
            summary: `${actor.handle} declined table cell suggestion(s)`,
          });
          const res: PageDecisionResult = {
            ok: true,
            status: "declined",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: `${actor.handle} declined selected changes`,
            decidedBy: actor.actorId,
            decidedByHandle: actor.handle,
            winningOutcome: "declined",
            seq: draft.seq,
            cellOutcomes: outcomes,
          };
          draft.receipts[receiptKey] = {
            opId: params.decisionOpId,
            actorId: actor.actorId,
            pageId,
            payloadHash: pHash,
            response: deepClone(res),
            createdAt: now,
          };
          this.commitPageTransaction(draft, draftDoc);
          return res;
        }

        proposal.status = "declined";
        proposal.decidedBy = actor.actorId;
        proposal.decidedByHandle = actor.handle;
        proposal.decidedAt = now;
        proposal.decisionOpId = params.decisionOpId;
        proposal.updatedAt = now;
        this.appendChange(draft, {
          kind: "proposal_declined",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          proposalId: proposal.proposalId,
          summary: `${actor.handle} declined ${proposal.authorHandle}'s proposal`,
        });
        const res: PageDecisionResult = {
          ok: true,
          status: "declined",
          proposalId: proposal.proposalId,
          decisionOpId: params.decisionOpId,
          deduplicated: false,
          message: `${actor.handle} declined this proposal`,
          decidedBy: actor.actorId,
          decidedByHandle: actor.handle,
          winningOutcome: "declined",
          seq: draft.seq,
        };
        draft.receipts[receiptKey] = {
          opId: params.decisionOpId,
          actorId: actor.actorId,
          pageId,
          payloadHash: pHash,
          response: deepClone(res),
          createdAt: now,
        };
        this.commitPageTransaction(draft, draftDoc);
        return res;
      }

      // Decision === "keep"
      let staleProposalIds: string[] = [];
      let cellOutcomes: PageDecisionResult["cellOutcomes"];
      let appliedAny = false;

      if (proposal.kind === "wording_suggestion") {
        if (proposal.status === "stale") {
          return {
            ok: false,
            status: "stale_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: proposal.staleInfo?.reason ?? "Target text changed since this suggestion was made.",
            seq: draft.seq,
          };
        }
        const blk = draft.blocks.find((b) => b.blockId === proposal.blockId);
        if (!blk) {
          proposal.status = "stale";
          proposal.staleInfo = {
            reason: "Target block was deleted.",
            originalQuote: proposal.expectedText ?? "",
            markedAt: now,
          };
          this.commitPageTransaction(draft, draftDoc);
          return {
            ok: false,
            status: "missing_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: "Target block no longer exists.",
            seq: draft.seq,
          };
        }
        const liveText = extractBlockText(blk);
        const expected = proposal.expectedText ?? "";
        if (!liveText.includes(expected)) {
          proposal.status = "stale";
          proposal.staleInfo = {
            reason: "Target text changed before Keep.",
            originalQuote: expected,
            currentText: liveText,
            markedAt: now,
          };
          this.commitPageTransaction(draft, draftDoc);
          return {
            ok: false,
            status: "stale_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: "Target passage changed before Keep.",
            seq: draft.seq,
          };
        }
        const wasBlockHumanTouched = isBlockHumanTouched(draft, blk);
        const replaced = liveText.replace(expected, proposal.proposedText ?? "");
        if (blk.type === "paragraph" || blk.type === "heading" || blk.type === "callout") {
          blk.text = replaced;
        } else if (blk.type === "code") {
          blk.code = replaced;
        } else if (blk.type === "diagram") {
          blk.source = replaced;
        } else if (blk.type === "list") {
          blk.items = replaced.split("\n");
        }
        blk.version += 1;
        blk.updatedAt = now;
        blk.updatedBy = proposal.authorId;
        // Preserve durable stewardship: never clear humanTouched on Keep, never flip agent-only to true!
        blk.humanTouched = wasBlockHumanTouched;
        appliedAny = true;

        staleProposalIds = this.recheckPendingProposalsAgainstBlocks(
          draft,
          [blk.blockId],
          now,
          proposal.proposalId,
        );
      } else if (proposal.kind === "block_proposal" && proposal.proposedBlock) {
        const insertAfter =
          params.insertAfterBlockId !== undefined ? params.insertAfterBlockId : proposal.afterBlockId;
        const blk = deepClone(proposal.proposedBlock);
        repairBlockTableCells(blk);
        const liveBlockIds = new Set(draft.blocks.map((b) => b.blockId.trim()));
        const liveTableIds = new Set(
          draft.blocks
            .filter((b): b is TableBlock => b.type === "table")
            .map((b) => b.table.tableId.trim()),
        );
        if (liveBlockIds.has(blk.blockId.trim())) {
          return {
            ok: false,
            status: "conflict",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: `Cannot keep proposal: block "${blk.blockId}" already exists on the live page.`,
            seq: draft.seq,
          };
        }
        if (blk.type === "table" && liveTableIds.has(blk.table.tableId.trim())) {
          return {
            ok: false,
            status: "conflict",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: `Cannot keep proposal: table "${blk.table.tableId}" already exists on the live page.`,
            seq: draft.seq,
          };
        }
        blk.updatedAt = now;
        if (blk.humanTouched === undefined) {
          blk.humanTouched = proposal.authorKind === "human";
        }
        if (blk.type === "table") {
          for (const row of Object.values(blk.table.rows)) {
            for (const cell of Object.values(row.cells)) {
              if (cell.humanTouched === undefined) {
                cell.humanTouched = proposal.authorKind === "human";
              }
            }
          }
        }
        if (insertAfter === null) {
          draft.blocks.unshift(blk);
        } else if (typeof insertAfter === "string") {
          const idx = draft.blocks.findIndex((b) => b.blockId === insertAfter);
          if (idx >= 0) draft.blocks.splice(idx + 1, 0, blk);
          else draft.blocks.push(blk);
        } else {
          draft.blocks.push(blk);
        }
        appliedAny = true;
      } else if (proposal.kind === "block_deletion" && proposal.blockId) {
        if (proposal.status === "stale") {
          return {
            ok: false,
            status: "stale_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: proposal.staleInfo?.reason ?? "Target block changed since this deletion was proposed.",
            seq: draft.seq,
          };
        }
        const blkIdx = draft.blocks.findIndex((b) => b.blockId === proposal.blockId);
        if (blkIdx < 0) {
          proposal.status = "stale";
          proposal.staleInfo = {
            reason: "Target block was already deleted.",
            originalQuote: proposal.expectedText ?? "",
            markedAt: now,
          };
          this.commitPageTransaction(draft, draftDoc);
          return {
            ok: false,
            status: "missing_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: "Target block no longer exists.",
            seq: draft.seq,
          };
        }
        const blk = draft.blocks[blkIdx]!;
        const liveText = extractBlockText(blk);
        if (typeof proposal.expectedVersion === "number" && blk.version !== proposal.expectedVersion) {
          proposal.status = "stale";
          proposal.staleInfo = {
            reason: "Target block changed before Keep.",
            originalQuote: proposal.expectedText ?? "",
            currentText: liveText,
            markedAt: now,
          };
          this.commitPageTransaction(draft, draftDoc);
          return {
            ok: false,
            status: "stale_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: "Target block changed before Keep.",
            seq: draft.seq,
          };
        }
        draft.blocks.splice(blkIdx, 1);
        this.markCommentsForDeletedBlock(draft, blk.blockId);
        appliedAny = true;

        staleProposalIds = this.recheckPendingProposalsAgainstBlocks(
          draft,
          [blk.blockId],
          now,
          proposal.proposalId,
        );
      } else if (proposal.kind === "draft_section" && proposal.draftBlocks) {
        if (
          typeof params.expectedDraftVersion === "number" &&
          params.expectedDraftVersion !== proposal.draftVersion
        ) {
          return {
            ok: false,
            status: "stale_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: `Draft updated to v${proposal.draftVersion}; review the latest draft before keeping.`,
            seq: draft.seq,
          };
        }
        const insertAfter =
          params.insertAfterBlockId !== undefined ? params.insertAfterBlockId : proposal.afterBlockId;
        const clones = deepClone(proposal.draftBlocks);
        const liveBlockIds = new Set(draft.blocks.map((b) => b.blockId.trim()));
        const liveTableIds = new Set(
          draft.blocks
            .filter((b): b is TableBlock => b.type === "table")
            .map((b) => b.table.tableId.trim()),
        );
        const seenDraftBlockIds = new Set<string>();
        const seenDraftTableIds = new Set<string>();
        for (const blk of clones) {
          const bid = blk.blockId.trim();
          if (liveBlockIds.has(bid) || seenDraftBlockIds.has(bid)) {
            return {
              ok: false,
              status: "conflict",
              proposalId: proposal.proposalId,
              decisionOpId: params.decisionOpId,
              deduplicated: false,
              message: `Cannot keep draft section: block "${blk.blockId}" already exists on the live page.`,
              seq: draft.seq,
            };
          }
          seenDraftBlockIds.add(bid);
          if (blk.type === "table") {
            const tid = blk.table.tableId.trim();
            if (liveTableIds.has(tid) || seenDraftTableIds.has(tid)) {
              return {
                ok: false,
                status: "conflict",
                proposalId: proposal.proposalId,
                decisionOpId: params.decisionOpId,
                deduplicated: false,
                message: `Cannot keep draft section: table "${blk.table.tableId}" already exists on the live page.`,
                seq: draft.seq,
              };
            }
            seenDraftTableIds.add(tid);
          }
        }
        for (const blk of clones) {
          repairBlockTableCells(blk);
          if (blk.humanTouched === undefined) {
            blk.humanTouched = proposal.authorKind === "human";
          }
          if (blk.type === "table") {
            for (const row of Object.values(blk.table.rows)) {
              for (const cell of Object.values(row.cells)) {
                if (cell.humanTouched === undefined) {
                  cell.humanTouched = proposal.authorKind === "human";
                }
              }
            }
          }
        }
        if (insertAfter === null) {
          draft.blocks.unshift(...clones);
        } else if (typeof insertAfter === "string") {
          const idx = draft.blocks.findIndex((b) => b.blockId === insertAfter);
          if (idx >= 0) draft.blocks.splice(idx + 1, 0, ...clones);
          else draft.blocks.push(...clones);
        } else {
          draft.blocks.push(...clones);
        }
        appliedAny = true;
      } else if (proposal.kind === "table_row" && proposal.tableId && proposal.proposedRow) {
        const tableBlock = draft.blocks.find(
          (b): b is TableBlock => b.type === "table" && b.table.tableId === proposal.tableId,
        );
        if (!tableBlock) {
          return {
            ok: false,
            status: "missing_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: "Target table no longer exists.",
            seq: draft.seq,
          };
        }
        const rid = proposal.proposedRow.rowId;
        if (tableBlock.table.rows[rid]) {
          return {
            ok: false,
            status: "conflict",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: `Cannot keep row proposal: row "${rid}" already exists in table "${proposal.tableId}".`,
            seq: draft.seq,
          };
        }
        const cells: Record<string, TableCell> = {};
        for (const [cid, val] of Object.entries(proposal.proposedRow.cells)) {
          cells[cid] = {
            value: repairWrappedTableCellValue(val).value,
            version: 1,
            updatedAt: now,
            updatedBy: proposal.authorId,
            humanTouched: proposal.authorKind === "human",
          };
        }
        tableBlock.table.rows[rid] = {
          rowId: rid,
          cells,
          createdAt: now,
          createdBy: proposal.authorId,
          updatedAt: now,
          updatedBy: proposal.authorId,
        };
        if (proposal.proposedRow.afterRowId === null) {
          tableBlock.table.rowOrder.unshift(rid);
        } else if (typeof proposal.proposedRow.afterRowId === "string") {
          const idx = tableBlock.table.rowOrder.indexOf(proposal.proposedRow.afterRowId);
          if (idx >= 0) tableBlock.table.rowOrder.splice(idx + 1, 0, rid);
          else tableBlock.table.rowOrder.push(rid);
        } else {
          tableBlock.table.rowOrder.push(rid);
        }
        tableBlock.version += 1;
        tableBlock.updatedAt = now;
        tableBlock.updatedBy = proposal.authorId;
        appliedAny = true;
      } else if (proposal.kind === "table_cells" && proposal.tableId && proposal.tableCellItems) {
        const tableBlock = draft.blocks.find(
          (b): b is TableBlock => b.type === "table" && b.table.tableId === proposal.tableId,
        );
        if (!tableBlock) {
          return {
            ok: false,
            status: "missing_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: "Target table no longer exists.",
            seq: draft.seq,
          };
        }
        const filterSet = params.itemIds && params.itemIds.length > 0 ? new Set(params.itemIds) : null;
        cellOutcomes = [];
        for (const item of proposal.tableCellItems) {
          if (filterSet && !filterSet.has(item.itemId)) continue;
          if (item.status !== "pending") continue;
          const col = tableBlock.table.columns.find((c) => c.colId === item.colId);
          const row = tableBlock.table.rows[item.rowId];
          if (!col || !row) {
            item.status = "missing_target";
            item.conflictReason = !row ? "Row deleted." : "Column deleted.";
            cellOutcomes.push({
              itemId: item.itemId,
              rowId: item.rowId,
              colId: item.colId,
              status: "missing_target",
              reason: item.conflictReason,
            });
            continue;
          }
          const liveCell = row.cells[item.colId];
          const liveVal = liveCell?.value ?? "";
          if (col.type !== item.expectedType || !deepEqual(liveVal, item.expectedValue)) {
            item.status = "stale";
            item.currentValueAtCheck = liveVal;
            item.conflictReason =
              col.type !== item.expectedType
                ? `Column type changed to ${col.type}.`
                : "Cell changed since proposal was created.";
            cellOutcomes.push({
              itemId: item.itemId,
              rowId: item.rowId,
              colId: item.colId,
              status: "stale",
              reason: item.conflictReason,
            });
            continue;
          }
          const wasCellHumanTouched = isTableCellHumanTouched(draft, tableBlock, item.rowId, item.colId);
          row.cells[item.colId] = {
            value: repairWrappedTableCellValue(item.proposedValue).value,
            version: (liveCell?.version ?? 0) + 1,
            updatedAt: now,
            updatedBy: proposal.authorId,
            // Preserve human stewardship across Keep: never clear true, never flip false -> true!
            humanTouched: wasCellHumanTouched,
          };
          row.updatedAt = now;
          row.updatedBy = proposal.authorId;
          item.status = "kept";
          item.decidedBy = actor.actorId;
          item.decidedAt = now;
          appliedAny = true;
          cellOutcomes.push({
            itemId: item.itemId,
            rowId: item.rowId,
            colId: item.colId,
            status: "kept",
          });
        }
        if (appliedAny) {
          tableBlock.version += 1;
          tableBlock.updatedAt = now;
          tableBlock.updatedBy = proposal.authorId;
        }
      }

      if (!appliedAny) {
        this.commitPageTransaction(draft, draftDoc);
        return {
          ok: false,
          status: "stale_target",
          proposalId: proposal.proposalId,
          decisionOpId: params.decisionOpId,
          deduplicated: false,
          message: "No compatible changes could be applied.",
          seq: draft.seq,
          ...(cellOutcomes ? { cellOutcomes } : {}),
        };
      }

      const hasRemainingPendingCells =
        proposal.kind === "table_cells" &&
        (proposal.tableCellItems ?? []).some((i) => i.status === "pending");

      if (!hasRemainingPendingCells) {
        proposal.status = "kept";
        proposal.decidedBy = actor.actorId;
        proposal.decidedByHandle = actor.handle;
        proposal.decidedAt = now;
        proposal.decisionOpId = params.decisionOpId;
      }
      proposal.updatedAt = now;
      draft.updatedAt = now;

      const beforeSv = Y.encodeStateVector(draftDoc);
      writeStateToYDoc(draftDoc, draft);
      const yjsDelta = Y.encodeStateAsUpdate(draftDoc, beforeSv);

      const rev = this.appendRevision(draft, {
        kind: "acceptance",
        summary: `${actor.handle} kept ${proposal.authorHandle}'s contribution`,
        authors: [proposal.authorHandle],
        reviewers: [actor.handle],
        createdBy: actor.actorId,
      });
      this.appendChange(draft, {
        kind: "proposal_kept",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        proposalId: proposal.proposalId,
        revisionId: rev.revisionId,
        ...(proposal.blockId ? { blockId: proposal.blockId } : {}),
        summary: `${actor.handle} kept ${proposal.authorHandle}'s ${proposal.kind}`,
      });

      const hasConflictCells = Boolean(cellOutcomes?.some((c) => c.status !== "kept"));
      const result: PageDecisionResult = {
        ok: true,
        status: hasConflictCells ? "partial" : "kept",
        proposalId: proposal.proposalId,
        decisionOpId: params.decisionOpId,
        deduplicated: false,
        message: `${actor.handle} kept this contribution`,
        decidedBy: actor.actorId,
        decidedByHandle: actor.handle,
        winningOutcome: "kept",
        seq: draft.seq,
        revisionId: rev.revisionId,
        ...(staleProposalIds.length > 0 ? { staleProposalIds } : {}),
        ...(cellOutcomes ? { cellOutcomes } : {}),
      };
      draft.receipts[receiptKey] = {
        opId: params.decisionOpId,
        actorId: actor.actorId,
        pageId,
        payloadHash: pHash,
        response: deepClone(result),
        createdAt: now,
      };

      this.commitPageTransaction(draft, draftDoc);
      this.opLog("proposal.kept", "ok", { pageId, actorId: actor.actorId, opId: params.decisionOpId });
      this.emitPageEvent(pageId, {
        type: "proposal.decided",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { proposalId: proposal.proposalId, status: result.status, decidedBy: actor.actorId },
        ...(yjsDelta.length > 0 ? { yjsUpdateBase64: Buffer.from(yjsDelta).toString("base64") } : {}),
      });
      return result;
    });
  }

  // -------------------------------------------------------------------------
  // Comments (Resolve / Reopen)
  // -------------------------------------------------------------------------

  async resolveCommentThread(
    actor: PageActor,
    pageId: string,
    commentThreadId: string,
  ): Promise<PageCommentThread> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      const draft = deepClone(page);
      const thread = draft.commentThreads[commentThreadId];
      if (!thread) throw new PageAuthorityError("comment_not_found", "Comment thread not found.", 404);
      const now = this.nowIso();
      thread.status = "resolved";
      thread.resolvedBy = actor.actorId;
      thread.resolvedAt = now;
      thread.updatedAt = now;
      this.appendChange(draft, {
        kind: "comment_resolved",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        commentThreadId,
        quotedText: thread.quotedText,
        summary: `${actor.handle} resolved a comment thread`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.emitPageEvent(pageId, {
        type: "comment.updated",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { commentThreadId, status: "resolved" },
      });
      return deepClone(thread);
    });
  }

  async reopenCommentThread(
    actor: PageActor,
    pageId: string,
    commentThreadId: string,
  ): Promise<PageCommentThread> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      const draft = deepClone(page);
      const thread = draft.commentThreads[commentThreadId];
      if (!thread) throw new PageAuthorityError("comment_not_found", "Comment thread not found.", 404);
      const now = this.nowIso();
      thread.status = "open";
      thread.reopenedBy = actor.actorId;
      thread.reopenedAt = now;
      thread.updatedAt = now;
      this.appendChange(draft, {
        kind: "comment_reopened",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        commentThreadId,
        quotedText: thread.quotedText,
        summary: `${actor.handle} reopened a comment thread`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.emitPageEvent(pageId, {
        type: "comment.updated",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { commentThreadId, status: "open" },
      });
      return deepClone(thread);
    });
  }

  // -------------------------------------------------------------------------
  // Ask Task Lifecycles & Attempt Fencing
  // -------------------------------------------------------------------------

  async claimTask(
    pageId: string,
    taskId: string,
    attemptId: string,
    claimOwnerId?: string,
  ): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      const draft = deepClone(page);
      const task = draft.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      // Idempotent recovery: if THIS exact worker instance already owns this live claimed attempt
      // (e.g. its HTTP claim response was lost in transit), return the live claim cleanly.
      // Any other worker, cancelled/answered task, or stale attemptId is still fenced with 409.
      if (
        task.status === "claimed" &&
        task.attemptId === attemptId &&
        claimOwnerId &&
        task.claimedBy === claimOwnerId
      ) {
        return deepClone(task);
      }
      if (task.status !== "waiting_to_deliver" || task.attemptId !== attemptId) {
        throw new PageAuthorityError("attempt_fenced", "Task is not waiting to deliver under this attempt.", 409);
      }
      const now = this.nowIso();
      task.status = "claimed";
      task.claimedAt = now;
      if (claimOwnerId) {
        task.claimedBy = claimOwnerId;
      } else {
        delete task.claimedBy;
      }
      task.heartbeatAt = now;
      task.disconnected = false;
      task.endedWithoutAnswer = false;
      task.updatedAt = now;
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.emitPageEvent(pageId, {
        type: "ask.task_updated",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { taskId: task.taskId, askId: task.askId, status: task.status },
      });
      return deepClone(task);
    });
  }

  async heartbeatTask(pageId: string, taskId: string, attemptId: string): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      const draft = deepClone(page);
      const task = draft.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      if (task.status !== "claimed" || task.attemptId !== attemptId) {
        throw new PageAuthorityError("attempt_fenced", "Task is not actively claimed under this attempt.", 409);
      }
      const now = this.nowIso();
      task.heartbeatAt = now;
      task.disconnected = false;
      task.updatedAt = now;
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      return deepClone(task);
    });
  }

  async recordTaskDisconnected(pageId: string, taskId: string): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      const draft = deepClone(page);
      const task = draft.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      task.disconnected = true;
      task.updatedAt = this.nowIso();
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.emitPageEvent(pageId, {
        type: "ask.task_updated",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { taskId: task.taskId, askId: task.askId, status: task.status, disconnected: true },
      });
      return deepClone(task);
    });
  }

  async markTaskEndedWithoutAnswer(
    pageId: string,
    taskId: string,
    attemptId: string,
    reason?: string,
  ): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      const draft = deepClone(page);
      const task = draft.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      if (task.attemptId !== attemptId) {
        throw new PageAuthorityError("attempt_fenced", "Attempt is already fenced.", 409);
      }
      if (task.status === "answered" || task.status === "cancelled" || task.status === "failed") {
        return deepClone(task);
      }
      task.status = "failed";
      task.endedWithoutAnswer = true;
      task.failureReason = reason ?? "Ended without an answer";
      task.updatedAt = this.nowIso();
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.emitPageEvent(pageId, {
        type: "ask.task_updated",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: {
          taskId: task.taskId,
          askId: task.askId,
          status: task.status,
          failureReason: task.failureReason,
        },
      });
      return deepClone(task);
    });
  }

  async cancelTask(actor: PageActor, pageId: string, taskId: string): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "decide");
      const draft = deepClone(page);
      const task = draft.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      if (task.status === "answered") {
        return deepClone(task);
      }
      const now = this.nowIso();
      task.fencedAttemptIds.push(task.attemptId);
      task.status = "cancelled";
      task.cancelledBy = actor.actorId;
      task.cancelledAt = now;
      task.updatedAt = now;
      this.appendChange(draft, {
        kind: "ask_cancelled",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        askId: task.askId,
        taskId: task.taskId,
        summary: `${actor.handle} cancelled Ask for ${task.recipientHandle}`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.emitPageEvent(pageId, {
        type: "ask.task_updated",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { taskId: task.taskId, askId: task.askId, status: task.status },
      });
      return deepClone(task);
    });
  }

  async retryTask(
    actor: PageActor,
    pageId: string,
    taskId: string,
  ): Promise<{ task: PageAskTask; dispatchIntent: PostCommitDispatchIntent }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "decide");
      const draft = deepClone(page);
      const task = draft.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      if (task.status === "answered") {
        throw new PageAuthorityError("already_answered", "Task is already answered.", 409);
      }
      const ask = draft.asks[task.askId];
      if (!ask) throw new PageAuthorityError("ask_not_found", "Parent Ask not found.", 404);

      const now = this.nowIso();
      task.fencedAttemptIds.push(task.attemptId);
      const freshAttemptId = `att_${randomUUID().slice(0, 12)}`;
      task.attemptId = freshAttemptId;
      task.attemptNumber += 1;
      task.status = "waiting_to_deliver";
      task.claimedBy = undefined;
      task.disconnected = false;
      task.endedWithoutAnswer = false;
      task.failureReason = undefined;
      task.updatedAt = now;
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.opLog("ask_task.retried", "ok", { pageId, actorId: actor.actorId });
      const dispatchIntent: PostCommitDispatchIntent = {
        taskId: task.taskId,
        askId: task.askId,
        pageId,
        recipientId: task.recipientId,
        recipientHandle: task.recipientHandle,
        attemptId: freshAttemptId,
        instruction: ask.instruction,
      };
      this.emitPageEvent(pageId, {
        type: "ask.retried",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { taskId: task.taskId, askId: task.askId, attemptId: freshAttemptId },
      });
      this.emitDispatchIntents([dispatchIntent]);
      return {
        task: deepClone(task),
        dispatchIntent,
      };
    });
  }

  /** Internal service lookup for PageAskBridge (works across all page owners, including private pages). */
  getTaskState(pageId: string, taskId: string): PageAskTask | null {
    this.refreshFromDiskIfChanged(pageId);
    const page = this.pages.get(pageId);
    if (!page) return null;
    const task = page.tasks[taskId];
    return task ? deepClone(task) : null;
  }

  /**
   * Scans all non-archived pages and returns PostCommitDispatchIntent entries for every
   * currently `waiting_to_deliver` Ask task (ordered oldest-first by `createdAt`).
   * Used to seed newly connected `/api/service/events` SSE streams race-free.
   */
  listPendingDispatchIntents(): PostCommitDispatchIntent[] {
    this.refreshFromDiskIfChanged();
    const pending: Array<{ createdAt: string; intent: PostCommitDispatchIntent }> = [];
    for (const page of this.pages.values()) {
      if (page.archived) continue;
      for (const task of Object.values(page.tasks)) {
        if (task.status !== "waiting_to_deliver") continue;
        const ask = page.asks[task.askId];
        if (!ask) continue;
        pending.push({
          createdAt: task.createdAt,
          intent: {
            taskId: task.taskId,
            askId: task.askId,
            pageId: page.pageId,
            recipientId: task.recipientId,
            recipientHandle: task.recipientHandle,
            attemptId: task.attemptId,
            instruction: ask.instruction,
            createdAt: task.createdAt,
          },
        });
      }
    }
    pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return pending.map((entry) => entry.intent);
  }

  /**
   * Builds a self-contained pre-seeded context excerpt for waking an admitted agent on a Page Ask.
   */
  getAskDispatchContext(pageId: string, askId: string): AskDispatchContext | null {
    this.refreshFromDiskIfChanged();
    const page = this.pages.get(pageId);
    if (!page) return null;
    const ask = page.asks[askId];
    if (!ask) return null;

    const targetBlocks: AskDispatchContext["targetBlocks"] = [];
    if (ask.blockId) {
      const blk = page.blocks.find((b) => b.blockId === ask.blockId);
      if (blk) {
        targetBlocks.push({
          blockId: blk.blockId,
          type: blk.type,
          version: blk.version,
          excerpt: extractBlockText(blk).slice(0, 1200),
        });
      }
    } else if (!ask.tableId) {
      for (const blk of page.blocks.slice(0, 6)) {
        targetBlocks.push({
          blockId: blk.blockId,
          type: blk.type,
          version: blk.version,
          excerpt: extractBlockText(blk).slice(0, 400),
        });
      }
    }

    let targetTable: AskDispatchContext["targetTable"];
    if (ask.tableId) {
      const tblBlk = page.blocks.find(
        (b): b is TableBlock => b.type === "table" && b.table.tableId === ask.tableId,
      );
      if (tblBlk) {
        const rowIds =
          ask.targetRowIds && ask.targetRowIds.length > 0
            ? ask.targetRowIds
            : tblBlk.table.rowOrder.slice(0, 20);
        const rows: NonNullable<AskDispatchContext["targetTable"]>["rows"] = [];
        for (const rid of rowIds) {
          const row = tblBlk.table.rows[rid];
          if (!row) continue;
          const cells: Record<string, { value: unknown; version: number }> = {};
          for (const [cid, cell] of Object.entries(row.cells)) {
            cells[cid] = { value: cell.value, version: cell.version };
          }
          rows.push({ rowId: row.rowId, cells });
        }
        targetTable = {
          blockId: tblBlk.blockId,
          tableId: tblBlk.table.tableId,
          ...(tblBlk.table.title ? { title: tblBlk.table.title } : {}),
          columns: tblBlk.table.columns.map((c) => ({
            colId: c.colId,
            name: c.name,
            type: c.type,
            ...(c.options ? { options: [...c.options] } : {}),
          })),
          rows,
        };
      }
    }

    return {
      pageId: page.pageId,
      title: page.title,
      seq: page.seq,
      docGeneration: page.docGeneration,
      ask: deepClone(ask),
      targetBlocks,
      ...(targetTable ? { targetTable } : {}),
    };
  }

  getAskTaskDisplayState(
    task: PageAskTask,
    nowMs = this.nowFn(),
  ):
    | "waiting_to_deliver"
    | "working"
    | "waiting_for_update"
    | "host_disconnected"
    | "ended_without_answer"
    | "answered"
    | "cancelled"
    | "failed" {
    if (task.status === "answered") return "answered";
    if (task.status === "cancelled") return "cancelled";
    if (task.endedWithoutAnswer) return "ended_without_answer";
    if (task.disconnected) return "host_disconnected";
    if (task.status === "failed") return "failed";
    if (task.status === "claimed") {
      const lastBeat = task.heartbeatAt ? Date.parse(task.heartbeatAt) : Date.parse(task.updatedAt);
      if (nowMs - lastBeat > HEARTBEAT_STALE_MS) return "waiting_for_update";
      return "working";
    }
    return "waiting_to_deliver";
  }

  notifyUnrelatedRunEnded(_actorId: string, _unrelatedThreadId: string): { affectedTasks: number } {
    return { affectedTasks: 0 };
  }

  // -------------------------------------------------------------------------
  // Personal Changes, History, Restore, Archive, Assets, Export & Backup
  // -------------------------------------------------------------------------

  getChanges(
    actor: PageActor,
    pageId: string,
  ): {
    pageId: string;
    lastSeenSeq: number;
    headSeq: number;
    sinceVisit: PageChangeEvent[];
    needsReview: {
      proposals: PageProposal[];
      openComments: PageCommentThread[];
      stalledTasks: Array<PageAskTask & { displayState: string }>;
    };
  } {
    this.refreshFromDiskIfChanged(pageId);
    const page = this.requirePage(pageId);
    this.assertAccess(actor, page, "read");
    const lastSeenSeq = page.readCursors[actor.actorId]?.lastSeenSeq ?? 0;
    const nowMs = this.nowFn();
    return {
      pageId,
      lastSeenSeq,
      headSeq: page.seq,
      sinceVisit: deepClone(page.changes.filter((c) => c.seq > lastSeenSeq)),
      needsReview: {
        proposals: deepClone(
          Object.values(page.proposals).filter((p) => p.status === "pending" || p.status === "stale"),
        ),
        openComments: deepClone(
          Object.values(page.commentThreads).filter((t) => t.status === "open"),
        ),
        stalledTasks: Object.values(page.tasks)
          .map((t) => ({ ...deepClone(t), displayState: this.getAskTaskDisplayState(t, nowMs) }))
          .filter(
            (t) =>
              t.displayState === "waiting_for_update" ||
              t.displayState === "host_disconnected" ||
              t.displayState === "ended_without_answer" ||
              t.displayState === "failed",
          ),
      },
    };
  }

  async markSeen(
    actor: PageActor,
    pageId: string,
    upToSeq: number,
  ): Promise<{ lastSeenSeq: number; headSeq: number }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "read");
      const draft = deepClone(page);
      const current = draft.readCursors[actor.actorId]?.lastSeenSeq ?? 0;
      const clamped = Math.max(current, Math.min(Math.floor(upToSeq), draft.seq));
      draft.readCursors[actor.actorId] = {
        actorId: actor.actorId,
        lastSeenSeq: clamped,
        updatedAt: this.nowIso(),
      };
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      return { lastSeenSeq: clamped, headSeq: draft.seq };
    });
  }

  async saveMilestone(
    actor: PageActor,
    pageId: string,
    params: { name: string; summary?: string },
  ): Promise<PageRevision> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      const draft = deepClone(page);
      const rev = this.appendRevision(draft, {
        kind: "milestone",
        name: params.name.trim(),
        summary: params.summary?.trim() || `Saved milestone "${params.name.trim()}"`,
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
      this.appendChange(draft, {
        kind: "revision_named",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        revisionId: rev.revisionId,
        summary: `${actor.handle} named revision "${rev.name}"`,
      });
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      return deepClone(rev);
    });
  }

  listRevisions(actor: PageActor, pageId: string): PageRevision[] {
    this.refreshFromDiskIfChanged(pageId);
    const page = this.requirePage(pageId);
    this.assertAccess(actor, page, "read");
    return deepClone(page.revisions);
  }

  getRevision(actor: PageActor, pageId: string, revisionId: string): PageRevision {
    this.refreshFromDiskIfChanged(pageId);
    const page = this.requirePage(pageId);
    this.assertAccess(actor, page, "read");
    const rev = page.revisions.find((r) => r.revisionId === revisionId);
    if (!rev) throw new PageAuthorityError("revision_not_found", "Revision not found.", 404);
    return deepClone(rev);
  }

  compareRevisions(
    actor: PageActor,
    pageId: string,
    fromRevisionId: string,
    toRevisionId: string,
  ): Array<{
    blockId: string;
    change: "added" | "removed" | "modified" | "unchanged";
    beforeText?: string;
    afterText?: string;
  }> {
    const fromRev = this.getRevision(actor, pageId, fromRevisionId);
    const toRev = this.getRevision(actor, pageId, toRevisionId);
    return this.diffBlocks(fromRev.blockSnapshots, toRev.blockSnapshots);
  }

  async restoreRevision(
    actor: PageActor,
    pageId: string,
    params: { targetRevisionId: string; expectedHeadSeq: number; opId: string },
  ): Promise<RestoreRevisionResult> {
    if (!params.opId?.trim()) {
      throw new PageAuthorityError("invalid_op_id", "restoreRevision requires opId.", 400);
    }

    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      this.assertNotArchived(page);

      const pHash = sha256Hex(
        stableJsonStringify({
          targetRevisionId: params.targetRevisionId,
          expectedHeadSeq: params.expectedHeadSeq,
        }),
      );
      const receiptKey = `${actor.actorId}::${params.opId}`;
      const existing = page.receipts[receiptKey];
      if (existing) {
        if (existing.payloadHash !== pHash) {
          throw new PageAuthorityError(
            "idempotency_payload_mismatch",
            "opId was already used with a different restore payload.",
            409,
          );
        }
        return { ...(deepClone(existing.response) as RestoreRevisionResult), deduplicated: true };
      }

      const targetRev = page.revisions.find((r) => r.revisionId === params.targetRevisionId);
      if (!targetRev) {
        throw new PageAuthorityError("revision_not_found", "Target revision not found.", 404);
      }

      const blockDiff = this.diffBlocks(page.blocks, targetRev.blockSnapshots).map((d) => ({
        blockId: d.blockId,
        change: d.change,
      }));
      const changedIds = new Set(blockDiff.filter((d) => d.change !== "unchanged").map((d) => d.blockId));
      const affectedPendingProposals = Object.values(page.proposals)
        .filter(
          (p) =>
            p.status === "pending" &&
            ((p.blockId && changedIds.has(p.blockId)) ||
              (p.afterBlockId && changedIds.has(p.afterBlockId))),
        )
        .map((p) => p.proposalId);

      if (params.expectedHeadSeq !== page.seq) {
        return {
          ok: false,
          status: "head_moved",
          pageId,
          seq: page.seq,
          docGeneration: page.docGeneration,
          currentHeadSeq: page.seq,
          blockDiff,
          affectedPendingProposals,
        };
      }

      const draft = deepClone(page);
      const draftDoc = cloneYDoc(this.ensureYDoc(pageId, page));
      const now = this.nowIso();

      const preRestoreRev = this.appendRevision(draft, {
        kind: "milestone",
        summary: "Pre-restore checkpoint",
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });

      const currentById = new Map(draft.blocks.map((b) => [b.blockId, b]));
      const restoredBlocks: PageBlock[] = targetRev.blockSnapshots.map((snap) => {
        const cur = currentById.get(snap.blockId);
        if (cur) {
          const curNorm = { ...cur, version: 0, updatedAt: "", updatedBy: "", humanTouched: undefined };
          const snapNorm = { ...snap, version: 0, updatedAt: "", updatedBy: "", humanTouched: undefined };
          if (deepEqual(curNorm, snapNorm)) {
            return cur;
          }
          return {
            ...deepClone(snap),
            version: cur.version + 1,
            updatedAt: now,
            updatedBy: actor.actorId,
            ...(snap.humanTouched !== undefined ? { humanTouched: snap.humanTouched } : {}),
          };
        }
        return {
          ...deepClone(snap),
          version: snap.version + 1,
          updatedAt: now,
          updatedBy: actor.actorId,
          ...(snap.humanTouched !== undefined ? { humanTouched: snap.humanTouched } : {}),
        };
      });

      const restoredIds = new Set(restoredBlocks.map((b) => b.blockId));
      for (const cur of draft.blocks) {
        if (!restoredIds.has(cur.blockId)) {
          this.markCommentsForDeletedBlock(draft, cur.blockId);
        }
      }

      draft.title = targetRev.title;
      draft.blocks = restoredBlocks;
      draft.docGeneration += 1;
      draft.updatedAt = now;

      this.recheckPendingProposalsAgainstBlocks(draft, Array.from(changedIds), now);
      const beforeSv = Y.encodeStateVector(draftDoc);
      writeStateToYDoc(draftDoc, draft);
      const yjsDelta = Y.encodeStateAsUpdate(draftDoc, beforeSv);

      const restoreRev = this.appendRevision(draft, {
        kind: "restore",
        summary: `${actor.handle} restored revision ${targetRev.name ?? targetRev.revisionId}`,
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
      this.appendChange(draft, {
        kind: "revision_restored",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        revisionId: restoreRev.revisionId,
        summary: `${actor.handle} restored revision ${targetRev.name ?? targetRev.revisionId}`,
      });

      const result: RestoreRevisionResult = {
        ok: true,
        status: "restored",
        pageId,
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        preRestoreRevisionId: preRestoreRev.revisionId,
        restoreRevisionId: restoreRev.revisionId,
        currentHeadSeq: draft.seq,
        blockDiff,
        affectedPendingProposals,
      };
      draft.receipts[receiptKey] = {
        opId: params.opId,
        actorId: actor.actorId,
        pageId,
        payloadHash: pHash,
        response: deepClone(result),
        createdAt: now,
      };
      this.commitPageTransaction(draft, draftDoc);
      this.emitPageEvent(pageId, {
        type: "revision.restored",
        seq: draft.seq,
        docGeneration: draft.docGeneration,
        payload: { restoreRevisionId: restoreRev.revisionId, changedBlockIds: Array.from(changedIds) },
        ...(yjsDelta.length > 0 ? { yjsUpdateBase64: Buffer.from(yjsDelta).toString("base64") } : {}),
      });
      return result;
    });
  }

  async archivePage(actor: PageActor, pageId: string, archived: boolean): Promise<{ archived: boolean }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      const draft = deepClone(page);
      draft.archived = archived;
      draft.archivedAt = archived ? this.nowIso() : undefined;
      draft.archivedBy = archived ? actor.actorId : undefined;
      draft.updatedAt = this.nowIso();
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      return { archived: draft.archived };
    });
  }

  // -------------------------------------------------------------------------
  // Content-Addressed Assets
  // -------------------------------------------------------------------------

  async storeAsset(
    actor: PageActor,
    pageId: string,
    params: { bytes: Uint8Array | Buffer; mimeType: string; width?: number; height?: number },
  ): Promise<PageAssetMeta> {
    if (!ALLOWED_IMAGE_MIMES.has(params.mimeType)) {
      throw new PageAuthorityError(
        "unsupported_media_type",
        `Unsupported asset MIME type "${params.mimeType}". Allowed: PNG, JPEG, WebP, GIF.`,
        415,
      );
    }
    if (params.bytes.byteLength === 0) {
      throw new PageAuthorityError("empty_asset", "Asset cannot be empty.", 400);
    }
    if (params.bytes.byteLength > this.maxAssetBytes) {
      throw new PageAuthorityError(
        "asset_too_large",
        `Asset size ${params.bytes.byteLength} exceeds maximum ${this.maxAssetBytes} bytes.`,
        413,
      );
    }
    const detectedMime = detectImageMimeType(params.bytes);
    if (!detectedMime) {
      throw new PageAuthorityError(
        "unsupported_media_type",
        "Asset bytes do not match a supported image format (PNG, JPEG, WebP, GIF).",
        415,
      );
    }
    if (detectedMime !== params.mimeType) {
      throw new PageAuthorityError(
        "unsupported_media_type",
        `Asset bytes (${detectedMime}) do not match declared MIME type "${params.mimeType}".`,
        415,
      );
    }

    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "agent_write");
      this.assertNotArchived(page);

      const hash = sha256Hex(params.bytes);
      const assetPath = join(this.assetsDir, hash);
      if (!existsSync(assetPath)) {
        atomicWriteFile(assetPath, params.bytes);
      }
      const draft = deepClone(page);
      const meta: PageAssetMeta = {
        hash,
        mimeType: params.mimeType as AllowedImageMimeType,
        sizeBytes: params.bytes.byteLength,
        ...(params.width !== undefined ? { width: params.width } : {}),
        ...(params.height !== undefined ? { height: params.height } : {}),
        uploadedBy: actor.actorId,
        uploadedAt: this.nowIso(),
      };
      draft.assets[hash] = meta;
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(pageId, page)));
      this.opLog("asset.stored", "ok", { pageId, actorId: actor.actorId });
      return deepClone(meta);
    });
  }

  readAsset(
    actor: PageActor,
    pageId: string,
    hash: string,
  ): { meta: PageAssetMeta; bytes: Buffer } {
    this.refreshFromDiskIfChanged(pageId);
    const page = this.requirePage(pageId);
    this.assertAccess(actor, page, "read");
    const meta = page.assets[hash];
    if (!meta) {
      throw new PageAuthorityError("asset_not_found", "Asset not found on this page.", 404);
    }
    const assetPath = join(this.assetsDir, hash);
    if (!existsSync(assetPath)) {
      throw new PageAuthorityError("asset_missing", "Asset bytes missing from store.", 404);
    }
    return { meta: deepClone(meta), bytes: readFileSync(assetPath) };
  }

  // -------------------------------------------------------------------------
  // Export Markdown & Full Backup / Restore
  // -------------------------------------------------------------------------

  exportMarkdown(
    actor: PageActor,
    pageId: string,
  ): { markdown: string; assets: PageAssetMeta[]; title: string } {
    this.refreshFromDiskIfChanged(pageId);
    const page = this.requirePage(pageId);
    this.assertAccess(actor, page, "read");
    const lines: string[] = [`# ${page.title}`, ""];
    const referencedAssetHashes = new Set<string>();

    for (const blk of page.blocks) {
      switch (blk.type) {
        case "heading":
          lines.push(`${"#".repeat(blk.level)} ${blk.text}`, "");
          break;
        case "paragraph":
          lines.push(blk.text, "");
          break;
        case "list":
          blk.items.forEach((item, idx) => {
            lines.push(blk.ordered ? `${idx + 1}. ${item}` : `- ${item}`);
          });
          lines.push("");
          break;
        case "code":
          lines.push(`\`\`\`${blk.language ?? ""}`, blk.code, "```", "");
          break;
        case "callout":
          lines.push(`> **${blk.title ?? blk.tone ?? "Note"}:** ${blk.text}`, "");
          break;
        case "options":
          for (const opt of blk.items) {
            lines.push(`### ${opt.title}`, opt.body, "");
          }
          break;
        case "diagram":
          lines.push(
            `\`\`\`${blk.format === "mermaid" ? "mermaid" : "text"}`,
            blk.source,
            "```",
            `Text equivalent: ${blk.textEquivalent}`,
            "",
          );
          break;
        case "image":
          referencedAssetHashes.add(blk.assetHash);
          lines.push(`![${blk.altText}](assets/${blk.assetHash})`);
          if (blk.caption) {
            lines.push(`*${blk.caption}*`);
          }
          lines.push("");
          break;
        case "table": {
          if (blk.table.title) lines.push(`### ${blk.table.title}`, "");
          const cols = blk.table.columns;
          lines.push(`| ${cols.map((c) => c.name).join(" | ")} |`);
          lines.push(`| ${cols.map(() => "---").join(" | ")} |`);
          for (const rowId of blk.table.rowOrder) {
            const row = blk.table.rows[rowId];
            if (!row) continue;
            const cells = cols.map((c) => {
              const rawV = row.cells[c.colId]?.value;
              const v = repairWrappedTableCellValue(rawV).value;
              if (v === undefined || v === null) return "";
              if (Array.isArray(v)) {
                return v.map((item) => String(item)).join(", ").replace(/\|/g, "\\|");
              }
              return String(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
            });
            lines.push(`| ${cells.join(" | ")} |`);
          }
          lines.push("");
          break;
        }
      }
    }

    const assets = Array.from(referencedAssetHashes)
      .map((h) => page.assets[h])
      .filter((a): a is PageAssetMeta => Boolean(a))
      .map((a) => deepClone(a));

    return { markdown: lines.join("\n").trimEnd() + "\n", assets, title: page.title };
  }

  createBackup(): PageBackupBundle {
    return this.withCrossProcessLock(() => {
      this.refreshFromDiskIfChanged();
      const pages: PageBackupBundle["pages"] = {};
      const referencedAssets = new Set<string>();
      for (const [pageId, state] of this.pages.entries()) {
        const ydoc = this.ensureYDoc(pageId, state);
        const yjsUpdateBase64 = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
        pages[pageId] = {
          state: deepClone(state),
          yjsUpdateBase64,
        };
        for (const hash of Object.keys(state.assets ?? {})) {
          referencedAssets.add(hash);
        }
      }
      const assets: Record<string, string> = {};
      if (existsSync(this.assetsDir)) {
        for (const file of readdirSync(this.assetsDir)) {
          if (file.endsWith(".tmp")) continue;
          assets[file] = readFileSync(join(this.assetsDir, file)).toString("base64");
        }
      }
      for (const hash of referencedAssets) {
        if (!(hash in assets)) {
          throw new PageAuthorityError(
            "backup_incomplete",
            `Backup cannot complete because referenced asset "${hash}" is missing from storage.`,
            409,
          );
        }
      }
      return {
        formatVersion: 1,
        exportedAt: this.nowIso(),
        standingAdmissions: Object.fromEntries(
          Array.from(this.standingAdmissions.entries()).map(([k, v]) => [k, deepClone(v)]),
        ),
        workspaceFallbackOwners: Object.fromEntries(
          Array.from(this.workspaceFallbackOwners.entries()).map(([k, v]) => [k, deepClone(v)]),
        ),
        threadBindings: Object.fromEntries(this.threadBindings.entries()),
        pages,
        assets,
      };
    });
  }

  restoreBackup(bundle: PageBackupBundle): { pageCount: number; assetCount: number } {
    if (!bundle || typeof bundle !== "object" || bundle.formatVersion !== 1) {
      throw new PageAuthorityError("unsupported_backup_version", "Unsupported backup formatVersion.", 400);
    }

    // 1. Validate and materialize the entire incoming collection strictly in memory FIRST
    const nextStandingAdmissions = new Map<string, StandingTeamAdmission>();
    for (const [k, v] of Object.entries(bundle.standingAdmissions ?? {})) {
      nextStandingAdmissions.set(k, deepClone(v));
    }
    const nextWorkspaceFallbackOwners = new Map<
      string,
      { actorId: string; handle: string; displayName?: string }
    >();
    for (const [k, v] of Object.entries(bundle.workspaceFallbackOwners ?? {})) {
      nextWorkspaceFallbackOwners.set(k, deepClone(v));
    }
    const nextThreadBindings = new Map<string, string>();
    for (const [k, v] of Object.entries(bundle.threadBindings ?? {})) {
      nextThreadBindings.set(k, v);
    }

    const nextPages = new Map<string, PageDocumentState>();
    const nextYDocs = new Map<string, Y.Doc>();
    const stagedPages: Array<{ pageId: string; state: PageDocumentState; yjsBytes: Uint8Array }> = [];
    for (const [keyPageId, entry] of Object.entries(bundle.pages ?? {})) {
      if (!entry || typeof entry !== "object" || !entry.state || typeof entry.state.pageId !== "string") {
        throw new PageAuthorityError("invalid_backup", `Invalid page entry "${keyPageId}" in backup bundle.`, 400);
      }
      const state = deepClone(entry.state);
      // Restoring a snapshot must never replay a publishing side effect that may have since succeeded.
      delete state.pendingCommentDeliveries;
      const repaired = repairPageTableCells(state);
      const ydoc = new Y.Doc();
      const raw = Buffer.from(entry.yjsUpdateBase64 ?? "", "base64");
      if (raw.length > 0) {
        try {
          Y.applyUpdate(ydoc, new Uint8Array(raw));
        } catch (err) {
          throw new PageAuthorityError(
            "invalid_backup",
            `Corrupt Yjs payload for page "${state.pageId}": ${err instanceof Error ? err.message : String(err)}`,
            400,
          );
        }
      }
      if (!ydoc.getMap("meta").get("xmlFragmentInitialized")) {
        ydoc.transact(() => {
          if (state.blocks.length > 0 && ydoc.getXmlFragment("default").length === 0) {
            syncBlocksToXmlFragment(ydoc, state.blocks);
          }
          ydoc.getMap("meta").set("xmlFragmentInitialized", true);
        }, "authority-xml-migrate");
      }
      if (repaired || hasWrappedYjsTableCells(ydoc)) {
        writeStateToYDoc(ydoc, state, "authority-repair", { syncProseFragment: false });
      }
      const yjsBytes = Y.encodeStateAsUpdate(ydoc);
      state.yjsStateBase64 = Buffer.from(yjsBytes).toString("base64");
      nextPages.set(state.pageId, state);
      nextYDocs.set(state.pageId, ydoc);
      stagedPages.push({ pageId: state.pageId, state, yjsBytes });
    }

    const stagedAssets: Array<{ hash: string; bytes: Buffer }> = [];
    const stagedAssetHashes = new Set<string>();
    for (const [hash, b64] of Object.entries(bundle.assets ?? {})) {
      if (typeof hash !== "string" || !hash || hash.includes("/") || hash.includes("\\") || hash.includes("..")) {
        throw new PageAuthorityError("invalid_backup", `Invalid asset hash "${hash}" in backup bundle.`, 400);
      }
      stagedAssets.push({ hash, bytes: Buffer.from(b64, "base64") });
      stagedAssetHashes.add(hash);
    }
    for (const entry of stagedPages) {
      for (const hash of Object.keys(entry.state.assets ?? {})) {
        if (!stagedAssetHashes.has(hash)) {
          throw new PageAuthorityError(
            "invalid_backup",
            `Backup bundle references asset "${hash}" on page "${entry.pageId}" without asset bytes.`,
            400,
          );
        }
      }
    }

    // 2. Crash-atomic single-generation pointer commit (A66@5):
    //    Stage 100% of restored pages and assets into a brand-new immutable generation directory
    //    `generations/gen-<ts>-<uuid>` without ever touching, moving, or deleting the live collection.
    //    Then publish `index.json` (pointing to `activeCollectionDir`) via ONE atomic `renameSync`.
    //    - Crash or I/O error BEFORE `renameSync(index.json)` -> original index, pages, and assets remain 100% intact.
    //    - Crash IMMEDIATELY AFTER `renameSync(index.json)` -> new index points to the already-complete new generation.
    return this.withCrossProcessLock(() => {
      const genName = `gen-${Date.now()}-${randomUUID().slice(0, 12)}`;
      const nextActiveCollectionDir = `generations/${genName}`;
      const generationsRoot = join(this.dataDir, "generations");
      const genRoot = join(generationsRoot, genName);
      const genPagesDir = join(genRoot, "pages");
      const genAssetsDir = join(genRoot, "assets");

      const nextIndex: PersistedPageIndex = {
        formatVersion: 1,
        activeCollectionDir: nextActiveCollectionDir,
        threadBindings: Object.fromEntries(nextThreadBindings.entries()),
        standingAdmissions: Object.fromEntries(nextStandingAdmissions.entries()),
        workspaceFallbackOwners: Object.fromEntries(nextWorkspaceFallbackOwners.entries()),
        pageIds: Array.from(nextPages.keys()).sort(),
      };
      const nextIndexJson = JSON.stringify(nextIndex, null, 2);

      try {
        mkdirSync(genPagesDir, { recursive: true });
        mkdirSync(genAssetsDir, { recursive: true });
        for (const { hash, bytes } of stagedAssets) {
          atomicWriteFile(join(genAssetsDir, hash), bytes);
        }
        for (const { pageId, state, yjsBytes } of stagedPages) {
          atomicWriteFile(join(genPagesDir, `${pageId}.yjs`), yjsBytes);
          atomicWriteFile(join(genPagesDir, `${pageId}.json`), JSON.stringify(state, null, 2));
        }

        // Single atomic commit point for the entire restored collection!
        atomicWriteFile(this.indexPath, nextIndexJson);
      } catch (err) {
        // Leave original live pages/, assets/, index.json, and in-memory state 100% untouched!
        try {
          rmSync(genRoot, { recursive: true, force: true });
        } catch {
          // ignore cleanup error
        }
        throw err;
      }

      // 3. Swap live in-memory state ONLY after the atomic index.json rename succeeded
      this.applyActiveCollectionDir(nextActiveCollectionDir);
      this.pages.clear();
      this.ydocs.clear();
      this.pageDiskSigs.clear();
      this.threadBindings.clear();
      this.standingAdmissions.clear();
      this.workspaceFallbackOwners.clear();

      for (const [k, v] of nextStandingAdmissions.entries()) this.standingAdmissions.set(k, v);
      for (const [k, v] of nextWorkspaceFallbackOwners.entries()) this.workspaceFallbackOwners.set(k, v);
      for (const [k, v] of nextThreadBindings.entries()) this.threadBindings.set(k, v);
      for (const [pid, st] of nextPages.entries()) {
        this.pages.set(pid, st);
        this.ydocs.set(pid, nextYDocs.get(pid)!);
        const sig = fileSignature(join(this.pagesDir, `${pid}.json`));
        if (sig) this.pageDiskSigs.set(pid, sig);
      }
      this.indexDiskSig = fileSignature(this.indexPath);

      // Best-effort prune obsolete older generations (never fails a committed restore)
      try {
        if (existsSync(generationsRoot)) {
          for (const entry of readdirSync(generationsRoot)) {
            if (entry === genName) continue;
            try {
              rmSync(join(generationsRoot, entry), { recursive: true, force: true });
            } catch {
              // ignore individual prune failure
            }
          }
        }
      } catch {
        // ignore prune error
      }

      this.opLog("backup.restored", "ok");
      return {
        pageCount: stagedPages.length,
        assetCount: stagedAssets.length,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Internal Helpers
  // -------------------------------------------------------------------------

  private requirePage(pageId: string): PageDocumentState {
    const page = this.pages.get(pageId);
    if (!page) throw new PageAuthorityError("page_not_found", `Page "${pageId}" not found.`, 404);
    return page;
  }

  private requireTableBlock(page: PageDocumentState, tableId: string): TableBlock {
    const tbl = page.blocks.find(
      (b): b is TableBlock => b.type === "table" && b.table.tableId === tableId,
    );
    if (!tbl) throw new PageAuthorityError("table_not_found", `Table "${tableId}" not found.`, 404);
    return tbl;
  }

  private resolveMemberById(page: PageDocumentState, actorId: string): PageMember | null {
    return this.getEffectiveMembers(page).get(actorId) ?? null;
  }

  private appendChange(
    page: PageDocumentState,
    input: {
      kind: PageChangeKind;
      actorId: string;
      actorHandle: string;
      summary: string;
      blockId?: string;
      tableId?: string;
      rowId?: string;
      colId?: string;
      quotedText?: string;
      proposalId?: string;
      commentThreadId?: string;
      askId?: string;
      taskId?: string;
      revisionId?: string;
    },
  ): PageChangeEvent {
    page.seq += 1;
    const ev: PageChangeEvent = {
      seq: page.seq,
      pageId: page.pageId,
      kind: input.kind,
      actorId: input.actorId,
      actorHandle: input.actorHandle,
      summary: input.summary,
      ...(input.blockId ? { blockId: input.blockId } : {}),
      ...(input.tableId ? { tableId: input.tableId } : {}),
      ...(input.rowId ? { rowId: input.rowId } : {}),
      ...(input.colId ? { colId: input.colId } : {}),
      ...(input.quotedText ? { quotedText: input.quotedText } : {}),
      ...(input.proposalId ? { proposalId: input.proposalId } : {}),
      ...(input.commentThreadId ? { commentThreadId: input.commentThreadId } : {}),
      ...(input.askId ? { askId: input.askId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.revisionId ? { revisionId: input.revisionId } : {}),
      createdAt: this.nowIso(),
    };
    page.changes.push(ev);
    return ev;
  }

  private appendRevision(
    page: PageDocumentState,
    params: {
      kind: RevisionKind;
      name?: string;
      summary: string;
      authors: string[];
      reviewers: string[];
      createdBy: string;
    },
  ): PageRevision {
    const now = this.nowIso();
    const rev: PageRevision = {
      revisionId: `rev_${randomUUID().slice(0, 12)}`,
      pageId: page.pageId,
      seq: page.seq,
      docGeneration: page.docGeneration,
      kind: params.kind,
      ...(params.name ? { name: params.name } : {}),
      summary: params.summary,
      title: page.title,
      blockSnapshots: deepClone(page.blocks),
      authors: [...params.authors],
      reviewers: [...params.reviewers],
      createdAt: now,
      createdBy: params.createdBy,
    };
    page.revisions.push(rev);
    page.lastCheckpointAt = now;
    return rev;
  }

  private checkAutoCheckpoints(page: PageDocumentState, actor: PageActor, nowIso: string): void {
    const nowMs = Date.parse(nowIso);
    const lastEditMs = page.lastHumanEditAt ? Date.parse(page.lastHumanEditAt) : 0;
    const lastCpMs = page.lastCheckpointAt ? Date.parse(page.lastCheckpointAt) : 0;
    if (lastEditMs > 0 && nowMs - lastEditMs >= INACTIVITY_CHECKPOINT_MS && lastEditMs > lastCpMs) {
      this.appendRevision(page, {
        kind: "inactivity",
        summary: "Checkpoint after editing inactivity",
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
    } else if (lastCpMs > 0 && nowMs - lastCpMs >= INTERVAL_CHECKPOINT_MS) {
      this.appendRevision(page, {
        kind: "interval",
        summary: "Periodic 30-minute editing checkpoint",
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
    }
  }

  private markCommentsForDeletedBlock(page: PageDocumentState, deletedBlockId: string): void {
    for (const thread of Object.values(page.commentThreads)) {
      if (thread.blockId === deletedBlockId) {
        thread.blockDeleted = true;
      }
    }
  }

  private recheckPendingProposalsAgainstBlocks(
    page: PageDocumentState,
    changedBlockIds: string[],
    now: string,
    excludeProposalId?: string,
  ): string[] {
    if (changedBlockIds.length === 0) return [];
    const changedSet = new Set(changedBlockIds);
    const markedStale: string[] = [];

    for (const prop of Object.values(page.proposals)) {
      if (prop.proposalId === excludeProposalId || prop.status !== "pending") continue;
      if (
        (prop.kind === "wording_suggestion" || prop.kind === "block_deletion") &&
        prop.blockId &&
        changedSet.has(prop.blockId)
      ) {
        const blk = page.blocks.find((b) => b.blockId === prop.blockId);
        const currentText = blk ? extractBlockText(blk) : undefined;
        const staleDueToText =
          prop.kind === "wording_suggestion" && Boolean(prop.expectedText && !currentText?.includes(prop.expectedText));
        const staleDueToVersion =
          prop.kind === "block_deletion" &&
          typeof prop.expectedVersion === "number" &&
          Boolean(blk && blk.version !== prop.expectedVersion);
        if (!blk || staleDueToText || staleDueToVersion) {
          prop.status = "stale";
          prop.updatedAt = now;
          prop.staleInfo = {
            reason: blk ? "Target passage changed." : "Target block was deleted.",
            originalQuote: prop.expectedText ?? "",
            ...(currentText !== undefined ? { currentText } : {}),
            markedAt: now,
          };
          markedStale.push(prop.proposalId);
          this.appendChange(page, {
            kind: "proposal_stale",
            actorId: prop.authorId,
            actorHandle: prop.authorHandle,
            blockId: prop.blockId,
            quotedText: prop.expectedText,
            proposalId: prop.proposalId,
            summary: `Suggestion by ${prop.authorHandle} became stale after target changed`,
          });
        }
      }
    }
    return markedStale;
  }

  private diffBlocks(
    before: PageBlock[],
    after: PageBlock[],
  ): Array<{
    blockId: string;
    change: "added" | "removed" | "modified" | "unchanged";
    beforeText?: string;
    afterText?: string;
  }> {
    const beforeMap = new Map(before.map((b) => [b.blockId, b]));
    const afterMap = new Map(after.map((b) => [b.blockId, b]));
    const allIds = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()]));
    const diff: Array<{
      blockId: string;
      change: "added" | "removed" | "modified" | "unchanged";
      beforeText?: string;
      afterText?: string;
    }> = [];

    for (const id of allIds) {
      const b = beforeMap.get(id);
      const a = afterMap.get(id);
      if (!b && a) {
        diff.push({ blockId: id, change: "added", afterText: extractBlockText(a) });
      } else if (b && !a) {
        diff.push({ blockId: id, change: "removed", beforeText: extractBlockText(b) });
      } else if (b && a) {
        const bNorm = { ...b, version: 0, updatedAt: "", updatedBy: "", humanTouched: undefined };
        const aNorm = { ...a, version: 0, updatedAt: "", updatedBy: "", humanTouched: undefined };
        if (deepEqual(bNorm, aNorm)) {
          diff.push({ blockId: id, change: "unchanged" });
        } else {
          diff.push({
            blockId: id,
            change: "modified",
            beforeText: extractBlockText(b),
            afterText: extractBlockText(a),
          });
        }
      }
    }
    return diff;
  }

  getPageStateInternal(pageId: string): PageDocumentState | undefined {
    this.refreshFromDiskIfChanged(pageId);
    const p = this.pages.get(pageId);
    return p ? deepClone(p) : undefined;
  }

  verifyLiveAccess(
    actor: PageActor,
    params: { pageId?: string; threadBinding?: ThreadBinding },
    capability: "read" | "agent_write",
  ): { pageId: string; materialized: boolean } {
    this.assertNotWorkHelper(actor);
    this.refreshFromDiskIfChanged(params.pageId);
    const found =
      !params.pageId && params.threadBinding
        ? this.findExistingThreadPage(params.threadBinding)
        : null;
    const pageId =
      params.pageId ??
      found?.pageId ??
      (params.threadBinding ? deterministicThreadPageId(params.threadBinding) : "");
    if (!pageId) {
      throw new PageAuthorityError("invalid_request", "pageId or threadBinding is required.", 400);
    }
    this.refreshFromDiskIfChanged(pageId);
    const page = this.pages.get(pageId);
    if (!page) {
      if (!params.threadBinding) {
        throw new PageAuthorityError("page_not_found", "Page not found.", 404);
      }
      const role = this.checkUnmaterializedThreadAccess(actor, params.threadBinding);
      if (capability === "agent_write" && role === "viewer") {
        throw new PageAuthorityError("forbidden", "Viewers cannot modify or propose on this page.", 403);
      }
      return { pageId, materialized: false };
    }
    this.assertAccess(actor, page, capability);
    if (capability === "agent_write") {
      this.assertNotArchived(page);
    }
    return { pageId: page.pageId, materialized: true };
  }

  lookupRunReceipt(
    actor: PageActor,
    params: {
      pageId?: string;
      threadBinding?: ThreadBinding;
      opId: string;
      requestHash: string;
    },
  ): { pageId: string; materialized: boolean; receipt: PageRunReceipt | null } {
    const checked = this.verifyLiveAccess(actor, params, "read");
    if (!checked.materialized) {
      return { pageId: checked.pageId, materialized: false, receipt: null };
    }
    const page = this.pages.get(checked.pageId)!;
    const key = `${actor.actorId}::${params.opId}`;
    const existing = page.runReceipts?.[key];
    if (!existing) {
      return { pageId: page.pageId, materialized: true, receipt: null };
    }
    if (existing.requestHash !== params.requestHash) {
      this.opLog("page_run.conflict", "idempotency_payload_mismatch", {
        pageId: page.pageId,
        actorId: actor.actorId,
        opId: params.opId,
      });
      throw new PageAuthorityError(
        "idempotency_payload_mismatch",
        `opId "${params.opId}" was already used with a different page_run program or input.`,
        409,
      );
    }
    this.opLog("page_run.replay", "deduplicated", {
      pageId: page.pageId,
      actorId: actor.actorId,
      opId: params.opId,
    });
    return { pageId: page.pageId, materialized: true, receipt: deepClone(existing) };
  }

  async saveRunReceipt(
    actor: PageActor,
    params: {
      pageId: string;
      opId: string;
      requestHash: string;
      result: PageRunResult;
    },
  ): Promise<void> {
    await this.withPageLock(params.pageId, () => {
      const page = this.pages.get(params.pageId);
      if (!page) return;
      this.assertAccess(actor, page, "read");
      const draft = deepClone(page);
      draft.runReceipts = draft.runReceipts ?? {};
      const key = `${actor.actorId}::${params.opId}`;
      const existing = draft.runReceipts[key];
      if (existing) {
        if (existing.requestHash !== params.requestHash) {
          throw new PageAuthorityError(
            "idempotency_payload_mismatch",
            `opId "${params.opId}" was already used with a different page_run program or input.`,
            409,
          );
        }
        return;
      }
      draft.runReceipts[key] = {
        opId: params.opId,
        actorId: actor.actorId,
        pageId: draft.pageId,
        requestHash: params.requestHash,
        result: deepClone(params.result),
        createdAt: this.nowIso(),
      };
      this.commitPageTransaction(draft, cloneYDoc(this.ensureYDoc(draft.pageId, page)));
    });
  }
}
