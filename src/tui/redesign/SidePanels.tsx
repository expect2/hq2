import type { MarkdownOptions, ScrollBoxRenderable, SyntaxStyle, TextareaRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import type { AgentSession, BoardMessage, BoardThread } from "../../shared/protocol.js";
import type { ArtifactCardAction, ArtifactSummary } from "../../shared/artifacts.js";
import { ArtifactCard } from "./ArtifactCard.js";
import { OPTIMISTIC_ID_PREFIX } from "../BoardView.js";
import { getActiveThemeName, statusGlyph, T } from "../tokens.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import {
  formatHumanStatus,
  formatSpecTimestamp,
  resolveArtifactCardForMessage,
  resolveDisplayAuthorName,
  type ComposerAudiencePreview,
} from "./model.js";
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
import { PromptBox, type PromptBoxHandle, type PromptCompletionItem } from "./PromptBox.js";
import { TypingIndicatorBar } from "./TypingIndicatorBar.js";

// =========================================================================
// 1. Thread Drawer (spec §§3.2, 3.3) — Native <scrollbox> + Native <markdown>
// =========================================================================

export interface ThreadGuestEntry {
  profile: string;
  name: string;
  homeLabel: string;
}

export interface ArtifactPassageLink {
  ref: string;
  revision?: number;
  view?: "read" | "diff" | "walkthrough";
  target?: string;
  quote?: string;
  occurrence?: number;
  noteId?: string;
  threadMessageId?: string;
}

/**
 * Resolves a durable artifact passage reference from a thread reply (either structured labels
 * on local messages or the clean `Annotated **A1@2** (part · ...)` header on Board replies)
 * so hq2 can always open the passage dynamically on the active daemon/ide2 port across restarts.
 */
/** Node id of the artifact card under a thread's first post (its actions row is `${id}-actions`). */
export const THREAD_ARTIFACT_CARD_ID = "thread-artifact-card";

/** Node id of an artifact card attached to a thread reply (not `tmsg-`-prefixed so reading-position stays accurate). */
export function replyArtifactCardId(messageId: string): string {
  return `thread-reply-card-${messageId}`;
}

export function extractArtifactPassageRef(msg: BoardMessage): ArtifactPassageLink | null {
  const labels = msg.labels;
  if (
    labels?.artifact &&
    labels.kind !== "artifact-card" &&
    (labels.kind === "artifact-annotation" ||
      Boolean(labels.artifact_note || labels.artifact_view || labels.artifact_part || labels.artifact_quote))
  ) {
    const hostPrefix =
      labels.artifact_host && labels.artifact_host !== "local"
        ? `${labels.artifact_host}:`
        : "";
    const revNum = labels.artifact_rev ? Number.parseInt(labels.artifact_rev, 10) : NaN;
    const occNum = labels.artifact_occ ? Number.parseInt(labels.artifact_occ, 10) : NaN;
    const rawView = labels.artifact_view;
    const view =
      rawView === "walkthrough" || rawView === "diff" || rawView === "read" ? rawView : undefined;
    return {
      ref: `${hostPrefix}${labels.artifact}`,
      revision: Number.isFinite(revNum) ? revNum : undefined,
      view,
      target: labels.artifact_part || undefined,
      quote: labels.artifact_quote || undefined,
      occurrence: Number.isFinite(occNum) && occNum > 1 ? occNum : undefined,
      noteId: labels.artifact_note || undefined,
      threadMessageId: msg.id,
    };
  }
  const match = msg.text.match(
    /^Annotated \*\*((?:[a-zA-Z0-9._-]+:)?A\d+)@(\d+)\*\*(?:\s*\(([^)]+)\))?:/m,
  );
  if (!match) return null;
  const ref = match[1]!;
  const revision = Number.parseInt(match[2]!, 10);
  const locPart = match[3]?.split("·")[0]?.trim();
  const target =
    locPart && !/^L\d+$/i.test(locPart) && locPart !== "removed" ? locPart : undefined;
  const view: ArtifactPassageLink["view"] =
    match[3]?.includes("stop-")
      ? "walkthrough"
      : match[3]?.includes("removed")
        ? "diff"
        : undefined;
  return {
    ref,
    revision: Number.isFinite(revision) ? revision : undefined,
    view,
    target,
    threadMessageId: msg.id,
  };
}

export interface ThreadDrawerProps {
  width: number;
  height: number;
  channelTitle: string;
  thread: BoardThread | null;
  loadingError?: string | null;
  sessions?: readonly AgentSession[];
  guests: readonly ThreadGuestEntry[];
  guestsExpanded?: boolean;
  onToggleGuests?: () => void;
  narrowMode: boolean;
  focusedRegion: "panel" | "panel-composer" | "other";
  selectedPassageIndex?: number;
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
  computeCompletions?: (draftText: string) => PromptCompletionItem[];
  onSubmitDraft: (plainText: string) => void;
  sending?: boolean;
  typingNames?: readonly string[];
  reducedMotion?: boolean;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  promptControlRef?: MutableRefObject<PromptBoxHandle | null>;
  onFocusComposer: () => void;
  onRemoveGuest: (profile: string) => void;
  onOpenArtifactPassage?: (passage: ArtifactPassageLink) => void;
  onClose: () => void;
  /** First line of the thread's first post, shown in the header next to the team's name. */
  threadTitle?: string;
  /** Background of the whole view. The thread is the page being read, so it sits on the main ground. */
  ground?: string;
  /** Shown in the header when the list (which carries the badge otherwise) is not on screen. */
  previewBadge?: boolean;
  /** Where to draw "new since you left": before the reply at index `afterCount`. */
  newMarker?: { afterCount: number; count: number } | null;
  /** The artifact published by the thread's first post; its card is drawn under that post. */
  rootArtifact?: ArtifactSummary;
  rootArtifactAuthor?: string;
  /** Lit action of that card, or -1. */
  selectedCardActionIndex?: number;
  onOpenArtifactAction?: (action: ArtifactCardAction) => void;
  /** All artifacts in the active conversation so replies publishing/revising artifacts render inline `ArtifactCard`s. */
  artifacts?: readonly ArtifactSummary[];
  /** Lit action on an inline reply artifact card, if any. */
  selectedReplyCardAction?: { messageId: string; actionIndex: number } | null;
  onOpenReplyArtifactAction?: (ref: string, revisionNumber: number, action: ArtifactCardAction) => void;
}

const ThreadMessageRow = memo(function ThreadMessageRow(props: {
  msg: BoardMessage;
  isRoot: boolean;
  author: string;
  passage: ArtifactPassageLink | null;
  isPassageSelected: boolean;
  syntaxStyle: SyntaxStyle;
  renderBlock?: MarkdownOptions["renderBlock"];
  searchController?: NativeSearchController;
  ground: string;
  onOpenArtifactPassage?: (passage: ArtifactPassageLink) => void;
}) {
  const { msg, isRoot, author, passage, isPassageSelected, syntaxStyle, renderBlock, searchController, ground, onOpenArtifactPassage } = props;
  const inlineHook = useMemo(
    () => makeSearchInlineHook(searchController, msg.id),
    [searchController, msg.id],
  );
  const time = formatSpecTimestamp(msg.createdAt);
  const isPending = msg.id.startsWith(OPTIMISTIC_ID_PREFIX);

  return (
    <box
      id={`tmsg-${msg.id}`}
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      marginBottom={1}
      backgroundColor={ground}
    >
      <box height={1} flexDirection="row" justifyContent="space-between">
        <text wrapMode="none">
          <span fg={T.ink}>
            <b>{author}</b>
          </span>
          <span fg={T.muted}>  {time}</span>
          {isPending ? <span fg={T.muted}>  sending…</span> : null}
        </text>
        {passage && onOpenArtifactPassage ? (
          <text
            wrapMode="none"
            fg={isPassageSelected ? T.paper : T.dim}
            bg={isPassageSelected ? T.focus : undefined}
            onMouseDown={() => onOpenArtifactPassage(passage)}
          >
            {isPassageSelected ? " ↵ Open passage ↗ " : "Esc → ↵ passage"}
          </text>
        ) : null}
      </box>
      <markdown
        content={msg.text}
        syntaxStyle={syntaxStyle}
        renderBlock={renderBlock}
        inlineHook={inlineHook}
        fg={isRoot ? T.ink : T.dim}
        bg={ground}
        conceal={true}
      />
    </box>
  );
});

const ThreadStreamBody = memo(function ThreadStreamBody(props: {
  width: number;
  ground: string;
  newMarker?: { afterCount: number; count: number } | null;
  rootArtifact?: ArtifactSummary;
  rootArtifactAuthor?: string;
  selectedCardActionIndex?: number;
  onOpenArtifactAction?: (action: ArtifactCardAction) => void;
  artifacts?: readonly ArtifactSummary[];
  selectedReplyCardAction?: { messageId: string; actionIndex: number } | null;
  onOpenReplyArtifactAction?: (ref: string, revisionNumber: number, action: ArtifactCardAction) => void;
  thread: BoardThread | null;
  loadingError?: string | null;
  sessions?: readonly AgentSession[];
  panelFocused: boolean;
  selectedPassageIndex: number;
  scrollboxRef?: MutableRefObject<ScrollBoxRenderable | null>;
  expandHistoryRef?: MutableRefObject<((targetIndex: number) => void) | null>;
  historyBridgeRef?: MutableRefObject<WindowedHistoryBridge | null>;
  searchController?: NativeSearchController;
  filterView?: PaneFilterView | null;
  rebuildingFilterView?: PaneFilterView | null;
  onOpenArtifactPassage?: (passage: ArtifactPassageLink) => void;
}) {
  const {
    width,
    thread,
    loadingError,
    sessions,
    panelFocused,
    selectedPassageIndex,
    scrollboxRef,
    expandHistoryRef,
    historyBridgeRef,
    searchController,
    filterView,
    rebuildingFilterView,
    onOpenArtifactPassage,
    ground,
    newMarker,
  } = props;

  const renderer = useRenderer();
  const themeName = getActiveThemeName();
  const localScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const effectiveScrollRef = scrollboxRef ?? localScrollRef;
  const syntaxStyle = useHq2MarkdownStyle();
  const codeRenderer = useMemo(() => makeCodeSurfaceRenderer(renderer), [renderer, themeName]);
  const innerW = Math.max(18, width - 5);

  const replies = thread?.replies ?? [];
  const resetKey = thread?.root.id ?? "loading";
  const history = useWindowedHistory({
    totalCount: replies.length,
    resetKey,
    scrollRef: effectiveScrollRef,
    anchorNodeIdPrefix: "tmsg-",
    getItemId: (idx) => replies[idx]?.id,
    onExpandRef: expandHistoryRef,
    historyBridgeRef,
  });

  const visibleReplies = useMemo(
    () => replies.slice(history.startIndex),
    [replies, history.startIndex],
  );

  const passageMsgIds = useMemo(() => {
    if (!thread) return [];
    return [thread.root, ...thread.replies]
      .filter((m) => Boolean(extractArtifactPassageRef(m)))
      .map((m) => m.id);
  }, [thread]);

  // A negative index means the lit item is not a passage (it is an action of the artifact card).
  const activePassageMsgId =
    panelFocused && passageMsgIds.length > 0 && selectedPassageIndex >= 0
      ? passageMsgIds[Math.min(selectedPassageIndex, passageMsgIds.length - 1)]
      : undefined;

  const setRef = (el: ScrollBoxRenderable | null) => {
    localScrollRef.current = el;
    if (scrollboxRef) scrollboxRef.current = el;
  };

  const renderMsg = (msg: BoardMessage, isRoot: boolean) => {
    const rawAuthor = msg.by?.profile ?? msg.by?.handle ?? msg.by?.name ?? "you";
    const author = resolveDisplayAuthorName(rawAuthor, sessions ?? []);
    const passage = extractArtifactPassageRef(msg);
    const isPassageSelected = Boolean(passage && msg.id === activePassageMsgId);
    return (
      <ThreadMessageRow
        key={msg.id}
        msg={msg}
        isRoot={isRoot}
        author={author}
        passage={passage}
        isPassageSelected={isPassageSelected}
        syntaxStyle={syntaxStyle}
        renderBlock={codeRenderer}
        searchController={searchController}
        ground={ground}
        onOpenArtifactPassage={onOpenArtifactPassage}
      />
    );
  };

  // "new since you left": one line before the first reply the human had not seen when the thread was opened.
  const markerLabel = newMarker
    ? newMarker.afterCount === 0
      ? ` not read yet (${newMarker.count}) `
      : ` new since you left (${newMarker.count}) `
    : "";
  const markerSide = Math.max(3, Math.floor((innerW - markerLabel.length) / 2));
  const renderMarker = () => (
    <box key="tmsg-new-marker" id="tmsg-new-marker" height={1} paddingLeft={2} marginBottom={1}>
      <text wrapMode="none">
        <span fg={T.focus}>{"─".repeat(markerSide)}</span>
        <span fg={T.focus}>
          <b>{markerLabel}</b>
        </span>
        <span fg={T.focus}>{"─".repeat(markerSide)}</span>
      </text>
    </box>
  );

  return (
    <box
      position="relative"
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      width={width}
      backgroundColor={ground}
    >
    <scrollbox
      ref={setRef}
      focused={panelFocused}
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      width={width}
      backgroundColor={ground}
      stickyScroll={true}
      stickyStart="bottom"
      viewportCulling={true}
      verticalScrollbarOptions={nativeScrollbarOptions(ground)}
      paddingTop={1}
    >
      {loadingError ? (
        <box paddingLeft={2} paddingRight={2}>
          <text fg={T.danger}>Failed to load thread: {loadingError}</text>
        </box>
      ) : !thread ? (
        <box paddingLeft={2}>
          <text fg={T.muted}>Loading thread…</text>
        </box>
      ) : filterView ? (
        <FilteredLinesList filterView={filterView} itemPrefix="tmsg-" ground={ground} padX={2} />
      ) : (
        <box flexDirection="column" paddingBottom={1}>
          {renderMsg(thread.root, true)}
          {props.rootArtifact ? (
            <box paddingLeft={2} marginBottom={1}>
              <ArtifactCard
                id={THREAD_ARTIFACT_CARD_ID}
                artifact={props.rootArtifact}
                author={props.rootArtifactAuthor ?? ""}
                innerW={innerW}
                activeIndex={panelFocused ? (props.selectedCardActionIndex ?? -1) : -1}
                chooseHint="↑↓ choose  ↵ open"
                openHint="↵ open"
                onOpenAction={(act) => props.onOpenArtifactAction?.(act)}
              />
            </box>
          ) : null}
          <box height={1} paddingLeft={2} marginBottom={1}>
            <text fg={T.border} wrapMode="none">
              {`${thread.replies.length} ${thread.replies.length === 1 ? "reply" : "replies"} `}
              {"─".repeat(Math.max(4, innerW - 14))}
            </text>
          </box>
          {history.hiddenAboveCount > 0 ? (
            <box height={1} paddingLeft={2} marginBottom={1}>
              <text fg={T.muted}>
                ↑ {history.hiddenAboveCount} earlier replies — scroll up or press g to load
              </text>
            </box>
          ) : null}
          {visibleReplies.flatMap((r, i) => {
            const row = renderMsg(r, false);
            const replyCard = props.artifacts?.length
              ? resolveArtifactCardForMessage(r, props.artifacts)
              : undefined;
            const cardEl = replyCard ? (
              <box key={`tcard-${r.id}`} paddingLeft={2} marginBottom={1}>
                <ArtifactCard
                  id={replyArtifactCardId(r.id)}
                  artifact={replyCard.artifact}
                  author={resolveDisplayAuthorName(replyCard.artifact.author, sessions ?? [])}
                  innerW={innerW}
                  activeIndex={
                    panelFocused && props.selectedReplyCardAction?.messageId === r.id
                      ? props.selectedReplyCardAction.actionIndex
                      : -1
                  }
                  chooseHint="↑↓ choose  ↵ open"
                  openHint="↵ open"
                  onOpenAction={(act) =>
                    props.onOpenReplyArtifactAction?.(
                      replyCard.artifact.ref,
                      replyCard.revisionNumber,
                      act,
                    )
                  }
                />
              </box>
            ) : null;
            const items = cardEl ? [row, cardEl] : [row];
            return newMarker && history.startIndex + i === newMarker.afterCount
              ? [renderMarker(), ...items]
              : items;
          })}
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
        backgroundColor={ground}
        zIndex={10}
      >
        <FilteredLinesList filterView={rebuildingFilterView} itemPrefix="tmsg-ov-" ground={ground} padX={2} />
      </box>
    ) : null}
    </box>
  );
});

export const ThreadDrawer = memo(function ThreadDrawer(props: ThreadDrawerProps) {
  const { width, height, channelTitle, thread, loadingError, sessions, guests, narrowMode, focusedRegion } = props;
  const ground = props.ground ?? T.pane;
  const composerFocused = focusedRegion === "panel-composer" && Boolean(thread);
  const [localGuestsExpanded, setLocalGuestsExpanded] = useState(false);
  const rootId = thread?.root.id;
  useEffect(() => {
    setLocalGuestsExpanded(false);
  }, [rootId]);
  const guestsExpanded = props.guestsExpanded ?? localGuestsExpanded;
  const toggleGuests = props.onToggleGuests ?? (() => setLocalGuestsExpanded((v) => !v));

  const resolveEffectiveAudience = useCallback(
    (draftText: string): ComposerAudiencePreview => {
      if (loadingError) {
        return {
          label: "Thread unavailable — close and retry",
          compactLabel: "Thread unavailable",
          guestInvites: [],
          tone: "warn",
        };
      }
      if (!thread) {
        return {
          label: "Loading thread…",
          compactLabel: "Loading…",
          guestInvites: [],
          tone: "default",
        };
      }
      return props.resolveAudience(draftText);
    },
    [loadingError, thread, props.resolveAudience],
  );

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={ground}>
      <box
        height={1}
        flexShrink={0}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
      >
        <text wrapMode="none" onMouseDown={props.onClose}>
          <span fg={T.focus}>{narrowMode ? "‹ " : ""}</span>
          <span fg={T.dim}>{truncateToWidth(channelTitle, Math.max(8, Math.floor(width * 0.3)))}</span>
          <span fg={T.muted}>{"  /  "}</span>
          <span fg={T.ink}>
            <b>
              {truncateToWidth(
                props.threadTitle || "Thread",
                Math.max(
                  10,
                  width -
                    Math.min(displayWidth(channelTitle), Math.floor(width * 0.3)) -
                    28 -
                    (props.previewBadge ? 9 : 0),
                ),
              )}
            </b>
          </span>
          {props.previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
        </text>
        <text wrapMode="none" fg={T.muted}>
          {thread ? `${thread.replies.length} ${thread.replies.length === 1 ? "reply" : "replies"}` : ""}
        </text>
      </box>
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Active thread guests — single compact summary row by default (expandable via click or `p`, #756 #5) */}
      {guests.length === 1 ? (
        <box
          height={1}
          flexShrink={0}
          paddingLeft={2}
          paddingRight={2}
          flexDirection="row"
          justifyContent="space-between"
          backgroundColor={T.elevated}
        >
          <text wrapMode="none">
            <span fg={T.ink}>{truncateToWidth(guests[0]!.name, Math.max(8, width - 24))}</span>
            <span fg={T.muted}> · guest ({guests[0]!.homeLabel})</span>
          </text>
          <text wrapMode="none" flexShrink={0} fg={T.danger} onMouseDown={() => props.onRemoveGuest(guests[0]!.profile)}>
            Remove
          </text>
        </box>
      ) : guests.length > 1 ? (
        <box
          flexDirection="column"
          flexShrink={0}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={T.elevated}
        >
          <box
            height={1}
            flexDirection="row"
            justifyContent="space-between"
            onMouseDown={toggleGuests}
          >
            {(() => {
              const toggleHint =
                focusedRegion === "panel"
                  ? guestsExpanded
                    ? "▾ p hide"
                    : "▸ p show"
                  : guestsExpanded
                    ? "▾ Esc p hide"
                    : "▸ Esc p show";
              return (
                <>
                  <text wrapMode="none">
                    <span fg={T.ink}>{guests.length} guests</span>
                    {!guestsExpanded ? (
                      <span fg={T.muted}>
                        {": "}
                        {truncateToWidth(
                          guests.map((g) => g.name).join(", "),
                          Math.max(
                            8,
                            width - 6 - String(guests.length).length - 9 - toggleHint.length,
                          ),
                        )}
                      </span>
                    ) : null}
                  </text>
                  <text wrapMode="none" flexShrink={0} fg={T.muted} onMouseDown={toggleGuests}>
                    {toggleHint}
                  </text>
                </>
              );
            })()}
          </box>
          {guestsExpanded
            ? guests.map((g) => (
                <box key={g.profile} height={1} flexDirection="row" justifyContent="space-between">
                  <text wrapMode="none">
                    <span fg={T.ink}>{truncateToWidth(g.name, Math.max(8, width - 24))}</span>
                    <span fg={T.muted}> · guest ({g.homeLabel})</span>
                  </text>
                  <text wrapMode="none" flexShrink={0} fg={T.danger} onMouseDown={() => props.onRemoveGuest(g.profile)}>
                    Remove
                  </text>
                </box>
              ))
            : null}
        </box>
      ) : null}

      {/* Native OpenTUI scrollbox + native Markdown thread body */}
      <ThreadStreamBody
        width={width}
        thread={thread}
        loadingError={loadingError}
        sessions={sessions}
        panelFocused={focusedRegion === "panel"}
        selectedPassageIndex={props.selectedPassageIndex ?? 0}
        scrollboxRef={props.scrollboxRef}
        expandHistoryRef={props.expandHistoryRef}
        historyBridgeRef={props.historyBridgeRef}
        searchController={props.searchController}
        filterView={props.filterView}
        rebuildingFilterView={props.rebuildingFilterView}
        onOpenArtifactPassage={props.onOpenArtifactPassage}
        ground={ground}
        newMarker={props.newMarker}
        rootArtifact={props.rootArtifact}
        rootArtifactAuthor={props.rootArtifactAuthor}
        selectedCardActionIndex={props.selectedCardActionIndex}
        onOpenArtifactAction={props.onOpenArtifactAction}
        artifacts={props.artifacts}
        selectedReplyCardAction={props.selectedReplyCardAction}
        onOpenReplyArtifactAction={props.onOpenReplyArtifactAction}
      />

      {props.readerStatusSlot ?? null}

      {props.typingNames && props.typingNames.length > 0 ? (
        <TypingIndicatorBar
          names={props.typingNames}
          width={width}
          ground={ground}
          reducedMotion={props.reducedMotion}
        />
      ) : null}

      <PromptBox
        width={width}
        draftKey={props.draftKey}
        draftsRef={props.draftsRef}
        focused={composerFocused}
        resolveAudience={resolveEffectiveAudience}
        computeCompletions={thread ? props.computeCompletions : undefined}
        onSubmit={props.onSubmitDraft}
        sending={props.sending || !thread}
        maxLines={height >= 36 ? 8 : height >= 28 ? 6 : 4}
        textareaRef={props.textareaRef}
        controlRef={props.promptControlRef}
        onFocusClick={props.onFocusComposer}
      />
    </box>
  );
});

// =========================================================================
// 2. Agents / Participants Drawer (spec §§3.5, 3.8 — NO message box here!)
// =========================================================================

export interface AgentsDrawerProps {
  width: number;
  height: number;
  title: string;
  channelTitle: string;
  members: readonly AgentSession[];
  pointPersonId?: string;
  selectedIndex: number;
  selectedActionIndex?: number;
  focused: boolean;
  narrowMode: boolean;
  onOpenPanes: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenWorkspace?: (session: AgentSession) => void;
  onSetPointPerson: (sessionId: string) => void;
  onClose: () => void;
}

export const AgentsDrawer = memo(function AgentsDrawer(props: AgentsDrawerProps) {
  const { width, height, title, channelTitle, members, pointPersonId, selectedIndex, focused, narrowMode } = props;
  const innerW = Math.max(20, width - 4);

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.pane}>
      <box
        height={1}
        flexShrink={0}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
      >
        <text onMouseDown={narrowMode ? props.onClose : undefined}>
          {narrowMode ? <span fg={T.focus}>‹ {channelTitle}  ·  </span> : null}
          <span fg={T.ink}>
            <b>{title}</b>
          </span>
        </text>
        <text fg={T.muted} onMouseDown={props.onClose}>
          Esc close
        </text>
      </box>
      <box height={1} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Top quick door to tmux Panes */}
      <box
        height={2}
        width={width - 2}
        marginLeft={1}
        marginTop={1}
        paddingLeft={1}
        backgroundColor={focused && selectedIndex === 0 ? T.selection : T.elevated}
        onMouseDown={props.onOpenPanes}
      >
        <text>
          <span fg={T.focus}>
            <b>⊞ Open Panes (watch together)</b>
          </span>
        </text>
        <text fg={T.muted}>Side-by-side tmux panes · layout saved</text>
      </box>

      <scrollbox
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        width={width}
        backgroundColor={T.pane}
        viewportCulling={true}
        verticalScrollbarOptions={nativeScrollbarOptions(T.pane)}
        paddingTop={1}
      >
        {members.length === 0 ? (
          <box paddingLeft={2}>
            <text fg={T.muted}>No agents in this conversation.</text>
          </box>
        ) : (
          members.map((m, idx) => {
            const rowIdx = idx + 1;
            const isSel = focused && selectedIndex === rowIdx;
            const isPoint = m.id === pointPersonId;
            const g = statusGlyph(m.status);
            const activity = m.statusDetail?.trim() || formatHumanStatus(m.status);
            return (
              <box
                key={m.id}
                flexDirection="column"
                width={width - 2}
                marginLeft={1}
                marginBottom={1}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={isSel ? T.selection : T.elevated}
                onMouseDown={() => props.onOpenSession(m.id)}
              >
                <box height={1} flexDirection="row" justifyContent="space-between">
                  <text>
                    <span fg={isSel ? T.focus : g.color}>{g.glyph} </span>
                    <span fg={T.ink}>
                      <b>{m.name}</b>
                    </span>
                    {isPoint ? <span fg={T.focus}>  point person</span> : null}
                  </text>
                  <text fg={T.muted}>{m.host}</text>
                </box>
                <box height={1} paddingLeft={2}>
                  <text fg={m.status === "waiting_for_input" ? T.warn : T.dim}>
                    {truncateToWidth(`${activity} · ${m.model ?? m.harness}`, Math.max(12, innerW - 4))}
                  </text>
                </box>
                <box height={1} paddingLeft={2} flexDirection="row" gap={2}>
                  {(() => {
                    const rowActions: Array<{
                      id: "session" | "workspace" | "point";
                      label: string;
                      onRun: () => void;
                    }> = [
                      {
                        id: "session",
                        label: "Open session",
                        onRun: () => props.onOpenSession(m.id),
                      },
                      ...(props.onOpenWorkspace && m.cwd
                        ? [
                            {
                              id: "workspace" as const,
                              label: "Open workspace",
                              onRun: () => props.onOpenWorkspace?.(m),
                            },
                          ]
                        : []),
                      ...(!isPoint
                        ? [
                            {
                              id: "point" as const,
                              label: "Set point person",
                              onRun: () => props.onSetPointPerson(m.id),
                            },
                          ]
                        : []),
                    ];
                    const activeActIdx = isSel
                      ? Math.max(0, Math.min(props.selectedActionIndex ?? 0, rowActions.length - 1))
                      : -1;
                    return rowActions.map((act, aIdx) => {
                      const actFocused = isSel && activeActIdx === aIdx;
                      return (
                        <text
                          key={act.id}
                          fg={actFocused ? T.paper : T.dim}
                          bg={actFocused ? T.focus : undefined}
                          onMouseDown={act.onRun}
                        >
                          {actFocused ? ` ${act.label} ` : act.label}
                        </text>
                      );
                    });
                  })()}
                </box>
                {isSel ? (
                  <box height={1} paddingLeft={2}>
                    <text fg={T.muted}>←/→ choose  ↵ open</text>
                  </box>
                ) : null}
              </box>
            );
          })
        )}
      </scrollbox>
    </box>
  );
});

// =========================================================================
// 3. Artifacts Drawer (spec §7.3 `list` view -> opens in browser)
// =========================================================================

export interface ArtifactsDrawerProps {
  width: number;
  height: number;
  channelTitle: string;
  artifacts: readonly ArtifactSummary[];
  sessions?: readonly AgentSession[];
  selectedIndex: number;
  focused: boolean;
  narrowMode: boolean;
  onOpenBrowser: (ref: string) => void;
  onClose: () => void;
}

export const ArtifactsDrawer = memo(function ArtifactsDrawer(props: ArtifactsDrawerProps) {
  const { width, height, channelTitle, artifacts, sessions, selectedIndex, focused, narrowMode } = props;
  const innerW = Math.max(20, width - 4);

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.pane}>
      <box
        height={1}
        flexShrink={0}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
      >
        <text onMouseDown={narrowMode ? props.onClose : undefined}>
          {narrowMode ? <span fg={T.focus}>‹ {channelTitle}  ·  </span> : null}
          <span fg={T.ink}>
            <b>Artifacts ({artifacts.length})</b>
          </span>
        </text>
        <text fg={T.muted} onMouseDown={props.onClose}>
          Esc close
        </text>
      </box>
      <box height={1} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      <scrollbox
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        width={width}
        backgroundColor={T.pane}
        viewportCulling={true}
        verticalScrollbarOptions={nativeScrollbarOptions(T.pane)}
        paddingTop={1}
      >
        {artifacts.length === 0 ? (
          <box paddingLeft={2} paddingTop={1}>
            <text fg={T.muted}>
              No artifacts published yet. Agents publish with `hq2 artifact publish`.
            </text>
          </box>
        ) : (
          artifacts.map((a, idx) => {
            const isSel = focused && idx === selectedIndex;
            return (
              <box
                key={a.ref}
                flexDirection="column"
                width={width - 2}
                marginLeft={1}
                marginBottom={1}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={isSel ? T.selection : T.elevated}
                onMouseDown={() => props.onOpenBrowser(a.ref)}
              >
                <box height={1} flexDirection="row" justifyContent="space-between">
                  <text>
                    <span fg={T.focus}>
                      <b>{a.latestRevisionRef}</b>
                    </span>
                    <span fg={T.ink}>
                      <b>  {truncateToWidth(a.title, Math.max(10, innerW - 18))}</b>
                    </span>
                  </text>
                  <text fg={T.muted}>{formatSpecTimestamp(a.updatedAt)}</text>
                </box>
                <text fg={T.dim}>{truncateToWidth(a.summary, Math.max(14, innerW - 2))}</text>
                <box height={1} flexDirection="row" justifyContent="space-between">
                  <text fg={T.muted}>
                    {resolveDisplayAuthorName(a.author, sessions ?? [])} · {a.annotationCount}{" "}
                    {a.annotationCount === 1 ? "note" : "notes"}
                  </text>
                  <text fg={T.focus}>Open in browser ↗</text>
                </box>
              </box>
            );
          })
        )}
      </scrollbox>
    </box>
  );
});
