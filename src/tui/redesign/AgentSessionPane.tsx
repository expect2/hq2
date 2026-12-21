import type { MarkdownOptions, ScrollBoxRenderable, SyntaxStyle, TextareaRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { memo, useMemo, useRef, type MutableRefObject, type ReactNode } from "react";
import type {
  AgentSession,
  PendingInteraction,
  PendingWorkCleanupRequest,
  SessionTranscriptSnapshot,
} from "../../shared/protocol.js";

type TranscriptItem = SessionTranscriptSnapshot["items"][number];
import { getActiveThemeName, statusGlyph, T } from "../tokens.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { canInterruptSession, formatHumanStatus, type ComposerAudiencePreview } from "./model.js";
import {
  nativeScrollbarOptions,
  useHq2MarkdownStyle,
  useWindowedHistory,
  type WindowedHistoryBridge,
} from "./native-list.js";
import {
  makeCodeSurfaceRenderer,
  makeSearchInlineHook,
  type NativeSearchController,
} from "./native-search.js";
import { FilteredLinesList, type PaneFilterView } from "./less-reader.js";
import { PromptBox, type PromptBoxHandle } from "./PromptBox.js";
import { requestAnnouncement, requestOpenHint } from "./request-wording.js";

export interface AgentSessionPaneProps {
  width: number;
  height: number;
  session: AgentSession;
  /** Ephemeral works owned by this persistent standalone agent (active + any with pending cleanup). */
  works?: readonly AgentSession[];
  /** Team name (without `#`) when rendering a team agent or team helper. */
  teamName?: string;
  /** Resolved title for the helper's bound issue thread (`work.threadId`). */
  issueTitle?: string;
  /** Optional clickable door in the header (e.g., narrow-mode toggle to the helper's companion thread). */
  headerAction?: { label: string; onClick: () => void };
  /** Hide the bottom composer when paired side-by-side with the helper's companion thread drawer. */
  hideComposer?: boolean;
  returnLabel: string;
  previewBadge?: boolean;
  transcript: SessionTranscriptSnapshot | null;
  focusedRegion: "main" | "composer" | "other";
  scrollboxRef?: MutableRefObject<ScrollBoxRenderable | null>;
  expandHistoryRef?: MutableRefObject<((targetIndex: number) => void) | null>;
  historyBridgeRef?: MutableRefObject<WindowedHistoryBridge | null>;
  searchController?: NativeSearchController;
  filterView?: PaneFilterView | null;
  rebuildingFilterView?: PaneFilterView | null;
  readerStatusSlot?: ReactNode;
  draftKey: string;
  draftsRef: MutableRefObject<Record<string, string>>;
  resolveAudience: (draftText: string) => ComposerAudiencePreview;
  onSubmitDraft: (plainText: string) => void;
  sending?: boolean;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  promptControlRef?: MutableRefObject<PromptBoxHandle | null>;
  onFocusComposer: () => void;
  onBack: () => void;
  onInterrupt: () => void;
  onTakeControl: () => void;
  onReviewPermission: (sessionId: string, interaction: PendingInteraction) => void;
  /** Live pending worktree cleanup decision for this helper session (if any). */
  pendingWorkCleanup?: PendingWorkCleanupRequest;
  /** All live pending worktree cleanup decisions (for standalone owner `works` rows). */
  pendingWorkCleanups?: readonly PendingWorkCleanupRequest[];
  onReviewWorkCleanup?: (request: PendingWorkCleanupRequest) => void;
  /** How many requests wait for the human in all (decides what Ctrl+] does, so the hint stays true). */
  waitingCount?: number;
}

const TranscriptItemRow = memo(function TranscriptItemRow(props: {
  item: TranscriptItem;
  syntaxStyle: SyntaxStyle;
  renderBlock?: MarkdownOptions["renderBlock"];
  searchController?: NativeSearchController;
  innerW: number;
}) {
  const { item, syntaxStyle, renderBlock, searchController, innerW } = props;
  const inlineHook = useMemo(
    () => makeSearchInlineHook(searchController, item.id),
    [searchController, item.id],
  );

  if (item.kind === "user") {
    return (
      <box
        id={`titem-${item.id}`}
        flexDirection="column"
        marginTop={1}
        marginBottom={1}
        paddingLeft={1}
        backgroundColor={T.userBg}
      >
        <text fg={item.queued ? T.dim : T.ink}>
          <span fg={T.focus}>┃ </span>
          {item.text}
          {item.note ? <span fg={T.muted}>{`  ${item.note}`}</span> : null}
        </text>
      </box>
    );
  }

  if (item.kind === "assistant") {
    return (
      <box id={`titem-${item.id}`} flexDirection="column" marginBottom={1} backgroundColor={T.paper}>
        <markdown
          content={item.text}
          syntaxStyle={syntaxStyle}
          renderBlock={renderBlock}
          inlineHook={inlineHook}
          fg={T.ink}
          bg={T.paper}
          conceal={true}
        />
      </box>
    );
  }

  if (item.kind === "thinking") {
    const snippet = item.text.replace(/\s+/g, " ").trim();
    const label = item.active ? "✦ Thinking…" : "∴ Thought";
    const budget = Math.max(0, innerW - label.length - 6);
    const preview = snippet && budget >= 12 ? ` · ${truncateToWidth(snippet, budget)}` : "";
    return (
      <box id={`titem-${item.id}`} height={1} paddingLeft={2} backgroundColor={T.paper}>
        <text fg={T.think} wrapMode="none">
          {label}
          {preview}
        </text>
      </box>
    );
  }

  if (item.kind === "tool") {
    const icon =
      item.status === "error" ? "✗" : item.status === "running" ? "●" : "✓";
    const color =
      item.status === "error" ? T.danger : item.status === "running" ? T.working : T.dim;
    const summary = item.target ? ` ${item.target}` : "";
    return (
      <box id={`titem-${item.id}`} height={1} paddingLeft={2} backgroundColor={T.paper}>
        <text wrapMode="none">
          <span fg={color}>{icon} </span>
          <span fg={T.dim}>{truncateToWidth(`${item.name}${summary}`, Math.max(12, innerW - 6))}</span>
        </text>
      </box>
    );
  }

  if (item.kind === "permission") {
    const label = `${item.toolName}${item.summary ? ` · ${item.summary}` : ""} (${item.status})`;
    return (
      <box id={`titem-${item.id}`} height={1} paddingLeft={2} backgroundColor={T.paper}>
        <text fg={item.status === "pending" ? T.warn : T.muted} wrapMode="none">
          {truncateToWidth(label, Math.max(12, innerW - 4))}
        </text>
      </box>
    );
  }

  if (item.kind === "error") {
    return (
      <box id={`titem-${item.id}`} paddingLeft={2} backgroundColor={T.paper}>
        <text fg={T.danger}>✗ {item.text}</text>
      </box>
    );
  }

  // status / system
  const text = "text" in item && typeof item.text === "string" ? item.text : "";
  return (
    <box id={`titem-${item.id}`} height={1} paddingLeft={2} backgroundColor={T.paper}>
      <text fg={T.muted} wrapMode="none">
        {truncateToWidth(text, Math.max(12, innerW - 4))}
      </text>
    </box>
  );
});

/**
 * The items with distinct ids, so rows and scroll anchors never share one. Streams from an older daemon can
 * repeat an id (e.g. `u-241` after each restart); later copies become `u-241#2`, `u-241#3`. Returns `items`
 * itself when nothing repeats.
 */
export function withDistinctIds<T extends { id: string }>(items: readonly T[]): T[] {
  const used = new Map<string, number>();
  let changed = false;
  const out = items.map((item) => {
    const n = used.get(item.id) ?? 0;
    used.set(item.id, n + 1);
    if (n === 0) return item;
    changed = true;
    return { ...item, id: `${item.id}#${n + 1}` };
  });
  return changed ? out : (items as T[]);
}

const AgentSessionStreamBody = memo(function AgentSessionStreamBody(props: {
  width: number;
  sessionId: string;
  sessionName: string;
  isWork?: boolean;
  hasHelperThread?: boolean;
  transcript: SessionTranscriptSnapshot | null;
  focused: boolean;
  scrollboxRef?: MutableRefObject<ScrollBoxRenderable | null>;
  expandHistoryRef?: MutableRefObject<((targetIndex: number) => void) | null>;
  historyBridgeRef?: MutableRefObject<WindowedHistoryBridge | null>;
  searchController?: NativeSearchController;
  filterView?: PaneFilterView | null;
  rebuildingFilterView?: PaneFilterView | null;
}) {
  const { width, sessionId, sessionName, transcript, focused, scrollboxRef, expandHistoryRef, historyBridgeRef, searchController, filterView, rebuildingFilterView } = props;
  const renderer = useRenderer();
  const themeName = getActiveThemeName();
  const localScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const effectiveScrollRef = scrollboxRef ?? localScrollRef;
  const syntaxStyle = useHq2MarkdownStyle();
  const codeRenderer = useMemo(() => makeCodeSurfaceRenderer(renderer), [renderer, themeName]);
  const innerW = Math.max(20, width - 5);

  const items = useMemo(() => withDistinctIds(transcript?.items ?? []), [transcript?.items]);
  const history = useWindowedHistory({
    totalCount: items.length,
    resetKey: sessionId,
    scrollRef: effectiveScrollRef,
    anchorNodeIdPrefix: "titem-",
    getItemId: (idx) => items[idx]?.id,
    onExpandRef: expandHistoryRef,
    historyBridgeRef,
  });

  const visibleItems = useMemo(
    () => items.slice(history.startIndex),
    [items, history.startIndex],
  );

  const setRef = (el: ScrollBoxRenderable | null) => {
    localScrollRef.current = el;
    if (scrollboxRef) scrollboxRef.current = el;
  };

  return (
    <box
      position="relative"
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      width={width}
      backgroundColor={T.paper}
    >
    <scrollbox
      ref={setRef}
      focused={focused}
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      width={width}
      backgroundColor={T.paper}
      stickyScroll={true}
      stickyStart="bottom"
      viewportCulling={true}
      verticalScrollbarOptions={nativeScrollbarOptions(T.paper)}
      paddingTop={1}
      paddingLeft={2}
      paddingRight={1}
    >
      {filterView ? (
        <FilteredLinesList filterView={filterView} itemPrefix="titem-" ground={T.paper} padX={0} />
      ) : visibleItems.length === 0 ? (
        <text fg={T.muted}>
          {props.isWork
            ? props.hasHelperThread
              ? "What this helper does appears here. Reply in its thread to direct it; /control opens its terminal."
              : "What this helper does appears here. Write below to message it directly; /control opens its terminal."
            : `What ${sessionName} does appears here. Write below to tell it something privately; /control opens its own terminal.`}
        </text>
      ) : (
        <box flexDirection="column" paddingBottom={1}>
          {history.hiddenAboveCount > 0 ? (
            <box height={1} marginBottom={1}>
              <text fg={T.muted}>
                ↑ {history.hiddenAboveCount} earlier items — scroll up or press g to load
              </text>
            </box>
          ) : null}
          {visibleItems.map((item) => (
            <TranscriptItemRow
              key={item.id}
              item={item}
              syntaxStyle={syntaxStyle}
              renderBlock={codeRenderer}
              searchController={searchController}
              innerW={innerW}
            />
          ))}
        </box>
      )}
    </scrollbox>
    {rebuildingFilterView ? (
      <box
        position="absolute"
        top={0}
        left={0}
        width={width}
        height="100%"
        paddingTop={1}
        paddingLeft={2}
        paddingRight={1}
        backgroundColor={T.paper}
        zIndex={10}
      >
        <FilteredLinesList filterView={rebuildingFilterView} itemPrefix="titem-ov-" ground={T.paper} padX={0} />
      </box>
    ) : null}
    </box>
  );
});

/**
 * Tier 2 Agent Session in `Watching` state (spec §3.10):
 * - Native OpenTUI `<scrollbox>` (sticky bottom, viewportCulling, native wheel/scrollbar) + native `<markdown>`.
 * - OpenCode-style progressive history slice (newest 40, +60 on scroll up, anchor held).
 * - Uncontrolled `PromptBox` sends strictly to session input (NEVER mirrored to Board).
 */
export const AgentSessionPane = memo(function AgentSessionPane(props: AgentSessionPaneProps) {
  const { width, height, session, works, teamName, issueTitle, headerAction, hideComposer, returnLabel, previewBadge, transcript, focusedRegion } = props;
  const innerW = Math.max(20, width - 4);
  const g = statusGlyph(session.status);

  const meta = `${session.model ?? session.harness} · ${session.host}`;
  const livePending = session.pendingInteraction ?? transcript?.pendingInteraction ?? null;
  const isWork = session.kind === "work" && Boolean(session.work);
  const work = isWork ? session.work! : null;
  // Per-agent Helpers (N) panel is shown ONLY for standalone persistent agents (never for team members or helpers).
  const visibleWorks =
    session.teamId || isWork
      ? []
      : (works ?? []).filter((w) => w.kind === "work" && Boolean(w.work));

  const helperTeamBadge = teamName ? `#${teamName}` : returnLabel.startsWith("#") ? returnLabel : "";
  const helperNeedsYou = Boolean(livePending || props.pendingWorkCleanup);
  const helperStatusLabel = helperNeedsYou
    ? "needs you"
    : work?.state === "running" || session.status === "working"
      ? "working"
      : work?.state === "review"
        ? "review"
        : work?.state === "interrupted" || session.desiredState !== "running" || session.status === "stopped"
          ? "stopped"
          : formatHumanStatus(session.status);
  const helperStatusColor = helperNeedsYou
    ? T.warn
    : work?.state === "running" || session.status === "working"
      ? T.working
      : T.muted;

  const workModel = session.model ?? session.settings?.model;
  const workEffort = session.settings?.effort;
  const workModelBits = [
    ...(workModel ? [workModel] : []),
    ...(workEffort && !(workModel && workModel.toLowerCase().endsWith(`-${workEffort.toLowerCase()}`))
      ? [workEffort]
      : []),
  ];
  const helperPassText = work?.activePass?.requesterName
    ? `pass ${work.activePass.passSeq} · for ${work.activePass.requesterName}`
    : work && work.passSeq > 0
      ? `pass ${work.passSeq}`
      : "";
  const helperDetailsLine1 = work
    ? [`started by ${work.ownerName}`, helperPassText, ...workModelBits].filter(Boolean).join(" · ")
    : "";
  const helperBranchMeta = work ? [work.workId, work.branch].filter(Boolean).join(" · ") : "";
  const activeIssueId = work ? (work.activePass?.issueThreadId ?? work.threadId) : undefined;
  const helperIssueText = activeIssueId
    ? issueTitle
      ? `issue "${issueTitle}"`
      : `issue ${activeIssueId}`
    : "";

  // Exact 1-line header budgeting: status word MUST NEVER clip mid-word.
  // Progressively drop right-hand hints first: full -> compact -> interrupt-only -> none.
  const canInterrupt = canInterruptSession(session, transcript ?? undefined);
  const headerTitleRaw = work ? work.title : session.name;
  const headerStatusWord = work ? helperStatusLabel : formatHumanStatus(session.status);
  const headerStatusColor = work ? helperStatusColor : g.color;
  const headerStatusSeg = ` · ${headerStatusWord}`;
  const headerGlyphW = work ? 2 : 0;
  const headerPreviewSeg = previewBadge ? "  PREVIEW" : "";
  const headerTeamSeg = work
    ? helperTeamBadge
      ? ` · ${helperTeamBadge}`
      : ""
    : returnLabel.startsWith("#")
      ? ` · in ${returnLabel}`
      : "";
  const minTitleW = Math.min(displayWidth(headerTitleRaw), work ? 14 : 12);
  const fixedLeftMinW =
    headerGlyphW + minTitleW + displayWidth(headerPreviewSeg) + displayWidth(headerStatusSeg);

  type RightHintTier = { showInterrupt: boolean; controlMode: "full" | "short" | "none" };
  const rightTiers: RightHintTier[] = [
    { showInterrupt: canInterrupt, controlMode: "full" },
    { showInterrupt: canInterrupt, controlMode: "short" },
    ...(canInterrupt ? [{ showInterrupt: true, controlMode: "none" as const }] : []),
    { showInterrupt: false, controlMode: "none" },
  ];
  const measureRightTier = (tier: RightHintTier): number => {
    const parts: string[] = [];
    if (headerAction) parts.push(headerAction.label);
    if (tier.showInterrupt) parts.push("/interrupt");
    if (tier.controlMode === "full") parts.push("/control its terminal");
    else if (tier.controlMode === "short") parts.push("/control");
    if (parts.length === 0) return 0;
    return parts.reduce((sum, p) => sum + displayWidth(p), 0) + (parts.length - 1) * 2;
  };
  let chosenTier: RightHintTier = rightTiers[rightTiers.length - 1]!;
  for (const tier of rightTiers) {
    const rw = measureRightTier(tier);
    const gapW = rw > 0 ? 2 : 0;
    if (fixedLeftMinW + gapW + rw <= innerW) {
      chosenTier = tier;
      break;
    }
  }
  const chosenRightW = measureRightTier(chosenTier);
  const leftBudget = Math.max(
    headerGlyphW + displayWidth(headerStatusSeg) + 4,
    innerW - chosenRightW - (chosenRightW > 0 ? 2 : 0),
  );
  const availAfterFixed = Math.max(
    4,
    leftBudget - headerGlyphW - displayWidth(headerPreviewSeg) - displayWidth(headerStatusSeg),
  );
  const showTeamSeg =
    Boolean(headerTeamSeg) &&
    availAfterFixed - displayWidth(headerTeamSeg) >= minTitleW;
  const titleBudget = Math.max(
    4,
    availAfterFixed - (showTeamSeg ? displayWidth(headerTeamSeg) : 0),
  );
  const headerTitleText = truncateToWidth(headerTitleRaw, titleBudget);
  const usedLeftW =
    headerGlyphW +
    displayWidth(headerTitleText) +
    displayWidth(headerPreviewSeg) +
    (showTeamSeg ? displayWidth(headerTeamSeg) : 0) +
    displayWidth(headerStatusSeg);
  const metaBudget = !work ? leftBudget - usedLeftW - 3 : 0;
  const headerMetaText = !work && metaBudget >= 10 ? truncateToWidth(meta, metaBudget) : "";

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.paper}>
      {/* Slim 1-line header */}
      <box
        height={1}
        flexShrink={0}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
        gap={2}
      >
        <text flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" onMouseDown={props.onBack}>
          {work ? <span fg={T.muted}>◇ </span> : null}
          <span fg={T.ink}>
            <b>{headerTitleText}</b>
          </span>
          {previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
          {showTeamSeg ? <span fg={T.muted}>{headerTeamSeg}</span> : null}
          <span fg={headerStatusColor}>{headerStatusSeg}</span>
          {headerMetaText ? <span fg={T.muted}>{` · ${headerMetaText}`}</span> : null}
        </text>
        {chosenRightW > 0 ? (
          <box flexDirection="row" flexShrink={0} gap={2}>
            {headerAction ? (
              <text fg={T.focus} wrapMode="none" onMouseDown={headerAction.onClick}>
                {headerAction.label}
              </text>
            ) : null}
            {chosenTier.showInterrupt ? (
              <text fg={T.dim} wrapMode="none" onMouseDown={props.onInterrupt}>
                /interrupt
              </text>
            ) : null}
            {chosenTier.controlMode !== "none" ? (
              <text fg={T.dim} wrapMode="none" onMouseDown={props.onTakeControl}>
                <span fg={T.muted}>/control</span>
                {chosenTier.controlMode === "full" ? " its terminal" : ""}
              </text>
            ) : null}
          </box>
        ) : null}
      </box>
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Helper metadata & provenance bar */}
      {work ? (
        <box
          flexDirection="column"
          flexShrink={0}
          width={width}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={T.pane}
        >
          <text fg={T.dim} wrapMode="none">
            {truncateToWidth(helperDetailsLine1, innerW)}
          </text>
          <text wrapMode="none">
            {helperIssueText ? (
              <>
                <span fg={T.dim}>
                  {truncateToWidth(
                    helperIssueText,
                    Math.max(12, innerW - displayWidth(helperBranchMeta) - (helperBranchMeta ? 3 : 0)),
                  )}
                </span>
                {helperBranchMeta ? (
                  <span fg={T.muted}>
                    {` · ${truncateToWidth(helperBranchMeta, Math.max(8, innerW - 15))}`}
                  </span>
                ) : null}
              </>
            ) : (
              <span fg={T.muted}>{truncateToWidth(helperBranchMeta, innerW)}</span>
            )}
          </text>
          <box height={1} width={Math.max(1, width - 4)}>
            <text fg={T.border}>{"─".repeat(Math.max(1, width - 4))}</text>
          </box>
        </box>
      ) : null}

      {/* Pending permission/question banner inside Watching view */}
      {livePending ? (
        <box
          height={1}
          flexShrink={0}
          width={width}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={T.elevated}
          flexDirection="row"
          justifyContent="space-between"
          onMouseDown={() => props.onReviewPermission(session.id, livePending)}
        >
          <text fg={T.warn} wrapMode="none">
            {truncateToWidth(requestAnnouncement(session.name, livePending.kind), Math.max(16, innerW - 26))}
          </text>
          <text fg={props.focusedRegion === "main" ? T.focus : T.muted} wrapMode="none">
            {requestOpenHint({
              enterOpens: props.focusedRegion === "main",
              waitingCount: props.waitingCount,
            })}
          </text>
        </box>
      ) : props.pendingWorkCleanup ? (() => {
        const cleanupReq = props.pendingWorkCleanup;
        const cleanupHint = requestOpenHint({
          enterOpens: props.focusedRegion === "main",
          waitingCount: props.waitingCount,
        });
        return (
          <box
            height={1}
            flexShrink={0}
            width={width}
            paddingLeft={2}
            paddingRight={2}
            backgroundColor={T.elevated}
            flexDirection="row"
            justifyContent="space-between"
            onMouseDown={() => props.onReviewWorkCleanup?.(cleanupReq)}
          >
            <text fg={T.warn} wrapMode="none">
              {truncateToWidth(
                `Worktree kept (${cleanupReq.reason})`,
                Math.max(16, innerW - displayWidth(cleanupHint) - 2),
              )}
            </text>
            <text fg={props.focusedRegion === "main" ? T.focus : T.muted} wrapMode="none">
              {cleanupHint}
            </text>
          </box>
        );
      })() : null}

      {/* Helpers spawned by this agent */}
      {visibleWorks.length > 0 ? (
        <box
          flexDirection="column"
          flexShrink={0}
          width={width}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={T.pane}
        >
          <text fg={T.dim} wrapMode="none">
            <b>Helpers ({visibleWorks.length})</b>
          </text>
          {visibleWorks.map((w) => {
            const metaWork = w.work!;
            const wPending = w.pendingInteraction ?? w.pendingInteractions?.[0] ?? null;
            const wCleanup = props.pendingWorkCleanups?.find((r) => r.workSessionId === w.id) ?? null;
            const needsUser = Boolean(wPending || wCleanup);
            const stateWord = wPending ? "asks you" : wCleanup ? "needs you" : metaWork.state;
            // Colour semantics: gold only for needs-Meir (asks you / cleanup decision);
            // interrupted waits on its owner, so render muted.
            const stateColor = needsUser
              ? T.warn
              : metaWork.state === "running"
                ? T.working
                : T.muted;
            const glyph = needsUser
              ? "●"
              : metaWork.state === "running"
                ? "●"
                : metaWork.state === "review"
                  ? "◐"
                  : metaWork.state === "interrupted"
                    ? "○"
                    : "✓";
            const workModel = w.model ?? w.settings.model;
            const workEffort = w.settings.effort;
            const modelBits = [
              ...(workModel ? [workModel] : []),
              ...(workEffort && !(workModel && workModel.toLowerCase().endsWith(`-${workEffort.toLowerCase()}`)) ? [workEffort] : []),
            ];
            const modelSuffix = modelBits.length > 0 ? ` · ${modelBits.join(" · ")}` : "";
            const rightMeta = `${metaWork.workId} · ${metaWork.branch}`;
            const rightBudget = Math.min(rightMeta.length, Math.max(14, Math.floor(innerW * 0.36)));
            const leftBudget = Math.max(14, innerW - rightBudget - 6);
            const leftText = `"${metaWork.title}" · ${stateWord}${modelSuffix}`;
            return (
              <box
                key={w.id}
                height={1}
                flexDirection="row"
                justifyContent="space-between"
                onMouseDown={
                  wPending
                    ? () => props.onReviewPermission(w.id, wPending)
                    : wCleanup
                      ? () => props.onReviewWorkCleanup?.(wCleanup)
                      : undefined
                }
              >
                <text wrapMode="none">
                  <span fg={stateColor}>{glyph} </span>
                  <span fg={needsUser ? T.ink : T.dim}>
                    {truncateToWidth(leftText, leftBudget)}
                  </span>
                </text>
                <text fg={T.muted} wrapMode="none">
                  {truncateToWidth(rightMeta, rightBudget)}
                </text>
              </box>
            );
          })}
          <box height={1} width={Math.max(1, width - 4)}>
            <text fg={T.border}>{"─".repeat(Math.max(1, width - 4))}</text>
          </box>
        </box>
      ) : null}

      {/* Native OpenTUI scrollbox + native Markdown transcript */}
      <AgentSessionStreamBody
        width={width}
        sessionId={session.id}
        sessionName={work ? work.title : session.name}
        isWork={Boolean(work)}
        hasHelperThread={Boolean(work?.helperThreadId)}
        transcript={transcript}
        focused={focusedRegion === "main"}
        scrollboxRef={props.scrollboxRef}
        expandHistoryRef={props.expandHistoryRef}
        historyBridgeRef={props.historyBridgeRef}
        searchController={props.searchController}
        filterView={props.filterView}
        rebuildingFilterView={props.rebuildingFilterView}
      />

      {props.readerStatusSlot ?? null}

      {/* Direct private session composer (hidden when paired side-by-side with helper thread drawer) */}
      {!hideComposer ? (
        <PromptBox
          width={width}
          draftKey={props.draftKey}
          draftsRef={props.draftsRef}
          focused={focusedRegion === "composer"}
          resolveAudience={props.resolveAudience}
          onSubmit={props.onSubmitDraft}
          sending={props.sending}
          maxLines={height >= 36 ? 8 : height >= 28 ? 6 : 4}
          textareaRef={props.textareaRef}
          controlRef={props.promptControlRef}
          onFocusClick={props.onFocusComposer}
        />
      ) : null}
    </box>
  );
});
