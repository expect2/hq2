import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import { getHq2Paths } from "../shared/paths.js";
import {
  type AllowedImageMimeType,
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
  type PageRunReceipt,
  type PageRunResult,
  type PostCommitDispatchIntent,
  type RestoreRevisionResult,
  type RevisionKind,
  type StandingTeamAdmission,
  type TableBlock,
  type TableCell,
  type TableCellProposalItem,
  type TableColumn,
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
const DEFAULT_MAX_ASSET_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_AGENT_TO_AGENT_TURNS = 3;
const HEARTBEAT_STALE_MS = 30_000;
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
  onPageEvent?: (pageId: string, event: { type: string; seq: number; docGeneration: number; payload?: unknown }) => void;
}

interface PersistedIndex {
  formatVersion: 1;
  threadBindings: Record<string, string>;
  standingAdmissions: Record<string, StandingTeamAdmission>;
  workspaceFallbackOwners: Record<string, { actorId: string; handle: string; displayName?: string }>;
  pageIds: string[];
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

export function deterministicThreadPageId(binding: ThreadBinding): string {
  return `pg_${sha256Hex(threadBindingKey(binding)).slice(0, 16)}`;
}

function atomicWriteFile(filePath: string, data: string | Uint8Array): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, filePath);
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

function validateBlockShape(raw: unknown): void {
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
    if (typeof b.mimeType !== "string" || !ALLOWED_IMAGE_MIMES.has(b.mimeType)) {
      throw new PageAuthorityError("unsupported_media_type", "Unsupported image MIME type.", 415);
    }
    if (typeof b.assetHash !== "string" || !/^[a-f0-9]{64}$/i.test(b.assetHash)) {
      throw new PageAuthorityError("invalid_asset_hash", "Image block requires a valid SHA-256 assetHash.", 400);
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
): PageBlock {
  validateBlockShape(input);
  const cloned = deepClone(input) as Record<string, unknown>;
  const blockId =
    typeof cloned.blockId === "string" && cloned.blockId.trim()
      ? cloned.blockId.trim()
      : `blk_${randomUUID().slice(0, 12)}`;
  if (cloned.type === "table") {
    const tbl = cloned.table as TableData;
    if (!tbl.tableId) tbl.tableId = `tbl_${randomUUID().slice(0, 10)}`;
    const colIds = new Set<string>();
    for (const col of tbl.columns) {
      if (!col.colId) col.colId = `col_${randomUUID().slice(0, 8)}`;
      colIds.add(col.colId);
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
      for (const [cid, cell] of Object.entries(row.cells ?? {})) {
        if (cell && typeof cell === "object" && "version" in cell) {
          if (!cell.updatedAt) cell.updatedAt = nowIso;
          if (!cell.updatedBy) cell.updatedBy = actorId;
        } else {
          row.cells[cid] = {
            value: cell,
            version: 1,
            updatedAt: nowIso,
            updatedBy: actorId,
          };
        }
      }
    }
    if (tbl.rowOrder.length === 0 && Object.keys(tbl.rows).length > 0) {
      tbl.rowOrder = Object.keys(tbl.rows);
    }
  }
  return {
    ...(cloned as unknown as PageBlock),
    blockId,
    version: 1,
    updatedAt: nowIso,
    updatedBy: actorId,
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
 * Syncs authoritative blocks into a Y.Doc's content maps (`doc.title`, `doc.blocks`, `doc.blockOrder`).
 * Authoritative metadata (members, proposals, tasks, revisions, audit) is NEVER stored in the Y.Doc
 * so client Yjs updates cannot tamper with access control or review history.
 */
function writeStateToYDoc(doc: Y.Doc, state: PageDocumentState, origin = "authority"): void {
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
    const keepIds = new Set(desiredOrder);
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
      }
    }
  }, origin);
}

function extractBlocksFromYDoc(
  doc: Y.Doc,
  existingBlocks: PageBlock[],
  actorId: string,
  nowIso: string,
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
      changedBlockIds.push(blockId);
    } else {
      const prevNorm = { ...prev, version: 0, updatedAt: "", updatedBy: "" };
      const nextNorm = { ...parsed, version: 0, updatedAt: "", updatedBy: "" };
      if (!deepEqual(prevNorm, nextNorm)) {
        parsed.version = prev.version + 1;
        parsed.updatedAt = nowIso;
        parsed.updatedBy = actorId;
        changedBlockIds.push(blockId);
      } else {
        parsed.version = prev.version;
        parsed.updatedAt = prev.updatedAt;
        parsed.updatedBy = prev.updatedBy;
      }
    }
    blocks.push(parsed);
  }

  return { title, blocks, changedBlockIds };
}

/**
 * Serialized-per-page durable Living Pages Authority & Room Service store (`A57@10`).
 */
export class PageAuthorityStore {
  readonly dataDir: string;
  private readonly pagesDir: string;
  private readonly assetsDir: string;
  private readonly indexPath: string;
  private readonly maxAssetBytes: number;
  private readonly nowFn: () => number;
  private readonly logFn?: PageAuthorityStoreOptions["log"];
  private readonly onMemberRevokedCb?: PageAuthorityStoreOptions["onMemberRevoked"];
  private readonly onPageEventCb?: PageAuthorityStoreOptions["onPageEvent"];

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
    (pageId: string, event: { type: string; seq: number; docGeneration: number; payload?: unknown }) => void
  >();

  constructor(options?: PageAuthorityStoreOptions) {
    this.dataDir = options?.dataDir ?? getHq2Paths().pagesDir;
    this.pagesDir = join(this.dataDir, "pages");
    this.assetsDir = join(this.dataDir, "assets");
    this.indexPath = join(this.dataDir, "index.json");
    this.maxAssetBytes = options?.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES;
    this.nowFn = options?.now ?? (() => Date.now());
    this.logFn = options?.log;
    this.onMemberRevokedCb = options?.onMemberRevoked;
    this.onPageEventCb = options?.onPageEvent;

    mkdirSync(this.pagesDir, { recursive: true });
    mkdirSync(this.assetsDir, { recursive: true });
    this.loadFromDisk();
  }

  onMemberRevoked(listener: (pageId: string, actorId: string) => void): () => void {
    this.revokedMembersListeners.add(listener);
    return () => this.revokedMembersListeners.delete(listener);
  }

  onPageEvent(
    listener: (
      pageId: string,
      event: { type: string; seq: number; docGeneration: number; payload?: unknown },
    ) => void,
  ): () => void {
    this.pageEventListeners.add(listener);
    return () => this.pageEventListeners.delete(listener);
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
    event: { type: string; seq: number; docGeneration: number; payload?: unknown },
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

  /** Serializes all mutations targeting a given pageId (or thread binding key). */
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
      return await fn();
    } finally {
      release();
      if (this.pageLocks.get(lockKey) === chained) {
        this.pageLocks.delete(lockKey);
      }
    }
  }

  private loadFromDisk(): void {
    if (!existsSync(this.indexPath)) return;
    try {
      const idx = JSON.parse(readFileSync(this.indexPath, "utf8")) as PersistedIndex;
      for (const [k, v] of Object.entries(idx.threadBindings ?? {})) {
        this.threadBindings.set(k, v);
      }
      for (const [k, v] of Object.entries(idx.standingAdmissions ?? {})) {
        this.standingAdmissions.set(k, v);
      }
      for (const [k, v] of Object.entries(idx.workspaceFallbackOwners ?? {})) {
        this.workspaceFallbackOwners.set(k, v);
      }
      for (const pageId of idx.pageIds ?? []) {
        const statePath = join(this.pagesDir, `${pageId}.json`);
        if (!existsSync(statePath)) continue;
        const state = JSON.parse(readFileSync(statePath, "utf8")) as PageDocumentState;
        this.pages.set(pageId, state);
        const ydoc = new Y.Doc();
        const yjsPath = join(this.pagesDir, `${pageId}.yjs`);
        if (existsSync(yjsPath)) {
          const buf = readFileSync(yjsPath);
          if (buf.length > 0) Y.applyUpdate(ydoc, new Uint8Array(buf));
        } else {
          writeStateToYDoc(ydoc, state);
        }
        this.ydocs.set(pageId, ydoc);
      }
    } catch {
      // Ignore corrupt index on fresh load; caller can restore from backup
    }
  }

  private persistIndex(): void {
    const idx: PersistedIndex = {
      formatVersion: 1,
      threadBindings: Object.fromEntries(this.threadBindings.entries()),
      standingAdmissions: Object.fromEntries(this.standingAdmissions.entries()),
      workspaceFallbackOwners: Object.fromEntries(this.workspaceFallbackOwners.entries()),
      pageIds: Array.from(this.pages.keys()).sort(),
    };
    atomicWriteFile(this.indexPath, JSON.stringify(idx, null, 2));
  }

  private persistPage(pageId: string): void {
    const state = this.pages.get(pageId);
    if (!state) return;
    const ydoc = this.ensureYDoc(pageId, state);
    atomicWriteFile(join(this.pagesDir, `${pageId}.json`), JSON.stringify(state, null, 2));
    atomicWriteFile(join(this.pagesDir, `${pageId}.yjs`), Y.encodeStateAsUpdate(ydoc));
    this.persistIndex();
  }

  private ensureYDoc(pageId: string, state: PageDocumentState): Y.Doc {
    let doc = this.ydocs.get(pageId);
    if (!doc) {
      doc = new Y.Doc();
      writeStateToYDoc(doc, state);
      this.ydocs.set(pageId, doc);
    }
    return doc;
  }

  // -------------------------------------------------------------------------
  // Standing Team Admission & Workspace Configuration
  // -------------------------------------------------------------------------

  setStandingTeamAdmission(admission: StandingTeamAdmission): void {
    this.standingAdmissions.set(admission.teamId, deepClone(admission));
    this.persistIndex();
    this.opLog("standing_admission.set", "ok", { actorId: admission.grantedBy });
  }

  getStandingTeamAdmission(teamId: string): StandingTeamAdmission | undefined {
    const found = this.standingAdmissions.get(teamId);
    return found ? deepClone(found) : undefined;
  }

  setWorkspaceFallbackOwner(
    workspaceId: string,
    owner: { actorId: string; handle: string; displayName?: string },
  ): void {
    this.workspaceFallbackOwners.set(workspaceId, deepClone(owner));
    this.persistIndex();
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

  private resolveEffectiveMember(actor: PageActor, page: PageDocumentState): PageMember | null {
    this.assertNotWorkHelper(actor);
    if (page.revokedActorIds?.includes(actor.actorId)) {
      return null;
    }
    const direct = page.members[actor.actorId];
    if (direct) return direct;

    // For thread pages, check live team standing admission & thread audience
    if (page.visibility === "thread" && page.threadBinding?.teamId) {
      const standing = this.standingAdmissions.get(page.threadBinding.teamId);
      if (standing && standing.workspaceId === page.workspaceId) {
        if (actor.kind === "human") {
          const hm = standing.humanMembers.find((m) => m.actorId === actor.actorId);
          if (hm) {
            return {
              actorId: hm.actorId,
              kind: "human",
              handle: hm.handle,
              displayName: hm.displayName,
              role: hm.role,
              addedAt: standing.grantedAt,
              addedBy: standing.grantedBy,
              inheritedFromTeam: standing.teamId,
            };
          }
          if (standing.designatedHumanOwner.actorId === actor.actorId) {
            return {
              actorId: standing.designatedHumanOwner.actorId,
              kind: "human",
              handle: standing.designatedHumanOwner.handle,
              displayName: standing.designatedHumanOwner.displayName,
              role: "editor",
              addedAt: standing.grantedAt,
              addedBy: standing.grantedBy,
              inheritedFromTeam: standing.teamId,
            };
          }
        } else if (actor.kind === "agent") {
          const ag = standing.agents.find((a) => a.actorId === actor.actorId);
          if (ag) {
            return {
              actorId: ag.actorId,
              kind: "agent",
              handle: ag.handle,
              displayName: ag.displayName,
              role: "admitted_agent",
              harness: ag.harness,
              addedAt: standing.grantedAt,
              addedBy: standing.grantedBy,
              inheritedFromTeam: standing.teamId,
            };
          }
        }
      }
    }

    return null;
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

    // Fallback workspace owner can open thread tabs in their workspace
    const fallback = this.workspaceFallbackOwners.get(binding.workspaceId);
    if (actor.kind === "human" && fallback && fallback.actorId === actor.actorId) {
      return "editor";
    }

    // If no standing team admission was configured for a non-team thread, humans in the thread may edit
    if (actor.kind === "human" && !binding.teamId) {
      return "editor";
    }

    throw new PageAuthorityError(
      "access_denied",
      "Actor is not authorized for this thread's Page.",
      403,
    );
  }

  /**
   * Resolves a thread's 1:1 Page.
   * Opening an untouched thread returns `{ materialized: false }` WITHOUT creating a Pages list entry,
   * unread count, or claiming ownership.
   */
  resolveThreadPage(actor: PageActor, binding: ThreadBinding): ThreadPageResolution {
    this.assertNotWorkHelper(actor);
    const key = threadBindingKey(binding);
    const existingId = this.threadBindings.get(key) ?? deterministicThreadPageId(binding);
    const existing = this.pages.get(existingId);

    if (existing) {
      this.assertAccess(actor, existing, "read");
      return {
        materialized: true,
        pageId: existing.pageId,
        title: existing.title,
        workspaceId: existing.workspaceId,
        threadBinding: deepClone(existing.threadBinding ?? binding),
        audiencePreview: Object.values(existing.members).map((m) => ({
          actorId: m.actorId,
          handle: m.handle,
          kind: m.kind,
          role: m.role,
          ...(m.harness ? { harness: m.harness } : {}),
        })),
        page: this.buildReadResult(existing, { includeBlocks: true, includeProposals: true }),
      };
    }

    // Verify caller can view/open this unmaterialized thread tab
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
   * Atomically materializes a thread page on first saved human edit or admitted agent proposal.
   * Assigns single human owner once:
   *  1) First human author owns it
   *  2) Agent contributing first on behalf of a human editor -> that editor owns it
   *  3) Agent-first while humans offline -> team's designatedHumanOwner or workspace fallback owner
   */
  private materializeThreadPageLocked(
    actor: PageActor,
    binding: ThreadBinding,
    options?: { requesterId?: string },
  ): PageDocumentState {
    const key = threadBindingKey(binding);
    const pageId = this.threadBindings.get(key) ?? deterministicThreadPageId(binding);
    const existing = this.pages.get(pageId);
    if (existing) return existing;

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
      };
    }

    // Determine the single human owner once
    let ownerId: string | undefined;
    if (actor.kind === "human") {
      ownerId = actor.actorId;
    } else {
      // Agent-first: check if requested by an authorized human editor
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
      // Next: team's designated human operator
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
      // Next: workspace fallback human owner within authorized audience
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

    const state: PageDocumentState = {
      pageId,
      workspaceId: binding.workspaceId,
      title,
      visibility: "thread",
      threadBinding: deepClone(binding),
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

    this.threadBindings.set(key, pageId);
    this.pages.set(pageId, state);
    const ydoc = new Y.Doc();
    writeStateToYDoc(ydoc, state);
    this.ydocs.set(pageId, ydoc);
    this.persistPage(pageId);
    this.opLog("page.materialized", "ok", { pageId, actorId: actor.actorId });
    return state;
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
      const blocks = (params.initialBlocks ?? []).map((b) => normalizeNewBlock(b, creator.actorId, now));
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
      const state: PageDocumentState = {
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
      this.pages.set(pageId, state);
      const ydoc = new Y.Doc();
      writeStateToYDoc(ydoc, state);
      this.ydocs.set(pageId, ydoc);
      this.persistPage(pageId);
      this.opLog("page.create_private", "ok", { pageId, actorId: creator.actorId });
      return this.buildReadResult(state, { includeBlocks: true });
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
      page.invites[invite.inviteId] = invite;
      this.persistPage(pageId);
      // NEVER log invite token!
      this.opLog("invite.created", "ok", { pageId, actorId: actor.actorId });
      return deepClone(invite);
    });
  }

  async revokeInvite(actor: PageActor, pageId: string, inviteId: string): Promise<void> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      const inv = page.invites[inviteId];
      if (!inv) throw new PageAuthorityError("invite_not_found", "Invite not found.", 404);
      inv.revokedAt = this.nowIso();
      inv.revokedBy = actor.actorId;
      this.persistPage(pageId);
      this.opLog("invite.revoked", "ok", { pageId, actorId: actor.actorId });
    });
  }

  async redeemInvite(
    redeemingHuman: PageActor,
    token: string,
  ): Promise<{ pageId: string; role: PageRole; inviteId: string }> {
    this.assertNotWorkHelper(redeemingHuman);
    if (redeemingHuman.kind !== "human") {
      throw new PageAuthorityError("forbidden", "Only a signed-in human may redeem a page invite.", 403);
    }

    // Locate page carrying this token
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
      const inv = page.invites[foundInviteId!];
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
      // Forwarded invite check: signed-in workspace identity MUST match invited identity
      if (redeemingHuman.actorId !== inv.invitedUserId) {
        this.opLog("invite.forwarded_rejected", "request_access_required", {
          pageId: page.pageId,
          actorId: redeemingHuman.actorId,
        });
        throw new PageAuthorityError(
          "request_access_required",
          "This invite was issued to a different workspace member. Request access from the page owner.",
          403,
          { pageId: page.pageId },
        );
      }

      const now = this.nowIso();
      inv.redeemedAt = now;
      inv.redeemedBy = redeemingHuman.actorId;
      if (page.revokedActorIds) {
        page.revokedActorIds = page.revokedActorIds.filter((id) => id !== redeemingHuman.actorId);
      }
      page.members[redeemingHuman.actorId] = {
        actorId: redeemingHuman.actorId,
        kind: "human",
        handle: redeemingHuman.handle,
        displayName: redeemingHuman.displayName,
        role: inv.role,
        addedAt: now,
        addedBy: inv.createdBy,
      };
      this.appendChange(page, {
        kind: "member_changed",
        actorId: redeemingHuman.actorId,
        actorHandle: redeemingHuman.handle,
        summary: `${redeemingHuman.handle} joined as ${inv.role}`,
      });
      this.persistPage(page.pageId);
      this.opLog("invite.redeemed", "ok", { pageId: page.pageId, actorId: redeemingHuman.actorId });
      return { pageId: page.pageId, role: inv.role, inviteId: inv.inviteId };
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
      /** True if the harness supports isolated page-scoped sessions (required for private pages). */
      supportsIsolation?: boolean;
      isolatedSessionId?: string;
      /** Set true when admitting an agent whose existing transcript/audience includes outsiders. */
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
        ...(needsIsolation
          ? {
              isolatedSessionRequired: true,
              ...(agent.isolatedSessionId ? { isolatedSessionId: agent.isolatedSessionId } : {}),
            }
          : {}),
      };
      page.members[agent.actorId] = member;
      if (page.revokedActorIds) {
        page.revokedActorIds = page.revokedActorIds.filter((id) => id !== agent.actorId);
      }
      this.appendChange(page, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Admitted agent ${agent.handle} (${agent.harness})`,
      });
      this.persistPage(pageId);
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
      const now = this.nowIso();
      const entry: PageMember = {
        actorId: member.actorId,
        kind: "human",
        handle: member.handle,
        displayName: member.displayName,
        role: member.role,
        addedAt: now,
        addedBy: actor.actorId,
      };
      page.members[member.actorId] = entry;
      if (page.revokedActorIds) {
        page.revokedActorIds = page.revokedActorIds.filter((id) => id !== member.actorId);
      }
      this.appendChange(page, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Added ${member.handle} as ${member.role}`,
      });
      this.persistPage(pageId);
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
      const existing = page.members[targetActorId];
      delete page.members[targetActorId];
      page.revokedActorIds = Array.from(new Set([...(page.revokedActorIds ?? []), targetActorId]));
      // Cancel any open Ask tasks assigned to removed agent
      const now = this.nowIso();
      for (const task of Object.values(page.tasks)) {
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
      this.appendChange(page, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Removed ${existing?.handle ?? targetActorId} from page`,
      });
      this.persistPage(pageId);
      this.opLog("member.removed", "ok", { pageId, actorId: targetActorId });
    });
    // Notify live WS rooms outside the page lock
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
      const member = page.members[targetActorId];
      if (!member || member.kind !== "human") {
        throw new PageAuthorityError("member_not_found", "Human member not found on page.", 404);
      }
      if (member.role === "editor" && newRole === "viewer") downgraded = true;
      member.role = newRole;
      this.appendChange(page, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Changed ${member.handle} role to ${newRole}`,
      });
      this.persistPage(pageId);
      return deepClone(member);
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
      const target = page.members[newOwnerId];
      if (!target || target.kind !== "human") {
        throw new PageAuthorityError("invalid_new_owner", "New owner must be an existing human member.", 400);
      }
      page.members[actor.actorId]!.role = "editor";
      target.role = "owner";
      page.ownerId = newOwnerId;
      this.appendChange(page, {
        kind: "member_changed",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `Transferred ownership to ${target.handle}`,
      });
      this.persistPage(pageId);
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
    let page: PageDocumentState | undefined;
    if (req.pageId) {
      page = this.pages.get(req.pageId);
    } else if (req.threadBinding) {
      const boundId =
        this.threadBindings.get(threadBindingKey(req.threadBinding)) ??
        deterministicThreadPageId(req.threadBinding);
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
      members: Object.values(page.members).map((m) => ({
        actorId: m.actorId,
        handle: m.handle,
        kind: m.kind,
        role: m.role,
        ...(m.harness ? { harness: m.harness } : {}),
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
  // Real Yjs CRDT Sync & Human Editing
  // -------------------------------------------------------------------------

  getYjsState(
    actor: PageActor,
    pageId: string,
  ): { update: Uint8Array; stateVector: Uint8Array; docGeneration: number; seq: number } {
    const page = this.requirePage(pageId);
    this.assertAccess(actor, page, "read");
    const ydoc = this.ensureYDoc(pageId, page);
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
    deduplicated?: boolean;
  }> {
    const lockId =
      params.pageId ??
      (params.threadBinding ? deterministicThreadPageId(params.threadBinding) : "");
    if (!lockId) {
      throw new PageAuthorityError("invalid_request", "pageId or threadBinding is required.", 400);
    }

    return this.withPageLock(lockId, () => {
      let page = this.pages.get(lockId);
      if (!page) {
        if (!params.threadBinding) {
          throw new PageAuthorityError("page_not_found", "Page not found.", 404);
        }
        page = this.materializeThreadPageLocked(actor, params.threadBinding);
      }
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);

      if (params.opId) {
        const rKey = `${actor.actorId}::${params.opId}`;
        const existing = page.receipts[rKey];
        const pHash = sha256Hex(Buffer.from(params.update));
        if (existing) {
          if (existing.payloadHash !== pHash) {
            throw new PageAuthorityError(
              "idempotency_payload_mismatch",
              "opId was already used with a different payload.",
              409,
            );
          }
          return {
            ...(existing.response as {
              pageId: string;
              seq: number;
              docGeneration: number;
              changedBlockIds: string[];
            }),
            deduplicated: true,
          };
        }
      }

      if (params.baseDocGeneration !== page.docGeneration) {
        this.opLog("yjs.update", "stale_generation", { pageId: page.pageId, actorId: actor.actorId });
        throw new PageAuthorityError(
          "stale_generation",
          `Client document generation ${params.baseDocGeneration} is fenced behind current generation ${page.docGeneration}. Recover local draft explicitly.`,
          409,
          { currentDocGeneration: page.docGeneration },
        );
      }

      // Validate update against an isolated clone first
      const liveDoc = this.ensureYDoc(page.pageId, page);
      const candidate = new Y.Doc();
      Y.applyUpdate(candidate, Y.encodeStateAsUpdate(liveDoc));
      try {
        Y.applyUpdate(candidate, params.update);
      } catch (err) {
        throw new PageAuthorityError(
          "invalid_yjs_update",
          `Malformed Yjs update: ${err instanceof Error ? err.message : String(err)}`,
          400,
        );
      }

      const now = this.nowIso();
      const extracted = extractBlocksFromYDoc(candidate, page.blocks, actor.actorId, now);

      // Apply validated update to live Y.Doc
      Y.applyUpdate(liveDoc, params.update, `human:${actor.actorId}`);
      this.checkAutoCheckpoints(page, actor, now);

      const prevBlockIds = new Set(page.blocks.map((b) => b.blockId));
      const nextBlockIds = new Set(extracted.blocks.map((b) => b.blockId));
      for (const oldId of prevBlockIds) {
        if (!nextBlockIds.has(oldId)) {
          this.markCommentsForDeletedBlock(page, oldId);
        }
      }

      if (extracted.title.trim()) {
        page.title = extracted.title;
      }
      page.blocks = extracted.blocks;
      page.lastHumanEditAt = now;
      page.updatedAt = now;

      this.recheckPendingProposalsAgainstBlocks(page, extracted.changedBlockIds, now);
      this.appendChange(page, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `${actor.handle} edited the page`,
        ...(extracted.changedBlockIds[0] ? { blockId: extracted.changedBlockIds[0] } : {}),
      });

      const resp = {
        pageId: page.pageId,
        seq: page.seq,
        docGeneration: page.docGeneration,
        changedBlockIds: extracted.changedBlockIds,
      };
      if (params.opId) {
        page.receipts[`${actor.actorId}::${params.opId}`] = {
          opId: params.opId,
          actorId: actor.actorId,
          pageId: page.pageId,
          payloadHash: sha256Hex(Buffer.from(params.update)),
          response: resp,
          createdAt: now,
        };
      }
      this.persistPage(page.pageId);
      this.emitPageEvent(page.pageId, {
        type: "yjs.updated",
        seq: page.seq,
        docGeneration: page.docGeneration,
        payload: { changedBlockIds: extracted.changedBlockIds, actorId: actor.actorId },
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
    const lockId =
      params.pageId ??
      (params.threadBinding ? deterministicThreadPageId(params.threadBinding) : "");
    if (!lockId) {
      throw new PageAuthorityError("invalid_request", "pageId or threadBinding is required.", 400);
    }

    return this.withPageLock(lockId, () => {
      let page = this.pages.get(lockId);
      if (!page) {
        if (!params.threadBinding) {
          throw new PageAuthorityError("page_not_found", "Page not found.", 404);
        }
        page = this.materializeThreadPageLocked(actor, params.threadBinding);
      }
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);

      const pHash = sha256Hex(stableJsonStringify(params));
      if (params.opId) {
        const existing = page.receipts[`${actor.actorId}::${params.opId}`];
        if (existing) {
          if (existing.payloadHash !== pHash) {
            throw new PageAuthorityError(
              "idempotency_payload_mismatch",
              "opId was already used with a different payload.",
              409,
            );
          }
          return {
            ...(existing.response as {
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
      this.checkAutoCheckpoints(page, actor, now);
      const changedBlockIds: string[] = [];

      if (typeof params.title === "string" && params.title.trim()) {
        page.title = params.title.trim();
      }

      for (const add of params.addBlocks ?? []) {
        const blk = normalizeNewBlock(add.block, actor.actorId, now);
        if (add.afterBlockId === null) {
          page.blocks.unshift(blk);
        } else if (add.afterBlockId) {
          const idx = page.blocks.findIndex((b) => b.blockId === add.afterBlockId);
          if (idx >= 0) page.blocks.splice(idx + 1, 0, blk);
          else page.blocks.push(blk);
        } else {
          page.blocks.push(blk);
        }
        changedBlockIds.push(blk.blockId);
      }

      for (const upd of params.updateBlocks ?? []) {
        const blk = page.blocks.find((b) => b.blockId === upd.blockId);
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
        changedBlockIds.push(blk.blockId);
      }

      if (params.moveBlock) {
        const idx = page.blocks.findIndex((b) => b.blockId === params.moveBlock!.blockId);
        if (idx >= 0) {
          const [moved] = page.blocks.splice(idx, 1);
          if (params.moveBlock.afterBlockId === null) {
            page.blocks.unshift(moved!);
          } else {
            const targetIdx = page.blocks.findIndex((b) => b.blockId === params.moveBlock!.afterBlockId);
            if (targetIdx >= 0) page.blocks.splice(targetIdx + 1, 0, moved!);
            else page.blocks.push(moved!);
          }
        }
      }

      for (const delId of params.deleteBlockIds ?? []) {
        const idx = page.blocks.findIndex((b) => b.blockId === delId);
        if (idx >= 0) {
          page.blocks.splice(idx, 1);
          this.markCommentsForDeletedBlock(page, delId);
          changedBlockIds.push(delId);
        }
      }

      page.lastHumanEditAt = now;
      page.updatedAt = now;
      this.recheckPendingProposalsAgainstBlocks(page, changedBlockIds, now);
      this.appendChange(page, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        summary: `${actor.handle} updated page content`,
        ...(changedBlockIds[0] ? { blockId: changedBlockIds[0] } : {}),
      });

      writeStateToYDoc(this.ensureYDoc(page.pageId, page), page);
      const resp = {
        pageId: page.pageId,
        seq: page.seq,
        docGeneration: page.docGeneration,
        blocks: deepClone(page.blocks),
      };
      if (params.opId) {
        page.receipts[`${actor.actorId}::${params.opId}`] = {
          opId: params.opId,
          actorId: actor.actorId,
          pageId: page.pageId,
          payloadHash: pHash,
          response: resp,
          createdAt: now,
        };
      }
      this.persistPage(page.pageId);
      this.emitPageEvent(page.pageId, {
        type: "content.updated",
        seq: page.seq,
        docGeneration: page.docGeneration,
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
      /** For resolving an existing conflict explicitly. */
      resolveConflicts?: boolean;
    },
  ): Promise<{ cell: TableCell; conflictRecorded: boolean; seq: number }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);

      const tableBlock = this.requireTableBlock(page, params.tableId);
      const col = tableBlock.table.columns.find((c) => c.colId === params.colId);
      if (!col) throw new PageAuthorityError("column_not_found", "Table column not found.", 404);
      const row = tableBlock.table.rows[params.rowId];
      if (!row) throw new PageAuthorityError("row_not_found", "Table row not found.", 404);
      if (!validateCellValueForType(params.value, col.type, col.options)) {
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
        !deepEqual(existing.value, params.value)
      ) {
        if (col.type === "text") {
          // Narrative text cells merge concurrent typing
          const merged = `${String(existing.value ?? "")}\n${String(params.value ?? "")}`.trim();
          existing.value = merged;
          existing.version += 1;
          existing.updatedAt = now;
          existing.updatedBy = actor.actorId;
        } else if (SINGLE_VALUE_COLUMN_TYPES.has(col.type)) {
          // Simultaneous incompatible offline edits to single-value cells preserve BOTH values & authors
          conflictRecorded = true;
          const prevAuthorHandle = page.members[existing.updatedBy]?.handle ?? existing.updatedBy;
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
            value: params.value,
            authorId: actor.actorId,
            authorHandle: actor.handle,
            recordedAt: now,
          });
          existing.conflicts = conflicts;
          existing.version += 1;
          existing.updatedAt = now;
          this.appendChange(page, {
            kind: "table_conflict",
            actorId: actor.actorId,
            actorHandle: actor.handle,
            blockId: tableBlock.blockId,
            summary: `Conflicting offline edits on ${col.name} (${params.rowId})`,
          });
        }
      } else {
        existing.value = params.value;
        existing.version += 1;
        existing.updatedAt = now;
        existing.updatedBy = actor.actorId;
        if (params.resolveConflicts) {
          delete existing.conflicts;
        }
      }

      row.cells[params.colId] = existing;
      row.updatedAt = now;
      row.updatedBy = actor.actorId;
      tableBlock.version += 1;
      tableBlock.updatedAt = now;
      tableBlock.updatedBy = actor.actorId;
      page.lastHumanEditAt = now;
      page.updatedAt = now;

      if (!conflictRecorded) {
        this.appendChange(page, {
          kind: "human_edit",
          actorId: actor.actorId,
          actorHandle: actor.handle,
          blockId: tableBlock.blockId,
          summary: `${actor.handle} updated table cell ${col.name}`,
        });
      }

      writeStateToYDoc(this.ensureYDoc(pageId, page), page);
      this.persistPage(pageId);
      return { cell: deepClone(existing), conflictRecorded, seq: page.seq };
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
      const tableBlock = this.requireTableBlock(page, tableId);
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
      page.updatedAt = now;
      this.appendChange(page, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: tableBlock.blockId,
        summary: `${actor.handle} reordered table rows`,
      });
      writeStateToYDoc(this.ensureYDoc(pageId, page), page);
      this.persistPage(pageId);
      return { rowOrder: [...nextOrder], seq: page.seq };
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
      const tableBlock = this.requireTableBlock(page, tableId);
      if (!tableBlock.table.rows[rowId]) {
        throw new PageAuthorityError("row_not_found", "Table row not found.", 404);
      }
      delete tableBlock.table.rows[rowId];
      tableBlock.table.rowOrder = tableBlock.table.rowOrder.filter((id) => id !== rowId);
      const now = this.nowIso();
      tableBlock.version += 1;
      tableBlock.updatedAt = now;
      tableBlock.updatedBy = actor.actorId;
      page.updatedAt = now;
      this.appendChange(page, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: tableBlock.blockId,
        summary: `${actor.handle} deleted a table row`,
      });
      writeStateToYDoc(this.ensureYDoc(pageId, page), page);
      this.persistPage(pageId);
      return { seq: page.seq };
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
      const tableBlock = this.requireTableBlock(page, tableId);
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
        return { incompatibleRows, applied: false, seq: page.seq };
      }

      col.type = newType;
      if (options?.options !== undefined) col.options = options.options;
      const now = this.nowIso();
      tableBlock.version += 1;
      tableBlock.updatedAt = now;
      tableBlock.updatedBy = actor.actorId;
      page.updatedAt = now;
      this.appendChange(page, {
        kind: "human_edit",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        blockId: tableBlock.blockId,
        summary: `${actor.handle} changed column "${col.name}" to ${newType}`,
      });
      writeStateToYDoc(this.ensureYDoc(pageId, page), page);
      this.persistPage(pageId);
      return { incompatibleRows, applied: true, seq: page.seq };
    });
  }

  // -------------------------------------------------------------------------
  // Per-Item Atomic Batch `page_apply` (A57@10)
  // -------------------------------------------------------------------------

  async pageApply(actor: PageActor, req: PageApplyRequest): Promise<PageApplyReceipt> {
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

    const lockId =
      req.pageId ?? (req.threadBinding ? deterministicThreadPageId(req.threadBinding) : "");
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
      if (op.op === "propose_block") {
        if (op.block) validateBlockShape(op.block);
        if (op.draftBlocks) {
          for (const db of op.draftBlocks) validateBlockShape(db);
        }
      }
      if (op.op === "update_draft") {
        if (op.blocks) {
          for (const db of op.blocks) validateBlockShape(db);
        }
        if (op.appendBlock) validateBlockShape(op.appendBlock);
      }
      seenKeys.add(op.key);
    }

    return this.withPageLock(lockId, () => {
      let page = this.pages.get(lockId);
      if (!page) {
        if (!req.threadBinding) {
          throw new PageAuthorityError("page_not_found", "Page not found.", 404);
        }
        page = this.materializeThreadPageLocked(actor, req.threadBinding, {
          requesterId: req.requesterId,
        });
      }

      // Live access check (applies even on idempotent replay!)
      this.assertAccess(actor, page, "agent_write");
      this.assertNotArchived(page);

      // Exact opId idempotency check
      const payloadHash = sha256Hex(
        stableJsonStringify({
          pageId: page.pageId,
          ops: req.ops,
        }),
      );
      const receiptKey = `${actor.actorId}::${req.opId}`;
      const existingReceipt = page.receipts[receiptKey];
      if (existingReceipt) {
        if (existingReceipt.payloadHash !== payloadHash) {
          this.opLog("page_apply.conflict", "idempotency_payload_mismatch", {
            pageId: page.pageId,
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
        this.opLog("page_apply.replay", "deduplicated", {
          pageId: page.pageId,
          actorId: actor.actorId,
          opId: req.opId,
        });
        return saved;
      }

      // Pre-validate per-op permissions (e.g. ask_peer recipients must all be admitted on the page)
      for (const op of req.ops) {
        if (op.op === "ask_peer") {
          if (!Array.isArray(op.recipientIds) || op.recipientIds.length === 0) {
            throw new PageAuthorityError("invalid_ask", `ask_peer "${op.key}" requires at least one recipient.`, 400);
          }
          for (const rid of op.recipientIds) {
            const targetMember = this.resolveMemberById(page, rid);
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
          const task = page.tasks[op.answerFor.taskId];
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

        // 3. Execute op
        let itemResult: PageApplyItemResult;
        switch (op.op) {
          case "propose_edit":
            itemResult = this.execProposeEditOp(page, actor, op, now);
            break;
          case "propose_block":
            itemResult = this.execProposeBlockOp(page, actor, op, now);
            break;
          case "update_draft":
            itemResult = this.execUpdateDraftOp(page, actor, op, now);
            break;
          case "comment":
            itemResult = this.execCommentOp(page, actor, op, resultsByKey, now);
            break;
          case "ask_peer":
            itemResult = this.execAskPeerOp(page, actor, op, resultsByKey, dispatchIntents, now);
            break;
        }

        // 4. Mark Ask task answered ONLY if contribution succeeded AND was explicitly bound via answerFor
        //    (Clarifying comments NEVER close an Ask.)
        if (
          answerTask &&
          itemResult.status === "delivered" &&
          !(op.op === "comment" && op.isClarification)
        ) {
          const contributionId =
            itemResult.proposalId ?? itemResult.commentId ?? itemResult.askId ?? op.key;
          answerTask.status = "answered";
          answerTask.answeredAt = now;
          answerTask.updatedAt = now;
          answerTask.answerContributionId = contributionId;
          answerTask.endedWithoutAnswer = false;
          answerTask.disconnected = false;
          this.appendChange(page, {
            kind: "ask_answered",
            actorId: actor.actorId,
            actorHandle: actor.handle,
            askId: answerTask.askId,
            taskId: answerTask.taskId,
            ...(itemResult.proposalId ? { proposalId: itemResult.proposalId } : {}),
            summary: `${actor.handle} answered Ask`,
          });
        }

        results.push(itemResult);
        resultsByKey.set(op.key, itemResult);
      }

      page.updatedAt = now;
      const receipt: PageApplyReceipt = {
        ok: results.every((r) => r.status === "delivered"),
        pageId: page.pageId,
        opId: req.opId,
        actorId: actor.actorId,
        seq: page.seq,
        docGeneration: page.docGeneration,
        deduplicated: false,
        results,
        dispatchIntents,
      };

      page.receipts[receiptKey] = {
        opId: req.opId,
        actorId: actor.actorId,
        pageId: page.pageId,
        payloadHash,
        response: deepClone(receipt),
        createdAt: now,
      };

      // Single durable commit for all successful items + receipt + saved Ask tasks
      this.persistPage(page.pageId);
      this.opLog("page_apply.commit", receipt.ok ? "ok" : "partial", {
        pageId: page.pageId,
        actorId: actor.actorId,
        opId: req.opId,
      });
      this.emitPageEvent(page.pageId, {
        type: "page.applied",
        seq: page.seq,
        docGeneration: page.docGeneration,
        payload: { opId: req.opId, actorId: actor.actorId },
      });
      return receipt;
    });
  }

  private execProposeEditOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "propose_edit" }>,
    now: string,
  ): PageApplyItemResult {
    // Table cell batch proposal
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

      for (const c of op.cells) {
        const col = tableBlock.table.columns.find((x) => x.colId === c.colId);
        const row = tableBlock.table.rows[c.rowId];
        if (!col || !row) {
          const reason = !row ? `Row "${c.rowId}" no longer exists.` : `Column "${c.colId}" no longer exists.`;
          cellOutcomes.push({ rowId: c.rowId, colId: c.colId, status: "missing_target", reason });
          proposalItems.push({
            itemId: `ci_${randomUUID().slice(0, 10)}`,
            tableId: op.tableId,
            rowId: c.rowId,
            colId: c.colId,
            expectedValue: c.expectedValue,
            expectedType: c.expectedType,
            expectedVersion: c.expectedVersion,
            proposedValue: c.proposedValue,
            rationale: c.rationale ?? op.rationale,
            status: "missing_target",
            conflictReason: reason,
          });
          continue;
        }
        const liveCell = row.cells[c.colId];
        const liveVal = liveCell?.value ?? "";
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
            expectedValue: c.expectedValue,
            expectedType: c.expectedType,
            expectedVersion: c.expectedVersion,
            proposedValue: c.proposedValue,
            rationale: c.rationale ?? op.rationale,
            status: "stale",
            conflictReason: reason,
            currentValueAtCheck: liveVal,
          });
          continue;
        }
        if (
          !deepEqual(liveVal, c.expectedValue) ||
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
            expectedValue: c.expectedValue,
            expectedType: c.expectedType,
            expectedVersion: c.expectedVersion,
            proposedValue: c.proposedValue,
            rationale: c.rationale ?? op.rationale,
            status: "stale",
            conflictReason: reason,
            currentValueAtCheck: liveVal,
          });
          continue;
        }
        if (!validateCellValueForType(c.proposedValue, col.type, col.options)) {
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
        deliveredCount += 1;
        cellOutcomes.push({ rowId: c.rowId, colId: c.colId, status: "delivered" });
        proposalItems.push({
          itemId: `ci_${randomUUID().slice(0, 10)}`,
          tableId: op.tableId,
          rowId: c.rowId,
          colId: c.colId,
          expectedValue: c.expectedValue,
          expectedType: c.expectedType,
          expectedVersion: liveVer,
          proposedValue: c.proposedValue,
          rationale: c.rationale ?? op.rationale,
          status: "pending",
        });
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

      const proposalId = `prop_${randomUUID().slice(0, 12)}`;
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
        proposalId,
        summary: `${actor.handle} proposed ${deliveredCount} table cell edit(s)`,
      });
      return {
        key: op.key,
        op: op.op,
        status: "delivered",
        proposalId,
        cellOutcomes,
      };
    }

    // Wording suggestion on a stable blockId
    if (!op.blockId) {
      return { key: op.key, op: op.op, status: "rejected", reason: "propose_edit requires blockId or tableId+cells." };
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

  private execProposeBlockOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "propose_block" }>,
    now: string,
  ): PageApplyItemResult {
    // Table row proposal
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
      const proposalId = `prop_${randomUUID().slice(0, 12)}`;
      const rowId = op.tableRow.rowId?.trim() || `row_${randomUUID().slice(0, 10)}`;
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
          cells: deepClone(op.tableRow.cells),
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
        proposalId,
        summary: `${actor.handle} proposed adding a table row`,
      });
      return { key: op.key, op: op.op, status: "delivered", proposalId };
    }

    // Multipart / agent-first draft section
    if (Array.isArray(op.draftBlocks) && op.draftBlocks.length > 0) {
      const normalized = op.draftBlocks.map((b) => normalizeNewBlock(b, actor.actorId, now));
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

    // Single block proposal
    if (!op.block) {
      return {
        key: op.key,
        op: op.op,
        status: "rejected",
        reason: "propose_block requires block, draftBlocks, or tableRow.",
      };
    }
    const normalizedBlock = normalizeNewBlock(op.block, actor.actorId, now);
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

  private execUpdateDraftOp(
    page: PageDocumentState,
    actor: PageActor,
    op: Extract<PageApplyOp, { op: "update_draft" }>,
    now: string,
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
    if (op.blocks) {
      blocks.length = 0;
      for (const b of op.blocks) blocks.push(normalizeNewBlock(b, actor.actorId, now));
    }
    if (op.appendBlock) {
      blocks.push(normalizeNewBlock(op.appendBlock, actor.actorId, now));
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
        value: op.patchTableCell.value,
        version: (curCell?.version ?? 0) + 1,
        updatedAt: now,
        updatedBy: actor.actorId,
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
        cells[cid] = { value: val, version: 1, updatedAt: now, updatedBy: actor.actorId };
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
    const comment: PageComment = {
      commentId,
      authorId: actor.actorId,
      authorHandle: actor.handle,
      authorKind: actor.kind,
      text: op.text,
      createdAt: now,
      ...(op.isClarification ? { isClarification: true } : {}),
      ...(op.askId ? { askId: op.askId } : {}),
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
      // If a human replies in an Ask's conversation, reset the 3-turn agent-to-agent counter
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

    const refRes = op.refOpKey ? resultsByKey.get(op.refOpKey) : undefined;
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
    // If human comments on an Ask, reset its agent-to-agent follow-up counter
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
    // Enforce 3-turn agent-to-agent follow-up limit until a human continues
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
      /** Optional subset of tableCellItems itemIds to decide independently. */
      itemIds?: string[];
      /** Required when keeping a draft_section if the editor wants exact-version check. */
      expectedDraftVersion?: number;
      /** Explicit placement when a block_proposal's original insertion point was deleted. */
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

      const proposal = page.proposals[params.proposalId];
      if (!proposal) {
        throw new PageAuthorityError("proposal_not_found", `Proposal "${params.proposalId}" not found.`, 404);
      }

      const now = this.nowIso();

      // Competing editor race: first valid decision wins!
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
          seq: page.seq,
        };
        page.receipts[receiptKey] = {
          opId: params.decisionOpId,
          actorId: actor.actorId,
          pageId,
          payloadHash: pHash,
          response: deepClone(result),
          createdAt: now,
        };
        this.persistPage(pageId);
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
          this.appendChange(page, {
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
            seq: page.seq,
            cellOutcomes: outcomes,
          };
          page.receipts[receiptKey] = {
            opId: params.decisionOpId,
            actorId: actor.actorId,
            pageId,
            payloadHash: pHash,
            response: deepClone(res),
            createdAt: now,
          };
          this.persistPage(pageId);
          return res;
        }

        proposal.status = "declined";
        proposal.decidedBy = actor.actorId;
        proposal.decidedByHandle = actor.handle;
        proposal.decidedAt = now;
        proposal.decisionOpId = params.decisionOpId;
        proposal.updatedAt = now;
        this.appendChange(page, {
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
          seq: page.seq,
        };
        page.receipts[receiptKey] = {
          opId: params.decisionOpId,
          actorId: actor.actorId,
          pageId,
          payloadHash: pHash,
          response: deepClone(res),
          createdAt: now,
        };
        this.persistPage(pageId);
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
            seq: page.seq,
          };
        }
        const blk = page.blocks.find((b) => b.blockId === proposal.blockId);
        if (!blk) {
          proposal.status = "stale";
          proposal.staleInfo = {
            reason: "Target block was deleted.",
            originalQuote: proposal.expectedText ?? "",
            markedAt: now,
          };
          this.persistPage(pageId);
          return {
            ok: false,
            status: "missing_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: "Target block no longer exists.",
            seq: page.seq,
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
          this.persistPage(pageId);
          return {
            ok: false,
            status: "stale_target",
            proposalId: proposal.proposalId,
            decisionOpId: params.decisionOpId,
            deduplicated: false,
            message: "Target passage changed before Keep.",
            seq: page.seq,
          };
        }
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
        appliedAny = true;

        // Recheck competing pending wording suggestions on the same passage/block
        staleProposalIds = this.recheckPendingProposalsAgainstBlocks(
          page,
          [blk.blockId],
          now,
          proposal.proposalId,
        );
      } else if (proposal.kind === "block_proposal" && proposal.proposedBlock) {
        const insertAfter =
          params.insertAfterBlockId !== undefined ? params.insertAfterBlockId : proposal.afterBlockId;
        const blk = deepClone(proposal.proposedBlock);
        blk.updatedAt = now;
        if (insertAfter === null) {
          page.blocks.unshift(blk);
        } else if (typeof insertAfter === "string") {
          const idx = page.blocks.findIndex((b) => b.blockId === insertAfter);
          if (idx >= 0) page.blocks.splice(idx + 1, 0, blk);
          else page.blocks.push(blk);
        } else {
          page.blocks.push(blk);
        }
        appliedAny = true;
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
            seq: page.seq,
          };
        }
        const insertAfter =
          params.insertAfterBlockId !== undefined ? params.insertAfterBlockId : proposal.afterBlockId;
        const clones = deepClone(proposal.draftBlocks);
        if (insertAfter === null) {
          page.blocks.unshift(...clones);
        } else if (typeof insertAfter === "string") {
          const idx = page.blocks.findIndex((b) => b.blockId === insertAfter);
          if (idx >= 0) page.blocks.splice(idx + 1, 0, ...clones);
          else page.blocks.push(...clones);
        } else {
          page.blocks.push(...clones);
        }
        appliedAny = true;
      } else if (proposal.kind === "table_row" && proposal.tableId && proposal.proposedRow) {
        const tableBlock = page.blocks.find(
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
            seq: page.seq,
          };
        }
        const rid = proposal.proposedRow.rowId;
        if (!tableBlock.table.rows[rid]) {
          const cells: Record<string, TableCell> = {};
          for (const [cid, val] of Object.entries(proposal.proposedRow.cells)) {
            cells[cid] = { value: val, version: 1, updatedAt: now, updatedBy: proposal.authorId };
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
        }
        appliedAny = true;
      } else if (proposal.kind === "table_cells" && proposal.tableId && proposal.tableCellItems) {
        const tableBlock = page.blocks.find(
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
            seq: page.seq,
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
          row.cells[item.colId] = {
            value: item.proposedValue,
            version: (liveCell?.version ?? 0) + 1,
            updatedAt: now,
            updatedBy: proposal.authorId,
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
        this.persistPage(pageId);
        return {
          ok: false,
          status: "stale_target",
          proposalId: proposal.proposalId,
          decisionOpId: params.decisionOpId,
          deduplicated: false,
          message: "No compatible changes could be applied.",
          seq: page.seq,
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
      page.updatedAt = now;

      writeStateToYDoc(this.ensureYDoc(pageId, page), page);

      // Commit content update + review decision + acceptance revision checkpoint in ONE transaction
      const rev = this.appendRevision(page, {
        kind: "acceptance",
        summary: `${actor.handle} kept ${proposal.authorHandle}'s contribution`,
        authors: [proposal.authorHandle],
        reviewers: [actor.handle],
        createdBy: actor.actorId,
      });
      this.appendChange(page, {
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
        seq: page.seq,
        revisionId: rev.revisionId,
        ...(staleProposalIds.length > 0 ? { staleProposalIds } : {}),
        ...(cellOutcomes ? { cellOutcomes } : {}),
      };
      page.receipts[receiptKey] = {
        opId: params.decisionOpId,
        actorId: actor.actorId,
        pageId,
        payloadHash: pHash,
        response: deepClone(result),
        createdAt: now,
      };

      this.persistPage(pageId);
      this.opLog("proposal.kept", "ok", { pageId, actorId: actor.actorId, opId: params.decisionOpId });
      this.emitPageEvent(pageId, {
        type: "proposal.decided",
        seq: page.seq,
        docGeneration: page.docGeneration,
        payload: { proposalId: proposal.proposalId, status: result.status, decidedBy: actor.actorId },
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
      const thread = page.commentThreads[commentThreadId];
      if (!thread) throw new PageAuthorityError("comment_not_found", "Comment thread not found.", 404);
      const now = this.nowIso();
      thread.status = "resolved";
      thread.resolvedBy = actor.actorId;
      thread.resolvedAt = now;
      thread.updatedAt = now;
      this.appendChange(page, {
        kind: "comment_resolved",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        commentThreadId,
        quotedText: thread.quotedText,
        summary: `${actor.handle} resolved a comment thread`,
      });
      this.persistPage(pageId);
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
      const thread = page.commentThreads[commentThreadId];
      if (!thread) throw new PageAuthorityError("comment_not_found", "Comment thread not found.", 404);
      const now = this.nowIso();
      thread.status = "open";
      thread.reopenedBy = actor.actorId;
      thread.reopenedAt = now;
      thread.updatedAt = now;
      this.appendChange(page, {
        kind: "comment_reopened",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        commentThreadId,
        quotedText: thread.quotedText,
        summary: `${actor.handle} reopened a comment thread`,
      });
      this.persistPage(pageId);
      return deepClone(thread);
    });
  }

  // -------------------------------------------------------------------------
  // Ask Task Lifecycles & Attempt Fencing
  // -------------------------------------------------------------------------

  async claimTask(pageId: string, taskId: string, attemptId: string): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      const task = page.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      if (task.status === "cancelled" || task.attemptId !== attemptId) {
        throw new PageAuthorityError("attempt_fenced", "Task attempt is cancelled or fenced.", 409);
      }
      const now = this.nowIso();
      task.status = "claimed";
      task.claimedAt = now;
      task.heartbeatAt = now;
      task.disconnected = false;
      task.endedWithoutAnswer = false;
      task.updatedAt = now;
      this.persistPage(pageId);
      return deepClone(task);
    });
  }

  async heartbeatTask(pageId: string, taskId: string, attemptId: string): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      const task = page.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      if (task.status !== "claimed" || task.attemptId !== attemptId) {
        throw new PageAuthorityError("attempt_fenced", "Task is not actively claimed under this attempt.", 409);
      }
      const now = this.nowIso();
      task.heartbeatAt = now;
      task.disconnected = false;
      task.updatedAt = now;
      this.persistPage(pageId);
      return deepClone(task);
    });
  }

  async recordTaskDisconnected(pageId: string, taskId: string): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      const task = page.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      task.disconnected = true;
      task.updatedAt = this.nowIso();
      this.persistPage(pageId);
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
      const task = page.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      if (task.attemptId !== attemptId) {
        throw new PageAuthorityError("attempt_fenced", "Attempt is already fenced.", 409);
      }
      if (task.status === "answered" || task.status === "cancelled") {
        return deepClone(task);
      }
      task.status = "failed";
      task.endedWithoutAnswer = true;
      task.failureReason = reason ?? "Ended without an answer";
      task.updatedAt = this.nowIso();
      this.persistPage(pageId);
      return deepClone(task);
    });
  }

  async cancelTask(actor: PageActor, pageId: string, taskId: string): Promise<PageAskTask> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "decide");
      const task = page.tasks[taskId];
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
      this.appendChange(page, {
        kind: "ask_cancelled",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        askId: task.askId,
        taskId: task.taskId,
        summary: `${actor.handle} cancelled Ask for ${task.recipientHandle}`,
      });
      this.persistPage(pageId);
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
      const task = page.tasks[taskId];
      if (!task) throw new PageAuthorityError("task_not_found", "Task not found.", 404);
      if (task.status === "answered") {
        throw new PageAuthorityError("already_answered", "Task is already answered.", 409);
      }
      const ask = page.asks[task.askId];
      if (!ask) throw new PageAuthorityError("ask_not_found", "Parent Ask not found.", 404);

      const now = this.nowIso();
      // Fence prior attempt so late results from it cannot land
      task.fencedAttemptIds.push(task.attemptId);
      const freshAttemptId = `att_${randomUUID().slice(0, 12)}`;
      task.attemptId = freshAttemptId;
      task.attemptNumber += 1;
      task.status = "waiting_to_deliver";
      task.disconnected = false;
      task.endedWithoutAnswer = false;
      task.failureReason = undefined;
      task.updatedAt = now;
      this.persistPage(pageId);
      this.opLog("ask_task.retried", "ok", { pageId, actorId: actor.actorId });
      return {
        task: deepClone(task),
        dispatchIntent: {
          taskId: task.taskId,
          askId: task.askId,
          pageId,
          recipientId: task.recipientId,
          recipientHandle: task.recipientHandle,
          attemptId: freshAttemptId,
          instruction: ask.instruction,
        },
      };
    });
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

  /**
   * Unrelated thread run completion NEVER closes or modifies open Page Ask tasks.
   * Exposed so daemon lifecycle hooks can call it safely.
   */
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
      const current = page.readCursors[actor.actorId]?.lastSeenSeq ?? 0;
      const clamped = Math.max(current, Math.min(Math.floor(upToSeq), page.seq));
      page.readCursors[actor.actorId] = {
        actorId: actor.actorId,
        lastSeenSeq: clamped,
        updatedAt: this.nowIso(),
      };
      this.persistPage(pageId);
      return { lastSeenSeq: clamped, headSeq: page.seq };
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
      const rev = this.appendRevision(page, {
        kind: "milestone",
        name: params.name.trim(),
        summary: params.summary?.trim() || `Saved milestone "${params.name.trim()}"`,
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
      this.appendChange(page, {
        kind: "revision_named",
        actorId: actor.actorId,
        actorHandle: actor.handle,
        revisionId: rev.revisionId,
        summary: `${actor.handle} named revision "${rev.name}"`,
      });
      this.persistPage(pageId);
      return deepClone(rev);
    });
  }

  listRevisions(actor: PageActor, pageId: string): PageRevision[] {
    const page = this.requirePage(pageId);
    this.assertAccess(actor, page, "read");
    return deepClone(page.revisions);
  }

  getRevision(actor: PageActor, pageId: string, revisionId: string): PageRevision {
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

      // Head-moved guard: require owner to confirm against exact head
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

      const now = this.nowIso();
      // 1. Record pre-restore checkpoint
      const preRestoreRev = this.appendRevision(page, {
        kind: "milestone",
        summary: "Pre-restore checkpoint",
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });

      // 2. Apply block-by-block diff keyed by stable blockId (unchanged blocks retain version/identity)
      const currentById = new Map(page.blocks.map((b) => [b.blockId, b]));
      const restoredBlocks: PageBlock[] = targetRev.blockSnapshots.map((snap) => {
        const cur = currentById.get(snap.blockId);
        if (cur) {
          const curNorm = { ...cur, version: 0, updatedAt: "", updatedBy: "" };
          const snapNorm = { ...snap, version: 0, updatedAt: "", updatedBy: "" };
          if (deepEqual(curNorm, snapNorm)) {
            return cur; // Unchanged block preserves exact version/anchors
          }
          return {
            ...deepClone(snap),
            version: cur.version + 1,
            updatedAt: now,
            updatedBy: actor.actorId,
          };
        }
        return {
          ...deepClone(snap),
          version: snap.version + 1,
          updatedAt: now,
          updatedBy: actor.actorId,
        };
      });

      const restoredIds = new Set(restoredBlocks.map((b) => b.blockId));
      for (const cur of page.blocks) {
        if (!restoredIds.has(cur.blockId)) {
          this.markCommentsForDeletedBlock(page, cur.blockId);
        }
      }

      page.title = targetRev.title;
      page.blocks = restoredBlocks;
      // 3. Increment docGeneration to fence older offline Yjs batches
      page.docGeneration += 1;
      page.updatedAt = now;

      // 4. Recheck pending anchors against restored content (preserving access/comments/decisions/history)
      this.recheckPendingProposalsAgainstBlocks(page, Array.from(changedIds), now);

      writeStateToYDoc(this.ensureYDoc(pageId, page), page);

      // 5. Append restore revision
      const restoreRev = this.appendRevision(page, {
        kind: "restore",
        summary: `${actor.handle} restored revision ${targetRev.name ?? targetRev.revisionId}`,
        authors: [actor.handle],
        reviewers: [],
        createdBy: actor.actorId,
      });
      this.appendChange(page, {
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
        seq: page.seq,
        docGeneration: page.docGeneration,
        preRestoreRevisionId: preRestoreRev.revisionId,
        restoreRevisionId: restoreRev.revisionId,
        currentHeadSeq: page.seq,
        blockDiff,
        affectedPendingProposals,
      };
      page.receipts[receiptKey] = {
        opId: params.opId,
        actorId: actor.actorId,
        pageId,
        payloadHash: pHash,
        response: deepClone(result),
        createdAt: now,
      };
      this.persistPage(pageId);
      this.emitPageEvent(pageId, {
        type: "revision.restored",
        seq: page.seq,
        docGeneration: page.docGeneration,
        payload: { restoreRevisionId: restoreRev.revisionId, changedBlockIds: Array.from(changedIds) },
      });
      return result;
    });
  }

  async archivePage(actor: PageActor, pageId: string, archived: boolean): Promise<{ archived: boolean }> {
    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "owner");
      page.archived = archived;
      page.archivedAt = archived ? this.nowIso() : undefined;
      page.archivedBy = archived ? actor.actorId : undefined;
      page.updatedAt = this.nowIso();
      this.persistPage(pageId);
      return { archived: page.archived };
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

    return this.withPageLock(pageId, () => {
      const page = this.requirePage(pageId);
      this.assertAccess(actor, page, "human_edit");
      this.assertNotArchived(page);

      const hash = sha256Hex(params.bytes);
      const assetPath = join(this.assetsDir, hash);
      if (!existsSync(assetPath)) {
        atomicWriteFile(assetPath, params.bytes);
      }
      const meta: PageAssetMeta = {
        hash,
        mimeType: params.mimeType as AllowedImageMimeType,
        sizeBytes: params.bytes.byteLength,
        ...(params.width !== undefined ? { width: params.width } : {}),
        ...(params.height !== undefined ? { height: params.height } : {}),
        uploadedBy: actor.actorId,
        uploadedAt: this.nowIso(),
      };
      page.assets[hash] = meta;
      this.persistPage(pageId);
      this.opLog("asset.stored", "ok", { pageId, actorId: actor.actorId });
      return deepClone(meta);
    });
  }

  readAsset(
    actor: PageActor,
    pageId: string,
    hash: string,
  ): { meta: PageAssetMeta; bytes: Buffer } {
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
          lines.push(`![${blk.altText}](assets/${blk.assetHash})`, "");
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
              const v = row.cells[c.colId]?.value;
              return v === undefined || v === null ? "" : String(v).replace(/\|/g, "\\|");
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
    const pages: PageBackupBundle["pages"] = {};
    for (const [pageId, state] of this.pages.entries()) {
      const ydoc = this.ensureYDoc(pageId, state);
      const yjsUpdateBase64 = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
      pages[pageId] = {
        state: deepClone(state),
        yjsUpdateBase64,
      };
    }
    const assets: Record<string, string> = {};
    if (existsSync(this.assetsDir)) {
      for (const file of readdirSync(this.assetsDir)) {
        if (file.endsWith(".tmp")) continue;
        assets[file] = readFileSync(join(this.assetsDir, file)).toString("base64");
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
  }

  restoreBackup(bundle: PageBackupBundle): { pageCount: number; assetCount: number } {
    if (bundle.formatVersion !== 1) {
      throw new PageAuthorityError("unsupported_backup_version", "Unsupported backup formatVersion.", 400);
    }

    // Clear existing disk state cleanly
    if (existsSync(this.pagesDir)) rmSync(this.pagesDir, { recursive: true, force: true });
    if (existsSync(this.assetsDir)) rmSync(this.assetsDir, { recursive: true, force: true });
    mkdirSync(this.pagesDir, { recursive: true });
    mkdirSync(this.assetsDir, { recursive: true });

    this.pages.clear();
    this.ydocs.clear();
    this.threadBindings.clear();
    this.standingAdmissions.clear();
    this.workspaceFallbackOwners.clear();

    for (const [k, v] of Object.entries(bundle.standingAdmissions ?? {})) {
      this.standingAdmissions.set(k, deepClone(v));
    }
    for (const [k, v] of Object.entries(bundle.workspaceFallbackOwners ?? {})) {
      this.workspaceFallbackOwners.set(k, deepClone(v));
    }
    for (const [k, v] of Object.entries(bundle.threadBindings ?? {})) {
      this.threadBindings.set(k, v);
    }
    for (const [hash, b64] of Object.entries(bundle.assets ?? {})) {
      atomicWriteFile(join(this.assetsDir, hash), Buffer.from(b64, "base64"));
    }
    for (const [pageId, entry] of Object.entries(bundle.pages ?? {})) {
      const state = deepClone(entry.state);
      const ydoc = new Y.Doc();
      const raw = Buffer.from(entry.yjsUpdateBase64, "base64");
      if (raw.length > 0) Y.applyUpdate(ydoc, new Uint8Array(raw));
      this.pages.set(pageId, state);
      this.ydocs.set(pageId, ydoc);
      this.persistPage(pageId);
    }
    this.persistIndex();
    this.opLog("backup.restored", "ok");
    return {
      pageCount: Object.keys(bundle.pages ?? {}).length,
      assetCount: Object.keys(bundle.assets ?? {}).length,
    };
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
    if (page.revokedActorIds?.includes(actorId)) return null;
    if (page.members[actorId]) return page.members[actorId]!;
    if (page.visibility === "thread" && page.threadBinding?.teamId) {
      const standing = this.standingAdmissions.get(page.threadBinding.teamId);
      const ag = standing?.agents.find((a) => a.actorId === actorId);
      if (ag && standing) {
        return {
          actorId: ag.actorId,
          kind: "agent",
          handle: ag.handle,
          displayName: ag.displayName,
          role: "admitted_agent",
          harness: ag.harness,
          addedAt: standing.grantedAt,
          addedBy: standing.grantedBy,
          inheritedFromTeam: standing.teamId,
        };
      }
    }
    return null;
  }

  private appendChange(
    page: PageDocumentState,
    input: {
      kind: PageChangeKind;
      actorId: string;
      actorHandle: string;
      summary: string;
      blockId?: string;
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
      if (prop.kind === "wording_suggestion" && prop.blockId && changedSet.has(prop.blockId)) {
        const blk = page.blocks.find((b) => b.blockId === prop.blockId);
        const currentText = blk ? extractBlockText(blk) : undefined;
        if (!blk || (prop.expectedText && !currentText!.includes(prop.expectedText))) {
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
        const bNorm = { ...b, version: 0, updatedAt: "", updatedBy: "" };
        const aNorm = { ...a, version: 0, updatedAt: "", updatedBy: "" };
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

  /** Internal test/server helper to inspect a materialized page's state directly. */
  getPageStateInternal(pageId: string): PageDocumentState | undefined {
    const p = this.pages.get(pageId);
    return p ? deepClone(p) : undefined;
  }

  /**
   * Re-verifies live actor membership/admission on a page (used by Level 2 Code Mode
   * both before host commit and before releasing any read-only result to the caller).
   */
  verifyLiveAccess(
    actor: PageActor,
    params: { pageId?: string; threadBinding?: ThreadBinding },
    capability: "read" | "agent_write",
  ): { pageId: string; materialized: boolean } {
    this.assertNotWorkHelper(actor);
    const pageId =
      params.pageId ??
      (params.threadBinding
        ? (this.threadBindings.get(threadBindingKey(params.threadBinding)) ??
          deterministicThreadPageId(params.threadBinding))
        : "");
    if (!pageId) {
      throw new PageAuthorityError("invalid_request", "pageId or threadBinding is required.", 400);
    }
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

  /**
   * Looks up a durable `page_run` receipt BEFORE spawning a QuickJS worker.
   * Checks live access first; returns stored receipt if `(actorId, pageId, opId, requestHash)`
   * matches, or throws 409 `idempotency_payload_mismatch` if reused with a different request.
   */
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

  /** Persists a durable `page_run` receipt on disk so retries survive daemon/store restarts. */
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
      page.runReceipts = page.runReceipts ?? {};
      const key = `${actor.actorId}::${params.opId}`;
      const existing = page.runReceipts[key];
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
      page.runReceipts[key] = {
        opId: params.opId,
        actorId: actor.actorId,
        pageId: page.pageId,
        requestHash: params.requestHash,
        result: deepClone(params.result),
        createdAt: this.nowIso(),
      };
      this.persistPage(page.pageId);
    });
  }
}
