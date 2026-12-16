export type PageRole = "owner" | "editor" | "viewer" | "admitted_agent";

export type ActorKind = "human" | "agent";

export interface PageActor {
  actorId: string;
  kind: ActorKind;
  handle: string;
  displayName?: string;
  /** Harness identifier when kind === "agent" (e.g. "claude", "codex", "agy", "grok"). */
  harness?: string;
  /** Session ID when kind === "agent". */
  sessionId?: string;
  /** Session kind (e.g. "persistent" | "work"). Ephemeral work helpers are never allowed. */
  sessionKind?: string;
  /** Team ID if the agent or human is acting within a team scope. */
  teamId?: string;
  /**
   * Delivery / transcript audience scope for an agent session.
   * For private pages, if `audienceScope` is not strictly isolated to the target page
   * (i.e. `isolatedPageId !== pageId` when `audienceScope !== "page_isolated"`),
   * admission is rejected unless isolation is configured.
   */
  audienceScope?: "team" | "workspace" | "page_isolated";
  isolatedPageId?: string;
}

export interface PageMember {
  actorId: string;
  kind: ActorKind;
  handle: string;
  displayName?: string;
  role: PageRole;
  harness?: string;
  addedAt: string;
  addedBy: string;
  /** Whether this membership is an explicit page grant ("direct") or dynamically inherited from a team ("inherited"). */
  source?: "direct" | "inherited";
  /** Team ID when inherited from a StandingTeamAdmission rather than an explicit page grant. */
  inheritedFromTeam?: string;
  /** Required for admitted agents on private / narrower-audience pages. */
  isolatedSessionRequired?: boolean;
  isolatedSessionId?: string;
}

export interface StandingTeamAdmission {
  teamId: string;
  workspaceId: string;
  agents: Array<{
    actorId: string;
    handle: string;
    displayName?: string;
    harness: string;
    /** Native Board profile, or null for a local-only session. Older rosters omit this field. */
    boardProfile?: string | null;
    /** Whether this harness supports page-scoped isolated sessions for private pages. */
    supportsIsolation?: boolean;
  }>;
  /** Designated human operator who owns agent-first pages started while humans are offline. */
  designatedHumanOwner: {
    actorId: string;
    handle: string;
    displayName?: string;
  };
  /** Authorized human audience of the team (and their default role on team thread pages). */
  humanMembers: Array<{
    actorId: string;
    handle: string;
    displayName?: string;
    role: "editor" | "viewer";
  }>;
  grantedBy: string;
  grantedAt: string;
}

export interface PageInvite {
  inviteId: string;
  pageId: string;
  token: string;
  invitedUserId: string;
  invitedHandle: string;
  role: "editor" | "viewer";
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  revokedBy?: string;
  redeemedAt?: string;
  redeemedBy?: string;
}

export interface ThreadBinding {
  workspaceId: string;
  source: string;
  threadId: string;
  teamId?: string;
  threadTitle?: string;
}

export interface FirstDraftNotice {
  status: "pending" | "posted";
  pageId: string;
  threadId: string;
  channel: string;
  teamId?: string;
  title: string;
  authorId: string;
  authorHandle: string;
  triggeredAt: string;
  postedAt?: string;
  messageId?: string;
}

// ---------------------------------------------------------------------------
// Document Block & First-Class Table Model
// ---------------------------------------------------------------------------

export type TableColumnType = "text" | "number" | "checkbox" | "status" | "link" | "participant";

export interface TableColumn {
  colId: string;
  name: string;
  type: TableColumnType;
  options?: string[];
  width?: number;
}

export interface TableCellConflict {
  value: unknown;
  authorId: string;
  authorHandle: string;
  recordedAt: string;
}

export interface TableCell {
  value: unknown;
  version: number;
  updatedAt: string;
  updatedBy: string;
  /** Durable stewardship flag: true once an authenticated human creates or edits this cell. */
  humanTouched?: boolean;
  /**
   * Preserved when simultaneous incompatible offline edits hit a single-value cell
   * (`status`, `checkbox`, `number`, `link`, `participant`) so an editor can resolve them.
   */
  conflicts?: TableCellConflict[];
}

export interface TableRow {
  rowId: string;
  cells: Record<string, TableCell>;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

export interface TableData {
  tableId: string;
  title?: string;
  columns: TableColumn[];
  rows: Record<string, TableRow>;
  /** Shared canonical row order, strictly separate from row identity. */
  rowOrder: string[];
}

export interface BaseBlock {
  blockId: string;
  version: number;
  updatedAt: string;
  updatedBy: string;
  /** Durable stewardship flag: true once an authenticated human creates or edits this block. */
  humanTouched?: boolean;
}

export interface ParagraphBlock extends BaseBlock {
  type: "paragraph";
  text: string;
}

export interface HeadingBlock extends BaseBlock {
  type: "heading";
  level: 1 | 2 | 3;
  text: string;
}

export interface ListBlock extends BaseBlock {
  type: "list";
  ordered: boolean;
  items: string[];
}

export interface CodeBlock extends BaseBlock {
  type: "code";
  language?: string;
  code: string;
}

export interface CalloutBlock extends BaseBlock {
  type: "callout";
  tone?: "info" | "warn" | "success" | "danger";
  title?: string;
  text: string;
}

export interface OptionItem {
  optionId: string;
  title: string;
  body: string;
  pros?: string[];
  cons?: string[];
}

export interface OptionsBlock extends BaseBlock {
  type: "options";
  items: OptionItem[];
}

export interface DiagramBlock extends BaseBlock {
  type: "diagram";
  /** Declarative diagram only (Mermaid or labelled text — never executable HTML/JS). */
  format: "mermaid" | "labelled_text";
  source: string;
  /** Accessible text equivalent included in exports and screen readers. */
  textEquivalent: string;
  caption?: string;
}

export interface ImageBlock extends BaseBlock {
  type: "image";
  assetHash: string;
  altText: string;
  mimeType: AllowedImageMimeType;
  width?: number;
  height?: number;
  caption?: string;
}

export interface TableBlock extends BaseBlock {
  type: "table";
  table: TableData;
}

export type PageBlock =
  | ParagraphBlock
  | HeadingBlock
  | ListBlock
  | CodeBlock
  | CalloutBlock
  | OptionsBlock
  | DiagramBlock
  | ImageBlock
  | TableBlock;

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface ImageBlockInputBase {
  type: "image";
  blockId?: string;
  humanTouched?: boolean;
  altText: string;
  mimeType?: AllowedImageMimeType;
  width?: number;
  height?: number;
  caption?: string;
}

export type ImageBlockInput =
  | (ImageBlockInputBase & { assetHash: string; bytesBase64?: never; filePath?: never })
  | (ImageBlockInputBase & { bytesBase64: string; assetHash?: never; filePath?: never })
  | (ImageBlockInputBase & {
      /** Caller/CLI/MCP-only local file path; resolved to `bytesBase64` by `hq2d`/CLI and rejected by `PageAuthorityStore`. */
      filePath: string;
      assetHash?: never;
      bytesBase64?: never;
    });

export type PageBlockInput =
  | (DistributiveOmit<
      Exclude<PageBlock, ImageBlock>,
      "blockId" | "version" | "updatedAt" | "updatedBy"
    > & {
      blockId?: string;
    })
  | ImageBlockInput;

export type AllowedImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface PageAssetMeta {
  hash: string;
  mimeType: AllowedImageMimeType;
  sizeBytes: number;
  width?: number;
  height?: number;
  uploadedBy: string;
  uploadedAt: string;
}

// ---------------------------------------------------------------------------
// Proposals, Drafts, Comments, Asks & Tasks
// ---------------------------------------------------------------------------

export type ProposalKind =
  | "wording_suggestion"
  | "block_proposal"
  | "block_deletion"
  | "draft_section"
  | "table_cells"
  | "table_row";

export type ProposalStatus = "pending" | "kept" | "declined" | "stale";

export interface OpaqueRangeAnchor {
  blockId: string;
  anchor: string;
  quotedText: string;
}

export interface TableCellProposalItem {
  itemId: string;
  tableId: string;
  rowId: string;
  colId: string;
  expectedValue: unknown;
  expectedType: TableColumnType;
  expectedVersion?: number;
  proposedValue: unknown;
  rationale?: string;
  status: "pending" | "kept" | "declined" | "stale" | "missing_target";
  conflictReason?: string;
  currentValueAtCheck?: unknown;
  decidedBy?: string;
  decidedAt?: string;
}

export interface DraftRevision {
  version: number;
  updatedAt: string;
  updatedBy: string;
  authorHandle: string;
  blocks: PageBlock[];
  summary?: string;
}

export interface PageProposal {
  proposalId: string;
  pageId: string;
  kind: ProposalKind;
  status: ProposalStatus;
  authorId: string;
  authorHandle: string;
  authorKind: ActorKind;
  /** Human who requested the contribution (if any). */
  requesterId?: string;
  rationale?: string;
  createdAt: string;
  updatedAt: string;
  /** Optional Ask/Task binding if this proposal answers an Ask. */
  answerFor?: {
    askId: string;
    taskId: string;
    attemptId: string;
  };
  // wording_suggestion fields
  blockId?: string;
  anchor?: string;
  expectedText?: string;
  expectedVersion?: number;
  proposedText?: string;
  /** Preserved when wording suggestion becomes stale after target edit. */
  staleInfo?: {
    reason: string;
    originalQuote: string;
    currentText?: string;
    markedAt: string;
  };
  // block_proposal / draft_section fields
  afterBlockId?: string | null;
  missingInsertionPoint?: boolean;
  proposedBlock?: PageBlock;
  draftBlocks?: PageBlock[];
  draftVersion?: number;
  draftHistory?: DraftRevision[];
  // table_cells fields
  tableCellItems?: TableCellProposalItem[];
  // table_row fields
  tableId?: string;
  proposedRow?: {
    rowId: string;
    cells: Record<string, unknown>;
    afterRowId?: string | null;
  };
  // Decision metadata
  decidedBy?: string;
  decidedByHandle?: string;
  decidedAt?: string;
  decisionOpId?: string;
  decisionMessage?: string;
}

export interface PageComment {
  commentId: string;
  authorId: string;
  authorHandle: string;
  authorKind: ActorKind;
  text: string;
  createdAt: string;
  /** True when posted as a clarifying question on an Ask (never closes the Ask). */
  isClarification?: boolean;
  askId?: string;
}

/** Service-only references. Historical comments without an outbox entry stay on the Page. */
export interface PageCommentDeliveryRef {
  pageId: string;
  commentId: string;
}

export interface PageCommentDelivery extends PageCommentDeliveryRef {
  threadBinding: ThreadBinding;
  commentThreadId: string;
  authorId: string;
  authorHandle: string;
  authorKind: ActorKind;
  /** Authenticated session at commit time. Used to verify the agent's live Board identity. */
  authorSessionId?: string;
  text: string;
  quotedText: string;
  isReply: boolean;
  createdAt: string;
  /** Live Page members eligible to receive this content in their ordinary agent session. */
  agentActorIds: string[];
}

export interface PageCommentThread {
  commentThreadId: string;
  pageId: string;
  blockId?: string;
  anchor?: string;
  rowId?: string;
  /** Preserved quote so the thread stays readable/replyable/resolvable if the block is deleted. */
  quotedText: string;
  blockDeleted?: boolean;
  status: "open" | "resolved";
  resolvedBy?: string;
  resolvedAt?: string;
  reopenedBy?: string;
  reopenedAt?: string;
  askId?: string;
  comments: PageComment[];
  createdAt: string;
  updatedAt: string;
}

export type AskTaskStatus =
  | "waiting_to_deliver"
  | "claimed"
  | "answered"
  | "cancelled"
  | "failed";

export interface PageAskTask {
  taskId: string;
  askId: string;
  pageId: string;
  recipientId: string;
  recipientHandle: string;
  status: AskTaskStatus;
  attemptId: string;
  attemptNumber: number;
  /** Fenced attempt IDs from previous retried attempts. */
  fencedAttemptIds: string[];
  createdAt: string;
  updatedAt: string;
  claimedAt?: string;
  /** Unique lease owner token for the active `PageAskBridge` instance that claimed this attempt. */
  claimedBy?: string;
  heartbeatAt?: string;
  disconnected?: boolean;
  endedWithoutAnswer?: boolean;
  failureReason?: string;
  cancelledBy?: string;
  cancelledAt?: string;
  answeredAt?: string;
  answerContributionId?: string;
  /**
   * Number of consecutive agent-to-agent follow-up turns in this Ask conversation.
   * Stops after 3 until a human continues.
   */
  agentTurnCount: number;
}

export interface PageAsk {
  askId: string;
  pageId: string;
  requesterId: string;
  requesterHandle: string;
  requesterKind: ActorKind;
  instruction: string;
  blockId?: string;
  anchor?: string;
  quotedText?: string;
  expectedVersion?: number;
  tableId?: string;
  /** Durable row IDs captured at selection time (immune to sort/filter/column renames). */
  targetRowIds?: string[];
  /** Optional anchor to a pending proposal/draft. */
  proposalId?: string;
  commentThreadId?: string;
  /** Number of consecutive agent-to-agent turns since the last human contribution. */
  agentTurnCount: number;
  createdAt: string;
  taskIds: string[];
}

// ---------------------------------------------------------------------------
// Revisions, Changes & Operation Receipts
// ---------------------------------------------------------------------------

export type RevisionKind =
  | "initial"
  | "inactivity"
  | "interval"
  | "acceptance"
  | "milestone"
  | "restore"
  | "agent_draft"
  | "agent_edit";

export interface PageRevision {
  revisionId: string;
  pageId: string;
  seq: number;
  docGeneration: number;
  kind: RevisionKind;
  name?: string;
  summary: string;
  title: string;
  blockSnapshots: PageBlock[];
  authors: string[];
  reviewers: string[];
  createdAt: string;
  createdBy: string;
}

export type PageChangeKind =
  | "page_created"
  | "human_edit"
  | "agent_draft"
  | "agent_edit"
  | "proposal_created"
  | "draft_updated"
  | "proposal_kept"
  | "proposal_declined"
  | "proposal_stale"
  | "comment_added"
  | "comment_resolved"
  | "comment_reopened"
  | "ask_created"
  | "ask_answered"
  | "ask_cancelled"
  | "revision_named"
  | "revision_restored"
  | "member_changed"
  | "table_conflict";

export interface PageChangeEvent {
  seq: number;
  pageId: string;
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
  createdAt: string;
}

export interface PersonalReadCursor {
  actorId: string;
  lastSeenSeq: number;
  updatedAt: string;
}

export interface OperationReceipt {
  opId: string;
  actorId: string;
  pageId: string;
  payloadHash: string;
  response: unknown;
  createdAt: string;
}

export interface PageRunReceipt {
  opId: string;
  actorId: string;
  pageId: string;
  requestHash: string;
  result: PageRunResult;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Top-level Page State
// ---------------------------------------------------------------------------

export interface PageDocumentState {
  pageId: string;
  workspaceId: string;
  title: string;
  visibility: "thread" | "private";
  threadBinding?: ThreadBinding;
  /** Set by the authority when a public Page client supplied the initial binding. */
  unverifiedThreadBinding?: boolean;
  ownerId: string;
  archived: boolean;
  archivedAt?: string;
  archivedBy?: string;
  /** Monotonic server sequence incremented on every committed change. */
  seq: number;
  /** Incremented on every Restore to fence stale offline Yjs updates. */
  docGeneration: number;
  createdAt: string;
  updatedAt: string;
  lastHumanEditAt?: string;
  lastCheckpointAt?: string;
  blocks: PageBlock[];
  members: Record<string, PageMember>;
  /** Explicitly revoked actorIds on this page (prevents falling back to standing team admission). */
  revokedActorIds?: string[];
  invites: Record<string, PageInvite>;
  proposals: Record<string, PageProposal>;
  commentThreads: Record<string, PageCommentThread>;
  /** Only undelivered Board comments, keyed by committed comment ID. */
  pendingCommentDeliveries?: Record<string, {
    commentThreadId: string;
    authorSessionId?: string;
    claim?: { id: string; expiresAt: number };
  }>;
  asks: Record<string, PageAsk>;
  tasks: Record<string, PageAskTask>;
  revisions: PageRevision[];
  changes: PageChangeEvent[];
  readCursors: Record<string, PersonalReadCursor>;
  assets: Record<string, PageAssetMeta>;
  receipts: Record<string, OperationReceipt>;
  runReceipts?: Record<string, PageRunReceipt>;
  /** Durable pointer state for posting a single credential-free notice on the first accepted draft contribution. */
  firstDraftNotice?: FirstDraftNotice;
  /** Canonical base64-encoded Yjs document state committed atomically with this page record. */
  yjsStateBase64?: string;
}

/** Returned when opening a thread tab that has not been materialized yet. */
export interface ThreadPageResolution {
  materialized: boolean;
  pageId: string;
  title: string;
  workspaceId: string;
  threadBinding: ThreadBinding;
  audiencePreview: Array<{
    actorId: string;
    handle: string;
    kind: ActorKind;
    role: PageRole;
    harness?: string;
  }>;
  page?: PageReadResult;
}

// ---------------------------------------------------------------------------
// Agent & Room Service Command Contracts (page_read, page_apply, page_run)
// ---------------------------------------------------------------------------

export interface PageReadRequest {
  pageId?: string;
  threadId?: string;
  threadBinding?: ThreadBinding;
  includeBlocks?: boolean;
  blockIds?: string[];
  tableId?: string;
  rowIds?: string[];
  includeProposals?: boolean;
  includeComments?: boolean;
  includeAsks?: boolean;
  sinceSeq?: number;
}

export interface PageReadResult {
  pageId: string;
  materialized: boolean;
  title: string;
  visibility: "thread" | "private";
  ownerId: string;
  archived: boolean;
  seq: number;
  docGeneration: number;
  threadBinding?: ThreadBinding;
  /** Board destination for new ordinary comments, when this Page has a trusted thread binding. */
  commentBoardChannel?: string;
  blocks: PageBlock[];
  proposals?: PageProposal[];
  commentThreads?: PageCommentThread[];
  asks?: PageAsk[];
  tasks?: PageAskTask[];
  changesSince?: PageChangeEvent[];
  members?: Array<{
    actorId: string;
    handle: string;
    kind: ActorKind;
    role: PageRole;
    harness?: string;
    boardMention?: string;
  }>;
}

export interface AnswerForRef {
  askId: string;
  taskId: string;
  attemptId: string;
}

export interface PageApplyOpBase {
  key: string;
  dependsOn?: string[];
  answerFor?: AnswerForRef;
}

export interface ProposeEditOp extends PageApplyOpBase {
  op: "propose_edit";
  /** When true, always stage for human review even on non-human-touched scope. Defaults to false. */
  forceProposal?: boolean;
  /** For wording_suggestion on a text block */
  blockId?: string;
  anchor?: string;
  expectedText?: string;
  expectedVersion?: number;
  proposedText?: string;
  /** For table_cells batch proposal */
  tableId?: string;
  cells?: Array<{
    rowId: string;
    colId: string;
    expectedValue: unknown;
    expectedType: TableColumnType;
    expectedVersion?: number;
    proposedValue: unknown;
    rationale?: string;
  }>;
  rationale?: string;
  requesterId?: string;
}

export interface ProposeBlockOp extends PageApplyOpBase {
  op: "propose_block";
  /** When true, always stage for human review instead of landing directly on the live canvas. Defaults to false. */
  forceProposal?: boolean;
  afterBlockId?: string | null;
  block?: PageBlockInput;
  /** Or propose adding a complete row to an existing table */
  tableRow?: {
    tableId: string;
    rowId?: string;
    cells: Record<string, unknown>;
    afterRowId?: string | null;
  };
  /** Or start a new multipart draft_section */
  draftBlocks?: PageBlockInput[];
  rationale?: string;
  requesterId?: string;
}

export interface DeleteBlockOp extends PageApplyOpBase {
  op: "delete_block";
  blockId: string;
  expectedVersion?: number;
  expectedText?: string;
  rationale?: string;
  /** When true, always stage a `block_deletion` proposal for human review. Defaults to false. */
  forceProposal?: boolean;
  requesterId?: string;
}

export interface UpdateDraftOp extends PageApplyOpBase {
  op: "update_draft";
  proposalId: string;
  expectedDraftVersion: number;
  /** Replace draft blocks, append a block, or patch a table cell inside the draft. */
  blocks?: PageBlockInput[];
  appendBlock?: PageBlockInput;
  patchTableCell?: {
    tableId: string;
    rowId: string;
    colId: string;
    expectedValue?: unknown;
    expectedType?: TableColumnType;
    value: unknown;
  };
  addTableRow?: {
    tableId: string;
    rowId?: string;
    cells: Record<string, unknown>;
  };
  summary?: string;
}

export interface CommentOp extends PageApplyOpBase {
  op: "comment";
  commentThreadId?: string;
  blockId?: string;
  anchor?: string;
  rowId?: string;
  quotedText?: string;
  text: string;
  /** Optional reference to an earlier op key in the same batch (e.g. proposal created by key). */
  refOpKey?: string;
  /** True when asking a clarifying question on an Ask without closing the task. */
  isClarification?: boolean;
  askId?: string;
}

export interface AskPeerOp extends PageApplyOpBase {
  op: "ask_peer";
  recipientIds: string[];
  instruction: string;
  blockId?: string;
  anchor?: string;
  quotedText?: string;
  expectedVersion?: number;
  tableId?: string;
  targetRowIds?: string[];
  proposalId?: string;
  /** Reference an earlier op key in the same batch whose created proposal/block this Ask targets. */
  refOpKey?: string;
  /** Parent askId when this is an agent-to-agent follow-up (enforces 3-turn cap). */
  parentAskId?: string;
}

export type PageApplyOp =
  | ProposeEditOp
  | ProposeBlockOp
  | DeleteBlockOp
  | UpdateDraftOp
  | CommentOp
  | AskPeerOp;

export interface PageApplyRequest {
  pageId?: string;
  threadId?: string;
  threadBinding?: ThreadBinding;
  opId: string;
  ops: PageApplyOp[];
  /** Optional requester human actorId if an agent is starting a thread page on a human's behalf. */
  requesterId?: string;
}

export type PageApplyItemStatus =
  | "delivered"
  | "stale_target"
  | "missing_target"
  | "skipped_dependency"
  | "attempt_fenced"
  | "rejected";

export interface PageApplyItemResult {
  key: string;
  op: PageApplyOp["op"];
  status: PageApplyItemStatus;
  reason?: string;
  proposalId?: string;
  draftVersion?: number;
  /** True when the operation (or part of a mixed table_cells batch) landed directly on the live canvas. */
  appliedLive?: boolean;
  blockIds?: string[];
  revisionId?: string;
  commentThreadId?: string;
  commentId?: string;
  askId?: string;
  taskIds?: string[];
  /** For table_cells proposals with partial compatibility or conflicts */
  cellOutcomes?: Array<{
    rowId: string;
    colId: string;
    status: "delivered" | "stale_target" | "missing_target";
    disposition?: "applied_live" | "proposed";
    reason?: string;
    currentValue?: unknown;
  }>;
}

export interface PostCommitDispatchIntent {
  taskId: string;
  askId: string;
  pageId: string;
  recipientId: string;
  recipientHandle: string;
  attemptId: string;
  instruction: string;
  createdAt?: string;
}

export interface PageApplyReceipt {
  ok: boolean;
  pageId: string;
  opId: string;
  actorId: string;
  seq: number;
  docGeneration: number;
  deduplicated: boolean;
  materialized?: boolean;
  firstDraftNoticePending?: boolean;
  results: PageApplyItemResult[];
  dispatchIntents: PostCommitDispatchIntent[];
}

export interface PageRunRequest {
  pageId?: string;
  threadId?: string;
  threadBinding?: ThreadBinding;
  opId: string;
  code: string;
  /** Optional structured input exposed inside the sandbox as `input` / `page.input`. */
  input?: unknown;
  timeoutMs?: number;
}

export interface PageRunMetrics {
  durationMs: number;
  readCalls: number;
  applyCalls: number;
  returnedBytes: number;
}

export interface PageRunResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  errorCode?: string;
  applyReceipt?: PageApplyReceipt;
  deduplicated?: boolean;
  metrics: PageRunMetrics;
}

export interface PageDecisionResult {
  ok: boolean;
  status:
    | "kept"
    | "declined"
    | "already_decided"
    | "stale_target"
    | "missing_target"
    | "conflict"
    | "partial";
  proposalId: string;
  decisionOpId: string;
  deduplicated: boolean;
  message: string;
  decidedBy?: string;
  decidedByHandle?: string;
  winningOutcome?: "kept" | "declined";
  seq: number;
  revisionId?: string;
  staleProposalIds?: string[];
  cellOutcomes?: Array<{
    itemId: string;
    rowId: string;
    colId: string;
    status: "kept" | "declined" | "stale" | "missing_target";
    reason?: string;
  }>;
}

export interface RestoreRevisionResult {
  ok: boolean;
  status: "restored" | "head_moved";
  pageId: string;
  seq: number;
  docGeneration: number;
  preRestoreRevisionId?: string;
  restoreRevisionId?: string;
  currentHeadSeq: number;
  blockDiff: Array<{
    blockId: string;
    change: "added" | "removed" | "modified" | "unchanged";
  }>;
  affectedPendingProposals: string[];
  deduplicated?: boolean;
}

export interface PersistedPageIndex {
  formatVersion: 1;
  /**
   * Optional relative path under `dataDir` (strictly `generations/<id>`) pointing to the active
   * crash-atomic collection generation (`<dir>/pages` and `<dir>/assets`). When omitted, the
   * store uses `dataDir/pages` and `dataDir/assets` directly.
   */
  activeCollectionDir?: string;
  threadBindings: Record<string, string>;
  standingAdmissions: Record<string, StandingTeamAdmission>;
  workspaceFallbackOwners: Record<string, { actorId: string; handle: string; displayName?: string }>;
  pageIds: string[];
}

export interface PageBackupBundle {
  formatVersion: 1;
  exportedAt: string;
  standingAdmissions: Record<string, StandingTeamAdmission>;
  workspaceFallbackOwners: Record<string, { actorId: string; handle: string; displayName?: string }>;
  threadBindings: Record<string, string>;
  pages: Record<
    string,
    {
      state: PageDocumentState;
      yjsUpdateBase64: string;
    }
  >;
  assets: Record<string, string>; // hash -> base64 bytes
}

export class PageAuthorityError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PageAuthorityError";
  }
}
