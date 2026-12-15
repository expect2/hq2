import type { MarkdownOptions, ScrollBoxRenderable, SyntaxStyle, TextareaRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  LocalSlackAssignmentSummary,
  MentionSuggestionResult,
  PendingWorkCleanupRequest,
  SlackPrivateAssignmentStatus,
} from "../../shared/protocol.js";
import type { ThreadPageResolution } from "../../pages/types.js";
import type { ResolvedPointPerson } from "../../shared/workspace.js";
import type { ArtifactCardAction, ArtifactSummary } from "../../shared/artifacts.js";
import { ArtifactCard } from "./ArtifactCard.js";
import { OPTIMISTIC_ID_PREFIX } from "../BoardView.js";
import { getActiveThemeName, statusGlyph, T } from "../tokens.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import {
  formatHumanStatus,
  formatSpecTimestamp,
  isAgentMessage,
  messageAuthorName,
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
import { FilteredLinesList, restoreTopPassage, type PaneFilterView } from "./less-reader.js";
import {
  buildMineThreadView,
  calendarDayKey,
  canGroupSpeakerTurn,
  formatDayBreakLabel,
  formatMessageClockTime,
  hiddenRepliesLabel,
  isWrittenByMe,
  mineToggleAnchor,
  speakerTurnKey,
} from "./nav-model.js";
import {
  BOTTOM_ANCHOR_CONTENT_OPTIONS,
  DayBreakDivider,
  TOP_ALIGN_CONTENT_OPTIONS,
  YOUR_BAND_BORDER,
  yourBandBackground,
} from "./ConversationParts.js";
import { PromptBox, type PromptBoxHandle, type PromptCompletionItem } from "./PromptBox.js";
import { decisionAsksYouLine } from "./request-wording.js";
import { TypingIndicatorBar } from "./TypingIndicatorBar.js";
import { guestFromLabel, guestStripHint } from "./setup-model.js";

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
  /** Guest lit in the expanded strip (↑↓ choose it), or -1. */
  selectedGuestIndex?: number;
  /** Profile of the guest whose removal waits for a second `x`. */
  pendingGuestRemoval?: string | null;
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
  /** Optional Chat | Page tab inside ThreadDrawer (strictly lazy Page resolution). */
  activeTab?: "chat" | "page";
  onSelectTab?: (tab: "chat" | "page") => void;
  threadPage?: {
    loading: boolean;
    error?: string | null;
    resolution?: ThreadPageResolution | null;
  };
  onCreateAndOpenThreadPage?: () => void;
  onOpenThreadPage?: (pageId: string) => void;
  typingNames?: readonly string[];
  reducedMotion?: boolean;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  promptControlRef?: MutableRefObject<PromptBoxHandle | null>;
  onUserDraftEdit?: (draftKey: string, nextText: string) => void;
  mentionHint?: MentionSuggestionResult | null;
  onMentionHintVisibilityChange?: (visible: boolean, hint: MentionSuggestionResult | null) => void;
  onFocusComposer: () => void;
  onRemoveGuest: (profile: string) => void;
  onOpenArtifactPassage?: (passage: ArtifactPassageLink) => void;
  /** Optional clickable door on the right of the header (e.g., narrow-mode toggle to the helper's live session). */
  headerAction?: { label: string; onClick: () => void };
  onClose: () => void;
  /** First line of the thread's first post, shown in the header next to the team's name. */
  threadTitle?: string;
  /** When rendering a helper's thread, renders daemon-posted (`profile: "hq2"`) messages as `◇ <title>` + `helper` badge. */
  helperAuthorTitle?: string;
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
  /** Set while this thread asks the human for a decision that is not answered yet. */
  asksYou?: { author: string } | null;
  /** "Only mine": the ids of the replies to show (by the human or to him); null shows every reply. */
  mineIds?: ReadonlySet<string> | null;
  /** Set on each switch of "only mine" (a new object each time): the reply that was at the top, null for the end. */
  mineSwitch?: { top: { id: string; offset: number } | null } | null;
  /** The signed-in human's Board account id (none while unknown): messages carrying it read "You". */
  myAccountIds?: readonly string[];
  /** Optional clock override for deterministic timestamp & day-break rendering in tests. */
  nowMs?: number;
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
  isMe: boolean;
  authorBadge?: string | null;
  groupedWithPrev: boolean;
  marginTop: number;
  width: number;
  nowMs?: number;
  passage: ArtifactPassageLink | null;
  isPassageSelected: boolean;
  syntaxStyle: SyntaxStyle;
  renderBlock?: MarkdownOptions["renderBlock"];
  searchController?: NativeSearchController;
  ground: string;
  onOpenArtifactPassage?: (passage: ArtifactPassageLink) => void;
}) {
  const {
    msg,
    isRoot,
    author,
    isMe,
    authorBadge,
    groupedWithPrev,
    marginTop,
    width,
    nowMs,
    passage,
    isPassageSelected,
    syntaxStyle,
    renderBlock,
    searchController,
    ground,
    onOpenArtifactPassage,
  } = props;
  const inlineHook = useMemo(
    () => makeSearchInlineHook(searchController, msg.id),
    [searchController, msg.id],
  );
  const time = formatMessageClockTime(msg.createdAt, nowMs);
  const isPending = msg.id.startsWith(OPTIMISTIC_ID_PREFIX);
  const rowBg = isMe ? yourBandBackground(ground) : ground;
  const rowWidth = Math.max(20, width - 1);

  return (
    <box
      id={`tmsg-${msg.id}`}
      flexDirection="column"
      width={rowWidth}
      border={isMe ? ["left"] : undefined}
      customBorderChars={isMe ? YOUR_BAND_BORDER : undefined}
      borderColor={isMe ? T.borderStrong : undefined}
      paddingLeft={isMe ? 1 : 2}
      paddingRight={2}
      marginTop={marginTop}
      backgroundColor={rowBg}
    >
      {!groupedWithPrev ? (
        <box height={1} flexDirection="row" justifyContent="space-between">
          <text wrapMode="none">
            <span fg={T.ink}>
              <b>{author}</b>
            </span>
            {authorBadge ? <span fg={T.muted}>{authorBadge}</span> : null}
            {time ? <span fg={T.muted}>{`  ${time}`}</span> : null}
            {isPending ? <span fg={T.muted}>{"  sending…"}</span> : null}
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
      ) : null}
      <markdown
        content={msg.text}
        syntaxStyle={syntaxStyle}
        renderBlock={renderBlock}
        inlineHook={inlineHook}
        fg={isRoot ? T.ink : T.dim}
        bg={rowBg}
        conceal={true}
      />
    </box>
  );
});

const HELPER_DAEMON_NOTICE_RE =
  /^(?:Seen in thread\b|\[quota\b|Helper\s+[A-Za-z0-9_-]+\s+closed\b)/i;

function isHelperDaemonNotice(text: string | undefined): boolean {
  return HELPER_DAEMON_NOTICE_RE.test((text ?? "").trim());
}

const ThreadStreamBody = memo(function ThreadStreamBody(props: {
  width: number;
  ground: string;
  nowMs?: number;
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
  mineIds?: ReadonlySet<string> | null;
  mineSwitch?: { top: { id: string; offset: number } | null } | null;
  myAccountIds?: readonly string[];
  helperAuthorTitle?: string;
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
    nowMs,
    newMarker: fullNewMarker,
    mineIds,
    mineSwitch,
    myAccountIds,
    helperAuthorTitle,
  } = props;

  const renderer = useRenderer();
  const themeName = getActiveThemeName();
  const localScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const effectiveScrollRef = scrollboxRef ?? localScrollRef;
  const syntaxStyle = useHq2MarkdownStyle();
  const codeRenderer = useMemo(() => makeCodeSurfaceRenderer(renderer), [renderer, themeName]);
  const innerW = Math.max(18, width - 5);

  const allReplies = thread?.replies;
  const mine = useMemo(
    () => (thread && mineIds ? buildMineThreadView(thread.replies, mineIds) : null),
    [thread, mineIds],
  );
  const replies = useMemo(() => (mine ? mine.shown.map((s) => s.reply) : (allReplies ?? [])), [mine, allReplies]);
  // "new since you left" counts, in the short view, only the shown replies that are new.
  const newMarker = useMemo(() => {
    if (!fullNewMarker || !mine) return fullNewMarker;
    const end = fullNewMarker.afterCount + fullNewMarker.count;
    const at = mine.shown.findIndex((s) => s.index >= fullNewMarker.afterCount);
    if (at < 0) return null;
    const count = mine.shown.filter((s) => s.index >= fullNewMarker.afterCount && s.index < end).length;
    return count > 0 ? { afterCount: at, count } : null;
  }, [fullNewMarker, mine]);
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

  // After "only mine" is switched on or off: the same reply back at the top of the view.
  const repliesRef = useRef(replies);
  repliesRef.current = replies;
  useEffect(() => {
    if (!mineSwitch || !thread) return;
    const sb = effectiveScrollRef.current;
    const bridge = historyBridgeRef?.current;
    if (!sb || sb.isDestroyed) return;
    const target = mineToggleAnchor(thread.replies, mineIds ?? new Set(), mineSwitch.top, Boolean(mineIds));
    if (target === "end" || target === null) {
      sb.scrollTo(Infinity);
      sb.afterLayout(() => {
        if (!sb.isDestroyed) sb.scrollTo(Infinity);
      });
      return;
    }
    const idx = repliesRef.current.findIndex((r) => r.id === target.id);
    const restore = () => {
      if (!sb.isDestroyed) restoreTopPassage(sb, "tmsg-", target);
    };
    if (bridge) {
      if (idx >= 0) bridge.ensureIndexMounted(idx, { scrollTop: false });
      bridge.runAfterMount(restore, { settled: true });
    } else {
      sb.afterLayout(restore);
    }
    // Runs once per switch: `mineSwitch` is a new object each time.
  }, [mineSwitch]);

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

  const rowWidth = Math.max(20, width - 1);
  const effectiveSessions = sessions ?? [];
  const effectiveAccountIds = myAccountIds ?? [];
  const rootDayKey = thread ? calendarDayKey(thread.root.createdAt) : null;

  const trimmedHelperAuthorTitle = helperAuthorTitle?.trim() || undefined;
  const isHelperReportMsg = (msg: BoardMessage): boolean =>
    Boolean(
      trimmedHelperAuthorTitle &&
        msg.by?.profile?.trim().toLowerCase() === "hq2" &&
        !isHelperDaemonNotice(msg.text),
    );

  const renderMsg = (
    msg: BoardMessage,
    isRoot: boolean,
    opts: { groupedWithPrev: boolean; marginTop: number },
  ) => {
    // The signed-in human reads "You"; another person keeps their name; an account id is never shown.
    const isMe = isWrittenByMe(msg.by, effectiveAccountIds);
    const isHelperDaemonAuthor = isHelperReportMsg(msg);
    const isAgent = isHelperDaemonAuthor ? false : isAgentMessage(msg.by, effectiveAccountIds);
    const author = isHelperDaemonAuthor
      ? `◇ ${truncateToWidth(trimmedHelperAuthorTitle!, 28)}`
      : messageAuthorName(msg.by, effectiveSessions, effectiveAccountIds);
    const authorBadge = isHelperDaemonAuthor ? "  helper" : isAgent ? "  agent" : null;
    const passage = extractArtifactPassageRef(msg);
    const isPassageSelected = Boolean(passage && msg.id === activePassageMsgId);
    return (
      <ThreadMessageRow
        key={msg.id}
        msg={msg}
        isRoot={isRoot}
        author={author}
        isMe={isMe}
        authorBadge={authorBadge}
        groupedWithPrev={opts.groupedWithPrev}
        marginTop={opts.marginTop}
        width={width}
        nowMs={nowMs}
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

  const replyEntries = useMemo(() => {
    const out: Array<{
      reply: BoardMessage;
      absIdx: number;
      showDayBreak: boolean;
      dayLabel: string;
      hasNewMarkerBefore: boolean;
      groupedWithPrev: boolean;
      marginTop: number;
      replyCard: ReturnType<typeof resolveArtifactCardForMessage>;
      hiddenAfter: number;
    }> = [];
    let prevDayKey: string | null =
      history.startIndex === 0
        ? rootDayKey
        : calendarDayKey(replies[history.startIndex - 1]?.createdAt);
    let prevTurnMeta: {
      speakerKey: string | null;
      createdAt: string;
      pending: boolean;
      breaksAfter: boolean;
    } | null = null;

    for (let i = 0; i < visibleReplies.length; i++) {
      const r = visibleReplies[i]!;
      const absIdx = history.startIndex + i;
      const dayKey = calendarDayKey(r.createdAt);
      const showDayBreak = Boolean(dayKey && dayKey !== prevDayKey);
      const hasNewMarkerBefore = Boolean(newMarker && absIdx === newMarker.afterCount);
      const replyCard = props.artifacts?.length
        ? resolveArtifactCardForMessage(r, props.artifacts)
        : undefined;
      const hiddenAfter = mine?.shown[absIdx]?.hiddenAfter ?? 0;
      const isMe = isWrittenByMe(r.by, effectiveAccountIds);
      const speakerKey = isHelperReportMsg(r)
        ? "helper-report"
        : speakerTurnKey({ isMe, by: r.by });
      const isPending = r.id.startsWith(OPTIMISTIC_ID_PREFIX);
      const hasPassage = Boolean(extractArtifactPassageRef(r));
      const breaksBefore = showDayBreak || hasNewMarkerBefore || Boolean(replyCard) || hasPassage;
      const groupedWithPrev =
        prevTurnMeta !== null &&
        canGroupSpeakerTurn(prevTurnMeta, {
          speakerKey,
          createdAt: r.createdAt,
          pending: isPending,
          breaksBefore,
        });
      const marginTop = groupedWithPrev || showDayBreak || hasNewMarkerBefore || i === 0 ? 0 : 1;

      out.push({
        reply: r,
        absIdx,
        showDayBreak,
        dayLabel: showDayBreak ? formatDayBreakLabel(r.createdAt, nowMs) : "",
        hasNewMarkerBefore,
        groupedWithPrev,
        marginTop,
        replyCard,
        hiddenAfter,
      });

      prevDayKey = dayKey ?? prevDayKey;
      prevTurnMeta = {
        speakerKey,
        createdAt: r.createdAt,
        pending: isPending,
        breaksAfter: Boolean(replyCard) || hiddenAfter > 0,
      };
    }
    return out;
  }, [
    visibleReplies,
    history.startIndex,
    replies,
    rootDayKey,
    newMarker,
    props.artifacts,
    mine,
    effectiveAccountIds,
    effectiveSessions,
    trimmedHelperAuthorTitle,
    nowMs,
  ]);

  // "new since you left": one line before the first reply the human had not seen when the thread was opened.
  const markerLabel = newMarker
    ? newMarker.afterCount === 0
      ? ` not read yet (${newMarker.count}) `
      : ` new since you left (${newMarker.count}) `
    : "";
  const markerSide = Math.max(3, Math.floor((innerW - markerLabel.length) / 2));
  const renderHidden = (key: string, n: number, marginTop = 0, marginBottom = 1) => (
    <box key={key} id={key} height={1} paddingLeft={2} marginTop={marginTop} marginBottom={marginBottom}>
      <text wrapMode="none" fg={T.muted}>
        {truncateToWidth(hiddenRepliesLabel(n), innerW)}
      </text>
    </box>
  );
  const renderMarker = (marginTop: number) => (
    <box key="tmsg-new-marker" id="tmsg-new-marker" height={1} paddingLeft={2} marginTop={marginTop} marginBottom={1}>
      <text wrapMode="none">
        <span fg={T.focus}>{"─".repeat(markerSide)}</span>
        <span fg={T.focus}>
          <b>{markerLabel}</b>
        </span>
        <span fg={T.focus}>{"─".repeat(markerSide)}</span>
      </text>
    </box>
  );

  const repliesRuleLabel = thread
    ? `${thread.replies.length} ${thread.replies.length === 1 ? "reply" : "replies"} `
    : "";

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
      contentOptions={thread && !loadingError && !filterView ? BOTTOM_ANCHOR_CONTENT_OPTIONS : TOP_ALIGN_CONTENT_OPTIONS}
      paddingTop={0}
    >
      {loadingError ? (
        <box paddingLeft={2} paddingRight={2} paddingTop={1}>
          <text fg={T.danger}>Failed to load thread: {loadingError}</text>
        </box>
      ) : !thread ? (
        <box paddingLeft={2} paddingTop={1}>
          <text fg={T.muted}>Loading thread…</text>
        </box>
      ) : filterView ? (
        <FilteredLinesList filterView={filterView} itemPrefix="tmsg-" ground={ground} padX={2} />
      ) : (
        <box flexDirection="column" paddingBottom={0}>
          {rootDayKey ? (
            <DayBreakDivider
              key={`day-root-${rootDayKey}`}
              label={formatDayBreakLabel(thread.root.createdAt, nowMs)}
              width={rowWidth}
              ground={ground}
            />
          ) : null}
          {renderMsg(thread.root, true, { groupedWithPrev: false, marginTop: 0 })}
          {props.rootArtifact ? (
            <box paddingLeft={2} marginTop={1}>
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
          <box height={1} width={rowWidth} paddingLeft={2} paddingRight={2} marginTop={1} marginBottom={1}>
            <text wrapMode="none">
              <span fg={T.muted}>{repliesRuleLabel}</span>
              <span fg={T.border}>
                {"─".repeat(Math.max(4, rowWidth - 4 - displayWidth(repliesRuleLabel)))}
              </span>
            </text>
          </box>
          {history.hiddenAboveCount > 0 ? (
            <box height={1} paddingLeft={2} marginBottom={1}>
              <text fg={T.muted}>
                ↑ {history.hiddenAboveCount} earlier replies — scroll up or press g to load
              </text>
            </box>
          ) : null}
          {mine && mine.hiddenBefore > 0 && history.startIndex === 0
            ? renderHidden("tgap-first", mine.hiddenBefore, 0, 1)
            : null}
          {replyEntries.flatMap((entry, i) => {
            const { reply: r, showDayBreak, dayLabel, hasNewMarkerBefore, groupedWithPrev, marginTop, replyCard, hiddenAfter } = entry;
            const out: ReactNode[] = [];
            if (showDayBreak) {
              out.push(
                <DayBreakDivider
                  key={`day-${r.id}`}
                  label={dayLabel}
                  width={rowWidth}
                  ground={ground}
                  marginTop={i === 0 ? 0 : 1}
                />,
              );
            }
            if (hasNewMarkerBefore) {
              out.push(renderMarker(i === 0 || showDayBreak ? 0 : 1));
            }
            out.push(renderMsg(r, false, { groupedWithPrev, marginTop }));
            if (replyCard) {
              out.push(
                <box key={`tcard-${r.id}`} paddingLeft={2} marginTop={1}>
                  <ArtifactCard
                    id={replyArtifactCardId(r.id)}
                    artifact={replyCard.artifact}
                    author={resolveDisplayAuthorName(replyCard.artifact.author, effectiveSessions)}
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
                </box>,
              );
            }
            if (hiddenAfter > 0) out.push(renderHidden(`tgap-${r.id}`, hiddenAfter, 1, 0));
            return out;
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
          <span fg={T.dim}>{truncateToWidth(channelTitle, Math.max(8, Math.floor(width * 0.36)))}</span>
          <span fg={T.muted}>{"  /  "}</span>
          <span fg={T.ink}>
            <b>
              {truncateToWidth(
                props.threadTitle || "Thread",
                Math.max(
                  8,
                  width -
                    Math.min(displayWidth(channelTitle), Math.floor(width * 0.36)) -
                    28 -
                    (props.previewBadge ? 10 : 0) -
                    (props.onSelectTab ? 15 : 0),
                ),
              )}
            </b>
          </span>
          {props.previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
        </text>
        <box flexDirection="row" flexShrink={0} gap={2}>
          {props.onSelectTab ? (
            <box flexDirection="row" flexShrink={0} gap={1}>
              <text
                wrapMode="none"
                fg={(props.activeTab ?? "chat") === "chat" ? T.focus : T.muted}
                onMouseDown={() => props.onSelectTab?.("chat")}
              >
                {(props.activeTab ?? "chat") === "chat" ? <b>Chat</b> : "Chat"}
              </text>
              <text wrapMode="none" fg={T.border}>
                │
              </text>
              <text
                wrapMode="none"
                fg={props.activeTab === "page" ? T.focus : T.muted}
                onMouseDown={() => props.onSelectTab?.("page")}
              >
                {props.activeTab === "page" ? <b>Page</b> : "Page"}
              </text>
            </box>
          ) : null}
          {props.headerAction ? (
            <text wrapMode="none" fg={T.focus} onMouseDown={props.headerAction.onClick}>
              {props.headerAction.label}
            </text>
          ) : null}
          <text wrapMode="none" fg={T.muted}>
            {thread ? `${thread.replies.length} ${thread.replies.length === 1 ? "reply" : "replies"}` : ""}
          </text>
        </box>
      </box>
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {props.activeTab === "page" ? (
        (() => {
          const tp = props.threadPage;
          const res = tp?.resolution;
          const page = res?.page;
          const openAsks = (page?.tasks ?? []).filter(
            (t) => t.status === "waiting_to_deliver" || t.status === "claimed",
          ).length;
          const pendingProposals = (page?.proposals ?? []).filter((p) => p.status === "pending").length;
          const collabCount = page?.members?.length ?? res?.audiencePreview.length ?? 0;
          const innerW = Math.max(24, width - 6);
          return (
            <box
              flexGrow={1}
              flexShrink={1}
              flexBasis={0}
              flexDirection="column"
              paddingLeft={2}
              paddingRight={2}
              paddingTop={1}
              gap={1}
              backgroundColor={ground}
            >
              {tp?.loading ? (
                <text fg={T.muted}>Checking thread page…</text>
              ) : tp?.error ? (
                <box flexDirection="column" padding={1} backgroundColor={T.elevated}>
                  <text fg={T.danger}>
                    <b>Could not load thread page</b>
                  </text>
                  <text fg={T.dim}>{truncateToWidth(tp.error, innerW)}</text>
                </box>
              ) : !res?.materialized || !page ? (
                <box flexDirection="column" padding={1} gap={1} backgroundColor={T.elevated}>
                  <text fg={T.ink}>
                    <b>No page for this thread yet</b>
                  </text>
                  <text fg={T.dim}>
                    {truncateToWidth(
                      `Living Pages stay lazy until you create one. Audience: ${collabCount} collaborator${collabCount === 1 ? "" : "s"}.`,
                      innerW,
                    )}
                  </text>
                  <box flexDirection="row" gap={2} paddingTop={1}>
                    <text
                      bg={T.focus}
                      fg={T.paper}
                      onMouseDown={props.onCreateAndOpenThreadPage}
                    >
                      <b> Create &amp; open page ↗ </b>
                    </text>
                    <text fg={T.muted} onMouseDown={() => props.onSelectTab?.("chat")}>
                      Back to chat
                    </text>
                  </box>
                </box>
              ) : (
                <box flexDirection="column" padding={1} gap={1} backgroundColor={T.elevated}>
                  <text fg={T.ink}>
                    <b>{truncateToWidth(page.title, innerW)}</b>
                  </text>
                  <text>
                    <span fg={T.working}>rev {page.seq}</span>
                    <span fg={T.muted}> · </span>
                    <span fg={openAsks > 0 ? T.warn : T.muted}>
                      {openAsks} open {openAsks === 1 ? "ask" : "asks"}
                    </span>
                    <span fg={T.muted}> · </span>
                    <span fg={pendingProposals > 0 ? T.warn : T.muted}>
                      {pendingProposals} pending {pendingProposals === 1 ? "proposal" : "proposals"}
                    </span>
                    <span fg={T.muted}> · {collabCount} collaborators</span>
                  </text>
                  {page.blocks.length > 0 ? (
                    <box flexDirection="column" paddingTop={1}>
                      {page.blocks.slice(0, 4).map((blk) => {
                        const summary =
                          blk.type === "heading" || blk.type === "paragraph" || blk.type === "callout"
                            ? blk.text
                            : blk.type === "table"
                              ? `[Table: ${blk.table.title ?? blk.table.tableId} · ${blk.table.rowOrder.length} rows]`
                              : `[${blk.type}]`;
                        return (
                          <text key={blk.blockId} fg={T.dim}>
                            {truncateToWidth(summary, innerW)}
                          </text>
                        );
                      })}
                    </box>
                  ) : pendingProposals > 0 ? (
                    <text fg={T.dim}>
                      Draft proposals ready — open draft to review &amp; co-edit.
                    </text>
                  ) : (
                    <text fg={T.muted}>Empty page — open draft to start writing.</text>
                  )}
                  <box flexDirection="row" gap={2} paddingTop={1}>
                    <text
                      bg={T.focus}
                      fg={T.paper}
                      onMouseDown={() => props.onOpenThreadPage?.(res.pageId)}
                    >
                      <b> Open draft ↗ </b>
                    </text>
                    <text fg={T.muted} onMouseDown={() => props.onSelectTab?.("chat")}>
                      Back to chat
                    </text>
                  </box>
                  <text>
                    <span fg={T.ink}>↵</span>
                    <span fg={T.muted}> open draft  </span>
                    <span fg={T.ink}>p</span>
                    <span fg={T.muted}> open  </span>
                    <span fg={T.ink}>c</span>
                    <span fg={T.muted}> chat</span>
                  </text>
                </box>
              )}
            </box>
          );
        })()
      ) : (
        <>

      {/* Guests of the thread (agents invited from elsewhere): one row; `p` lists them, ↑↓ choose, `x` twice removes. */}
      {guests.length === 1 ? (
        (() => {
          const g = guests[0]!;
          const pendingName = props.pendingGuestRemoval === g.profile ? g.name : null;
          const hint = guestStripHint({ count: 1, expanded: false, reading: focusedRegion === "panel", pendingRemovalName: pendingName });
          return (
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
                <span fg={T.ink}>{truncateToWidth(g.name, Math.max(8, width - 24 - hint.length))}</span>
                <span fg={T.muted}> · {guestFromLabel(g.homeLabel)}</span>
              </text>
              <text
                wrapMode="none"
                flexShrink={0}
                fg={pendingName ? T.danger : T.muted}
                onMouseDown={() => props.onRemoveGuest(g.profile)}
              >
                {hint}
              </text>
            </box>
          );
        })()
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
              const pending = guests.find((g) => g.profile === props.pendingGuestRemoval);
              const toggleHint = guestStripHint({
                count: guests.length,
                expanded: guestsExpanded,
                reading: focusedRegion === "panel",
                pendingRemovalName: pending?.name ?? null,
              });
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
                  <text wrapMode="none" flexShrink={0} fg={pending ? T.danger : T.muted} onMouseDown={toggleGuests}>
                    {toggleHint}
                  </text>
                </>
              );
            })()}
          </box>
          {guestsExpanded
            ? guests.map((g, i) => {
                const lit = i === (props.selectedGuestIndex ?? -1);
                return (
                  <box
                    key={g.profile}
                    height={1}
                    flexDirection="row"
                    justifyContent="space-between"
                    backgroundColor={lit ? T.selection : undefined}
                  >
                    <text wrapMode="none">
                      <span fg={T.focus}>{lit ? "▸ " : "  "}</span>
                      <span fg={T.ink}>{truncateToWidth(g.name, Math.max(8, width - 26))}</span>
                      <span fg={T.muted}> · {guestFromLabel(g.homeLabel)}</span>
                    </text>
                    <text wrapMode="none" flexShrink={0} fg={T.danger} onMouseDown={() => props.onRemoveGuest(g.profile)}>
                      Remove
                    </text>
                  </box>
                );
              })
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
        nowMs={props.nowMs}
        newMarker={props.newMarker}
        rootArtifact={props.rootArtifact}
        rootArtifactAuthor={props.rootArtifactAuthor}
        selectedCardActionIndex={props.selectedCardActionIndex}
        onOpenArtifactAction={props.onOpenArtifactAction}
        mineIds={props.mineIds}
        mineSwitch={props.mineSwitch}
        myAccountIds={props.myAccountIds}
        helperAuthorTitle={props.helperAuthorTitle}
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

      {props.asksYou && thread ? (
        <box flexShrink={0} width={width} paddingLeft={2} paddingRight={2} backgroundColor={ground}>
          <text fg={T.warn}>{decisionAsksYouLine(props.asksYou.author)}</text>
        </box>
      ) : null}

      <PromptBox
        width={width}
        draftKey={props.draftKey}
        draftsRef={props.draftsRef}
        focused={composerFocused}
        resolveAudience={resolveEffectiveAudience}
        computeCompletions={thread ? props.computeCompletions : undefined}
        onSubmit={props.onSubmitDraft}
        onUserDraftEdit={props.onUserDraftEdit}
        mentionHint={props.mentionHint}
        onMentionHintVisibilityChange={props.onMentionHintVisibilityChange}
        sending={props.sending || !thread}
        maxLines={height >= 36 ? 8 : height >= 28 ? 6 : 4}
        textareaRef={props.textareaRef}
        controlRef={props.promptControlRef}
        onFocusClick={props.onFocusComposer}
      />
        </>
      )}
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
  /** Active team helpers shown in a quiet HELPERS subsection below persistent members. */
  helpers?: readonly AgentSession[];
  /** Live pending worktree cleanup decisions for helpers in this drawer. */
  pendingWorkCleanups?: readonly PendingWorkCleanupRequest[];
  onReviewWorkCleanup?: (request: PendingWorkCleanupRequest) => void;
  /** Operator-local privacy-safe private Slack assignments (channel label/ID, agent, status, deep link — zero message text). */
  slackAssignments?: readonly LocalSlackAssignmentSummary[];
  onOpenSlackLink?: (url: string) => void;
  pointPersonId?: string;
  pointPersonDetails?: ResolvedPointPerson;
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

export function formatSlackAssignmentStatus(status: SlackPrivateAssignmentStatus): {
  label: string;
  color: string;
} {
  switch (status) {
    case "active":
      return { label: "active", color: T.working };
    case "muted":
      return { label: "muted", color: T.muted };
    case "uncertain_delivery":
      return { label: "uncertain delivery", color: T.warn };
    case "delivery_unavailable":
      return { label: "delivery unavailable", color: T.danger };
  }
}

export const SlackAssignmentRow = memo(function SlackAssignmentRow(props: {
  assignment: LocalSlackAssignmentSummary;
  width: number;
  selected?: boolean;
  onOpenLink?: (url: string) => void;
}) {
  const { assignment, width, selected = false, onOpenLink } = props;
  const innerW = Math.max(16, width - 4);
  const badge = formatSlackAssignmentStatus(assignment.status);
  const where =
    assignment.kind === "dm"
      ? `DM @${assignment.agentName}`
      : assignment.slackChannelLabel
        ? `#${assignment.slackChannelLabel.replace(/^#/, "")}`
        : assignment.slackChannelId;
  const headerText = `${where} · @${assignment.agentName}`;
  const linkLabel = "Open in Slack ↗";
  const detailText = assignment.lastError
    ? assignment.lastError
    : `${assignment.assignmentId} · ${assignment.slackChannelId}`;

  return (
    <box
      flexDirection="column"
      width={Math.max(16, width - 2)}
      marginLeft={1}
      marginBottom={1}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={selected ? T.selection : T.elevated}
      onMouseDown={() => onOpenLink?.(assignment.deepLink)}
    >
      <box height={1} flexDirection="row" justifyContent="space-between">
        <text wrapMode="none">
          <span fg={selected ? T.focus : badge.color}>● </span>
          <span fg={T.ink}>
            <b>{truncateToWidth(headerText, Math.max(8, innerW - displayWidth(badge.label) - 4))}</b>
          </span>
        </text>
        <text fg={badge.color} wrapMode="none">
          {badge.label}
        </text>
      </box>
      <box height={1} paddingLeft={2} flexDirection="row" justifyContent="space-between">
        <text fg={T.dim} wrapMode="none">
          {truncateToWidth(detailText, Math.max(8, innerW - displayWidth(linkLabel) - 4))}
        </text>
        <text
          fg={T.focus}
          wrapMode="none"
          onMouseDown={(event) => {
            event.stopPropagation();
            onOpenLink?.(assignment.deepLink);
          }}
        >
          {linkLabel}
        </text>
      </box>
    </box>
  );
});

export const AgentsDrawer = memo(function AgentsDrawer(props: AgentsDrawerProps) {
  const {
    width,
    height,
    title,
    channelTitle,
    members,
    helpers = [],
    slackAssignments = [],
    pointPersonId,
    pointPersonDetails,
    selectedIndex,
    focused,
    narrowMode,
  } = props;
  const innerW = Math.max(20, width - 4);
  const visibleHelpers = helpers.filter((h) => h.kind === "work" && Boolean(h.work));
  const memberIds = new Set(members.map((m) => m.id));
  const visibleSlackAssignments =
    memberIds.size > 0
      ? slackAssignments.filter((a) => memberIds.has(a.targetSessionId))
      : slackAssignments;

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
        {pointPersonDetails?.waitingForPointPerson ? (
          <box
            height={1}
            width={width - 2}
            marginLeft={1}
            marginBottom={1}
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={T.elevated}
          >
            <text fg={T.warn} wrapMode="none">
              Waiting for a point person
            </text>
          </box>
        ) : null}
        {members.length === 0 ? (
          <box paddingLeft={2}>
            <text fg={T.muted}>No agents in this conversation.</text>
          </box>
        ) : (
          members.map((m, idx) => {
            const rowIdx = idx + 1;
            const isSel = focused && selectedIndex === rowIdx;
            const isEffectivePoint = pointPersonDetails
              ? pointPersonDetails.effective?.id === m.id
              : m.id === pointPersonId;
            const isDesignatedPoint = pointPersonDetails?.designated?.id === m.id;
            const isCovering = Boolean(pointPersonDetails?.isFallback && isEffectivePoint);
            const isDesignatedPaused = Boolean(
              isDesignatedPoint &&
                (pointPersonDetails?.isFallback || pointPersonDetails?.waitingForPointPerson),
            );
            const designatedPauseLabel =
              pointPersonDetails?.fallbackReason === "quota_limited"
                ? "quota paused"
                : pointPersonDetails?.fallbackReason === "disconnected"
                  ? "offline"
                  : "paused";
            const isDesignatedOrEffective = pointPersonDetails
              ? isDesignatedPoint && !pointPersonDetails.isFallback
              : isEffectivePoint;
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
                    {isCovering ? (
                      <span fg={T.focus}>{"  point person · covering"}</span>
                    ) : isEffectivePoint ? (
                      <span fg={T.focus}>{"  point person"}</span>
                    ) : isDesignatedPaused ? (
                      <span fg={T.warn}>{`  point person · ${designatedPauseLabel}`}</span>
                    ) : null}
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
                      ...(!isDesignatedOrEffective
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
        {visibleHelpers.length > 0 ? (
          <box flexDirection="column" marginTop={1}>
            <box height={1} paddingLeft={2} marginBottom={1}>
              <text fg={T.muted} wrapMode="none">
                HELPERS ({visibleHelpers.length})
              </text>
            </box>
            {visibleHelpers.map((h, hIdx) => {
              const work = h.work!;
              const rowIdx = 1 + members.length + hIdx;
              const isSel = focused && selectedIndex === rowIdx;
              const hPending = h.pendingInteraction ?? h.pendingInteractions?.[0] ?? null;
              const hCleanup = props.pendingWorkCleanups?.find((r) => r.workSessionId === h.id) ?? null;
              const needsYou = Boolean(hPending || hCleanup);
              const statusLabel = hPending
                ? hPending.kind
                : hCleanup
                  ? "needs you"
                  : work.state === "running" || h.status === "working"
                    ? "working…"
                    : work.state === "review"
                      ? "review"
                      : "stopped";
              const statusColor = needsYou
                ? T.warn
                : work.state === "running" || h.status === "working"
                  ? T.working
                  : T.muted;
              const detailLine = [
                `started by ${work.ownerName}`,
                work.activePass?.requesterName ? `for ${work.activePass.requesterName}` : "",
                work.branch,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <box
                  key={h.id}
                  flexDirection="column"
                  width={width - 2}
                  marginLeft={1}
                  marginBottom={1}
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={isSel ? T.selection : T.elevated}
                  onMouseDown={() => props.onOpenSession(h.id)}
                >
                  <box height={1} flexDirection="row" justifyContent="space-between">
                    <text wrapMode="none">
                      <span fg={isSel ? T.focus : T.muted}>◇ </span>
                      <span fg={isSel || needsYou ? T.ink : T.dim}>
                        {isSel || needsYou ? (
                          <b>{truncateToWidth(work.title, Math.max(10, innerW - displayWidth(statusLabel) - 5))}</b>
                        ) : (
                          truncateToWidth(work.title, Math.max(10, innerW - displayWidth(statusLabel) - 5))
                        )}
                      </span>
                    </text>
                    <text
                      fg={statusColor}
                      wrapMode="none"
                      onMouseDown={
                        !hPending && hCleanup
                          ? (event) => {
                              event.stopPropagation();
                              props.onReviewWorkCleanup?.(hCleanup);
                            }
                          : undefined
                      }
                    >
                      {statusLabel}
                    </text>
                  </box>
                  <box height={1} paddingLeft={2}>
                    <text fg={T.muted} wrapMode="none">
                      {truncateToWidth(detailLine, Math.max(12, innerW - 4))}
                    </text>
                  </box>
                </box>
              );
            })}
          </box>
        ) : null}
        {visibleSlackAssignments.length > 0 ? (
          <box flexDirection="column" marginTop={1}>
            <box height={1} paddingLeft={2} marginBottom={1}>
              <text fg={T.muted} wrapMode="none">
                PRIVATE SLACK ASSIGNMENTS ({visibleSlackAssignments.length})
              </text>
            </box>
            {visibleSlackAssignments.map((assignment, sIdx) => {
              const rowIdx = 1 + members.length + visibleHelpers.length + sIdx;
              const isSel = focused && selectedIndex === rowIdx;
              return (
                <SlackAssignmentRow
                  key={assignment.assignmentId}
                  assignment={assignment}
                  width={width}
                  selected={isSel}
                  onOpenLink={props.onOpenSlackLink}
                />
              );
            })}
          </box>
        ) : null}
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

// =========================================================================
// 4. Living Pages Drawer (lazy list + New private page — NO hard-coded hex!)
// =========================================================================

export interface PageListItemSummary {
  pageId: string;
  title: string;
  visibility: "thread" | "private";
  seq: number;
  updatedAt: string;
  archived?: boolean;
  openReviewCount?: number;
  stalledAskCount?: number;
  unreadCount?: number;
}

export interface PagesDrawerProps {
  width: number;
  height: number;
  channelTitle: string;
  pages: readonly PageListItemSummary[];
  loading: boolean;
  error?: string | null;
  selectedIndex: number;
  focused: boolean;
  narrowMode: boolean;
  onOpenPage: (pageId: string) => void;
  onNewPrivatePage: () => void;
  onClose: () => void;
}

export const PagesDrawer = memo(function PagesDrawer(props: PagesDrawerProps) {
  const { width, height, channelTitle, pages, loading, error, selectedIndex, focused, narrowMode } = props;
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
            <b>Pages ({pages.length})</b>
          </span>
        </text>
        <box flexDirection="row" gap={2}>
          <text fg={T.focus} onMouseDown={props.onNewPrivatePage}>
            n new private
          </text>
          <text fg={T.muted} onMouseDown={props.onClose}>
            Esc close
          </text>
        </box>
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
        {loading ? (
          <box paddingLeft={2} paddingTop={1}>
            <text fg={T.muted}>Loading pages…</text>
          </box>
        ) : error ? (
          <box paddingLeft={2} paddingTop={1}>
            <text fg={T.danger}>{truncateToWidth(error, innerW)}</text>
          </box>
        ) : pages.length === 0 ? (
          <box flexDirection="column" paddingLeft={2} paddingTop={1} gap={1}>
            <text fg={T.muted}>No Living Pages yet.</text>
            <text bg={T.focus} fg={T.paper} onMouseDown={props.onNewPrivatePage}>
              <b> + New private page </b>
            </text>
          </box>
        ) : (
          pages.map((p, idx) => {
            const isSel = focused && idx === selectedIndex;
            const reviews = p.openReviewCount ?? 0;
            const stalled = p.stalledAskCount ?? 0;
            return (
              <box
                key={p.pageId}
                flexDirection="column"
                width={width - 2}
                marginLeft={1}
                marginBottom={1}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={isSel ? T.selection : T.elevated}
                onMouseDown={() => props.onOpenPage(p.pageId)}
              >
                <box height={1} flexDirection="row" justifyContent="space-between">
                  <text>
                    <span fg={p.visibility === "private" ? T.focus : T.working}>
                      {p.visibility === "private" ? "private" : "thread"}
                    </span>
                    <span fg={T.ink}>
                      <b>  {truncateToWidth(p.title, Math.max(10, innerW - 20))}</b>
                    </span>
                  </text>
                  <text fg={T.muted}>{formatSpecTimestamp(p.updatedAt)}</text>
                </box>
                <box height={1} flexDirection="row" justifyContent="space-between">
                  <text>
                    <span fg={T.muted}>rev {p.seq}</span>
                    {reviews > 0 ? <span fg={T.warn}> · {reviews} review</span> : null}
                    {stalled > 0 ? <span fg={T.warn}> · {stalled} ask</span> : null}
                  </text>
                  <text fg={T.focus}>Open ↗</text>
                </box>
              </box>
            );
          })
        )}
      </scrollbox>
    </box>
  );
});
