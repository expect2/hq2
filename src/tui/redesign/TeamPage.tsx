import { MouseButton, type MouseEvent, type ScrollBoxRenderable, type TextareaRenderable } from "@opentui/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import type { MentionSuggestionResult } from "../../shared/protocol.js";
import { T } from "../tokens.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { Hq2CompactBadge } from "../wordmark.js";
import type { ComposerAudiencePreview } from "./model.js";
import {
  calendarDayKey,
  foldLabel,
  formatAgo,
  formatDayBreakLabel,
  formatMessageClockTime,
  type TeamPageItem,
  type TeamThreadRow,
} from "./nav-model.js";
import { collectMountedItemRects } from "./less-reader.js";
import { nativeScrollbarOptions } from "./native-list.js";
import {
  BOTTOM_ANCHOR_CONTENT_OPTIONS,
  DayBreakDivider,
  TOP_ALIGN_CONTENT_OPTIONS,
} from "./ConversationParts.js";
import { PromptBox, type PromptBoxHandle, type PromptCompletionItem } from "./PromptBox.js";
import { TypingIndicatorBar } from "./TypingIndicatorBar.js";

export interface TeamPageProps {
  width: number;
  height: number;
  /** "#web-e2e-tests" or a group's name. */
  title: string;
  /** "3 agents · monk answers first". */
  subtitle: string;
  items: readonly TeamPageItem[];
  /** The lit row. It stays lit whether the message box or the list has the keyboard. */
  selectedIndex: number;
  /** True in reading mode, when keys go to the list and not to the message box. */
  listFocused: boolean;
  boxFocused: boolean;
  narrowMode: boolean;
  previewBadge?: boolean;
  awaitingTotal: number;
  boardDisconnected?: boolean;
  typingNames?: readonly string[];
  typingThreadIds?: ReadonlySet<string>;
  /** Posts still on their way to the Board; their row says "sending…". */
  sendingIds?: ReadonlySet<string>;
  reducedMotion?: boolean;
  /** Optional clock override for deterministic timestamp & day-break rendering in tests. */
  nowMs?: number;
  scrollboxRef?: MutableRefObject<ScrollBoxRenderable | null>;
  draftKey: string;
  draftsRef: MutableRefObject<Record<string, string>>;
  resolveAudience: (draftText: string) => ComposerAudiencePreview;
  computeCompletions?: (draftText: string) => PromptCompletionItem[];
  onSubmitDraft: (plainText: string) => void;
  onUserDraftEdit?: (draftKey: string, nextText: string) => void;
  mentionHint?: MentionSuggestionResult | null;
  onMentionHintVisibilityChange?: (visible: boolean, hint: MentionSuggestionResult | null) => void;
  sending?: boolean;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  promptControlRef?: MutableRefObject<PromptBoxHandle | null>;
  onFocusComposer: () => void;
  onOpenMenu?: () => void;
  /** A click on a row: it becomes the lit row and opens, exactly as Enter would. */
  onOpenItem: (index: number) => void;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const TeamPageRowView = memo(function TeamPageRowView(props: {
  item: TeamPageItem;
  index: number;
  selected: boolean;
  typing: boolean;
  sending: boolean;
  marginTop?: number;
  nowMs?: number;
  width: number;
  onOpenItem: (index: number) => void;
}) {
  const { item, index, selected, typing, sending, marginTop = 0, nowMs, width } = props;
  const bg = selected ? T.selection : T.paper;
  const innerW = Math.max(20, width - 6);
  const marker = (
    <span fg={selected ? T.focus : T.paper}>{selected ? "▸ " : "  "}</span>
  );
  const press = useRef<{ x: number; y: number } | null>(null);
  function handleRowMouse(event: MouseEvent) {
    if (event.button !== MouseButton.LEFT) return;
    if (event.type === "down") press.current = { x: event.x, y: event.y };
    if (event.type === "drag" || event.type === "out") press.current = null;
    if (event.type === "up") {
      const start = press.current;
      press.current = null;
      if (start?.x === event.x && start.y === event.y) props.onOpenItem(index);
    }
  }

  if (item.kind === "request") {
    const what = item.requestKind === "question" ? "asks you a question" : "asks your permission";
    const head = `${item.agentName} ${what} · ${formatAgo(item.requestedAt, nowMs)}`;
    return (
      <box
        id={`tp-row-${item.id}`}
        flexDirection="column"
        width={width - 1}
        paddingLeft={1}
        paddingRight={2}
        marginBottom={1}
        backgroundColor={bg}
        onMouse={handleRowMouse}
      >
        <text wrapMode="none">
          {marker}
          <span fg={T.warn}>
            <b>{truncateToWidth(head, innerW)}</b>
          </span>
        </text>
        <text wrapMode="none" fg={T.dim}>
          {"    "}
          {truncateToWidth(item.text, innerW - 2)}
        </text>
      </box>
    );
  }

  if (item.kind === "fold") {
    const hint = item.expanded ? "Enter to fold them" : "Enter to read them";
    const label = truncateToWidth(foldLabel(item), Math.max(12, innerW - displayWidth(hint) - 2));
    return (
      <box
        id="tp-row-fold"
        height={1}
        width={width - 1}
        paddingLeft={1}
        paddingRight={2}
        marginTop={marginTop}
        flexDirection="row"
        justifyContent="space-between"
        backgroundColor={bg}
        onMouse={handleRowMouse}
      >
        <text wrapMode="none">
          {marker}
          <span fg={selected ? T.ink : T.muted}>{label}</span>
        </text>
        <text wrapMode="none" fg={selected ? T.focus : T.muted}>
          {hint}
        </text>
      </box>
    );
  }

  if (item.kind === "agent-message") {
    const who = item.isNotice
      ? `notice from ${item.from}`
      : item.to
        ? `${item.from} to ${item.to}`
        : item.from;
    const tail = item.replyCount > 0 ? ` · ${plural(item.replyCount, "reply", "replies")}` : "";
    const head = `${who} · ${formatAgo(item.createdAt, nowMs)}${tail}`;
    const headW = Math.min(displayWidth(head), Math.max(16, Math.floor(innerW * 0.45)));
    return (
      <box
        id={`tp-row-${item.id}`}
        height={1}
        width={width - 1}
        paddingLeft={1}
        paddingRight={2}
        backgroundColor={bg}
        onMouse={handleRowMouse}
      >
        <text wrapMode="none">
          {marker}
          <span fg={selected ? T.ink : T.muted}>{truncateToWidth(head, headW)}</span>
          <span fg={T.faint}>{"  "}</span>
          <span fg={selected ? T.dim : T.muted}>
            {truncateToWidth(item.text, Math.max(8, innerW - headW - 2))}
          </span>
        </text>
      </box>
    );
  }

  // A thread (A30 3-line layout + optional helper line):
  //   Line 1: selection marker + title
  //   Line 2: <startedBy> · <clockTime> · <replyCount> [· last <clockTime>] ...   [asks you · ] [● new]
  //   Line 3: <latestAuthor>: <latestText> (dim, when replyCount > 0 && latestText)
  const emphasised = item.newCount > 0 || item.asksYou;
  const startClock = formatMessageClockTime(item.createdAt, nowMs);
  const lastClock = item.replyCount > 0 ? formatMessageClockTime(item.updatedAt, nowMs) : "";
  const replyLabel = item.replyCount > 0 ? plural(item.replyCount, "reply", "replies") : "no replies yet";
  const rightPlain = [item.asksYou ? "asks you" : "", item.newCount > 0 ? "● new" : ""]
    .filter(Boolean)
    .join(" · ");
  const rightW = displayWidth(rightPlain);
  const metaLeftBudget = Math.max(12, innerW - 2 - (rightW > 0 ? rightW + 2 : 0));
  const metaLeft = [
    item.startedBy,
    startClock,
    replyLabel,
    lastClock ? `last ${lastClock}` : "",
    item.artifactRef ? `artifact ${item.artifactRef}` : "",
    sending ? "sending…" : "",
    typing ? "someone is typing…" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const latestLine =
    item.replyCount > 0 && item.latestText
      ? item.latestAuthor
        ? `${item.latestAuthor}: ${item.latestText}`
        : item.latestText
      : "";

  return (
    <box
      id={`tp-row-${item.id}`}
      flexDirection="column"
      width={width - 1}
      paddingLeft={1}
      paddingRight={2}
      marginTop={marginTop}
      backgroundColor={bg}
      onMouse={handleRowMouse}
    >
      <box height={1} flexDirection="row">
        <text wrapMode="none">
          {marker}
          <span fg={emphasised || selected ? T.ink : T.dim}>
            {emphasised || selected ? (
              <b>{truncateToWidth(item.title, innerW)}</b>
            ) : (
              truncateToWidth(item.title, innerW)
            )}
          </span>
        </text>
      </box>
      <box height={1} flexDirection="row" justifyContent="space-between">
        <text wrapMode="none" fg={typing ? T.working : T.muted}>
          {"    "}
          {truncateToWidth(metaLeft, metaLeftBudget)}
        </text>
        {rightW > 0 ? (
          <text wrapMode="none">
            {item.asksYou ? <span fg={T.warn}>asks you</span> : null}
            {item.asksYou && item.newCount > 0 ? <span fg={T.muted}>{" · "}</span> : null}
            {item.newCount > 0 ? (
              <span fg={T.focus}>
                <b>● new</b>
              </span>
            ) : null}
          </text>
        ) : null}
      </box>
      {item.works && item.works.length > 0 ? (
        <text
          wrapMode="none"
          fg={
            item.works.some((w) => w.asksYou)
              ? T.warn
              : item.works.some((w) => w.state === "running")
                ? T.working
                : T.muted
          }
        >
          {"    "}
          {truncateToWidth(
            item.works
              .map((w) => {
                const statusBits = [
                  w.asksYou ? "asks you" : w.state,
                  ...(w.model ? [w.model] : []),
                  ...(w.effort && !(w.model && w.model.toLowerCase().endsWith(`-${w.effort.toLowerCase()}`)) ? [w.effort] : []),
                ];
                return `helper "${w.title}" (${statusBits.join(" · ")})`;
              })
              .join(" · "),
            innerW - 2,
          )}
        </text>
      ) : null}
      {latestLine ? (
        <text wrapMode="none" fg={T.dim}>
          {"    "}
          {truncateToWidth(latestLine, innerW - 2)}
        </text>
      ) : null}
    </box>
  );
});

/**
 * A team's (or group's) page (A30 Slack-style layout):
 * - Threads sorted by start time (`createdAt` ascending), latest-started at the bottom right above the composer.
 * - Centered calendar day breaks between threads started on different days.
 * - Folded agent messages / notices sit above the threads; agents waiting for you sit above that.
 * - When an unread thread is scrolled out of view above, the THREADS header shows `↑ N with new replies` (`[` jumps).
 */
export const TeamPage = memo(function TeamPage(props: TeamPageProps) {
  const { width, height, title, subtitle, items, selectedIndex, narrowMode, awaitingTotal, draftKey, nowMs } = props;
  const localScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const setRef = (el: ScrollBoxRenderable | null) => {
    localScrollRef.current = el;
    if (props.scrollboxRef) props.scrollboxRef.current = el;
  };

  const unreadThreadIds = useMemo(
    () =>
      new Set(
        items
          .filter((i): i is TeamThreadRow => i.kind === "thread" && i.newCount > 0)
          .map((i) => i.id),
      ),
    [items],
  );
  const [unreadAboveCount, setUnreadAboveCount] = useState(0);

  const measureUnreadAbove = useCallback(() => {
    const sb = localScrollRef.current;
    if (!sb || sb.isDestroyed || unreadThreadIds.size === 0) {
      setUnreadAboveCount(0);
      return;
    }
    const top = Math.round(sb.scrollTop);
    if (top <= 0) {
      setUnreadAboveCount(0);
      return;
    }
    const rects = collectMountedItemRects(sb, "tp-row-");
    let count = 0;
    for (const id of unreadThreadIds) {
      const rect = rects.get(id);
      if (rect && rect.localTop + rect.height <= top) {
        count += 1;
      }
    }
    setUnreadAboveCount(count);
  }, [unreadThreadIds]);

  const measureUnreadAboveRef = useRef(measureUnreadAbove);
  measureUnreadAboveRef.current = measureUnreadAbove;

  const selectedId = items[selectedIndex]?.id;
  const selectedIndexRef = useRef(selectedIndex);
  selectedIndexRef.current = selectedIndex;
  const itemsLen = items.length;
  const itemsLenRef = useRef(itemsLen);
  itemsLenRef.current = itemsLen;
  // Scroll ONLY on mount, conversation switch (`draftKey`), or actual selected item change (`selectedId`).
  // Live refreshes or prepended items (e.g. a new permission request or older synced thread shifting `selectedIndex`
  // while `selectedId` stays the same) MUST NOT snap a scrolled-up viewport back to the bottom!
  useEffect(() => {
    const sb = localScrollRef.current;
    if (!sb || sb.isDestroyed || !selectedId) return;
    let cancelled = false;
    const syncScroll = () => {
      if (cancelled || sb.isDestroyed) return;
      const curIdx = selectedIndexRef.current;
      if (curIdx === 0) {
        sb.scrollTo(0);
      } else if (curIdx === itemsLenRef.current - 1) {
        sb.scrollTo(Infinity);
      } else {
        sb.scrollChildIntoView(`tp-row-${selectedId}`, { align: "nearest", inset: 1 });
      }
      measureUnreadAboveRef.current();
    };
    syncScroll();
    sb.afterLayout(() => {
      syncScroll();
      if (!cancelled && !sb.isDestroyed) sb.afterLayout(() => measureUnreadAboveRef.current());
    });
    return () => {
      cancelled = true;
    };
  }, [selectedId, draftKey]);

  // Separate effect: recounts off-screen unread threads on items/size/scroll changes without ever moving scrollTop.
  useEffect(() => {
    const sb = localScrollRef.current;
    if (!sb || sb.isDestroyed) {
      setUnreadAboveCount(0);
      return;
    }
    measureUnreadAbove();
    const bar = sb.verticalScrollBar;
    bar.on("change", measureUnreadAbove);
    sb.afterLayout(measureUnreadAbove);
    return () => {
      bar.off("change", measureUnreadAbove);
    };
  }, [measureUnreadAbove, width, height, itemsLen]);

  const innerW = Math.max(24, width - 4);
  const rowWidth = Math.max(20, width - 1);
  const threadCount = items.filter((i) => i.kind === "thread").length;
  const requestCount = items.filter((i) => i.kind === "request").length;
  const titleW = Math.max(10, Math.floor(innerW * 0.45));
  const firstNonRequestIdx = items.findIndex((i) => i.kind !== "request");
  const showPinnedThreadsHeader = requestCount === 0 || unreadAboveCount > 0;
  const unreadHint = unreadAboveCount > 0 ? `↑ ${unreadAboveCount} with new replies` : "";

  const body: ReactNode[] = [];
  let prevThreadDayKey: string | null = null;
  let seenNonRequestBeforeThread = false;

  items.forEach((item, idx) => {
    if (idx === 0 && item.kind === "request") {
      body.push(
        <box key="h-requests" height={1} paddingLeft={3} marginBottom={1}>
          <text fg={T.warn} wrapMode="none">
            NEEDS YOU
          </text>
        </box>,
      );
    }
    if (idx === firstNonRequestIdx && !showPinnedThreadsHeader) {
      body.push(
        <box
          key="h-threads"
          height={1}
          width={rowWidth}
          paddingLeft={2}
          paddingRight={2}
          marginBottom={1}
          marginTop={requestCount > 0 ? 1 : 0}
          flexDirection="row"
          justifyContent="space-between"
        >
          <text fg={T.muted} wrapMode="none">
            THREADS
          </text>
          {unreadHint ? (
            <text fg={T.focus} wrapMode="none">
              {unreadHint}
            </text>
          ) : null}
        </box>,
      );
    }

    if (item.kind === "fold" || item.kind === "agent-message") {
      seenNonRequestBeforeThread = true;
      body.push(
        <TeamPageRowView
          key={item.id}
          item={item}
          index={idx}
          selected={idx === selectedIndex}
          typing={false}
          sending={Boolean(props.sendingIds?.has(item.id))}
          nowMs={nowMs}
          width={width}
          onOpenItem={props.onOpenItem}
        />,
      );
      if (threadCount === 0 && idx === items.length - 1) {
        body.push(
          <box key="h-empty" height={1} paddingLeft={3} marginTop={1}>
            <text fg={T.muted} wrapMode="none">
              No threads yet. Type below to start one.
            </text>
          </box>,
        );
      }
      return;
    }

    if (item.kind === "thread") {
      const dayKey = calendarDayKey(item.createdAt);
      const showDayBreak = Boolean(dayKey && dayKey !== prevThreadDayKey);
      if (showDayBreak) {
        body.push(
          <DayBreakDivider
            key={`tp-day-${dayKey}-${idx}`}
            label={formatDayBreakLabel(item.createdAt, nowMs)}
            width={rowWidth}
            ground={T.paper}
            marginTop={prevThreadDayKey !== null || seenNonRequestBeforeThread ? 1 : 0}
          />,
        );
      }
      const isFirstThreadWithoutDayBreak = !showDayBreak && prevThreadDayKey === null;
      const threadMarginTop = showDayBreak
        ? 0
        : isFirstThreadWithoutDayBreak
          ? seenNonRequestBeforeThread
            ? 1
            : 0
          : 1;
      prevThreadDayKey = dayKey ?? prevThreadDayKey;

      body.push(
        <TeamPageRowView
          key={item.id}
          item={item}
          index={idx}
          selected={idx === selectedIndex}
          typing={Boolean(props.typingThreadIds?.has(item.id))}
          sending={Boolean(props.sendingIds?.has(item.id))}
          marginTop={threadMarginTop}
          nowMs={nowMs}
          width={width}
          onOpenItem={props.onOpenItem}
        />,
      );
      return;
    }

    // request row
    body.push(
      <TeamPageRowView
        key={item.id}
        item={item}
        index={idx}
        selected={idx === selectedIndex}
        typing={false}
        sending={Boolean(props.sendingIds?.has(item.id))}
        nowMs={nowMs}
        width={width}
        onOpenItem={props.onOpenItem}
      />,
    );
  });

  if (requestCount > 0 && firstNonRequestIdx === -1) {
    body.push(
      <box key="h-threads-empty" height={1} paddingLeft={2} marginTop={1}>
        <text fg={T.muted} wrapMode="none">
          THREADS
        </text>
      </box>,
      <box key="h-empty" height={1} paddingLeft={3} marginTop={1}>
        <text fg={T.muted} wrapMode="none">
          No threads yet. Type below to start one.
        </text>
      </box>,
    );
  }

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.paper}>
      <box
        height={1}
        flexShrink={0}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
        backgroundColor={T.paper}
      >
        <box flexDirection="row" flexShrink={0} onMouseDown={narrowMode ? props.onOpenMenu : undefined}>
          {narrowMode ? (
            <>
              <text fg={T.dim} wrapMode="none">
                ☰{" "}
              </text>
              <Hq2CompactBadge ground={T.paper} />
              <text fg={T.muted} wrapMode="none">
                {" · "}
              </text>
              {awaitingTotal > 0 ? (
                <text fg={T.warn} wrapMode="none">
                  {awaitingTotal} {awaitingTotal === 1 ? "needs" : "need"} you ·{" "}
                </text>
              ) : null}
            </>
          ) : null}
          <text wrapMode="none">
            <span fg={T.ink}>
              <b>{truncateToWidth(title, titleW)}</b>
            </span>
            {props.previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
          </text>
        </box>
        <text wrapMode="none" fg={T.muted}>
          {truncateToWidth(subtitle, Math.max(8, innerW - titleW - (narrowMode ? 28 : 4)))}
        </text>
      </box>
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {props.boardDisconnected ? (
        <box height={1} flexShrink={0} width={width} paddingLeft={2} backgroundColor={T.elevated}>
          <text fg={T.warn} wrapMode="none">
            Board disconnected. Sent messages and drafts are kept. Retrying…
          </text>
        </box>
      ) : null}

      {showPinnedThreadsHeader ? (
        <box
          height={1}
          flexShrink={0}
          width={width}
          paddingLeft={2}
          paddingRight={2}
          flexDirection="row"
          justifyContent="space-between"
          backgroundColor={T.paper}
        >
          <text fg={T.muted} wrapMode="none">
            THREADS
          </text>
          {unreadHint ? (
            <text fg={T.focus} wrapMode="none">
              {unreadHint}
            </text>
          ) : null}
        </box>
      ) : null}

      {/* Focused in reading mode, like the conversation and thread bodies: the renderer then also routes a wheel
          step here when its hit test finds nothing under the pointer. Keys are handled by the workspace first. */}
      <scrollbox
        ref={setRef}
        focused={props.listFocused}
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        width={width}
        backgroundColor={T.paper}
        viewportCulling={true}
        verticalScrollbarOptions={nativeScrollbarOptions(T.paper)}
        contentOptions={items.length > 0 ? BOTTOM_ANCHOR_CONTENT_OPTIONS : TOP_ALIGN_CONTENT_OPTIONS}
        paddingTop={showPinnedThreadsHeader ? 0 : 1}
      >
        <box flexDirection="column" paddingBottom={0}>
          {items.length === 0 ? (
            <box height={1} paddingLeft={3} marginTop={1}>
              <text fg={T.muted} wrapMode="none">
                No threads yet. Type below to start one.
              </text>
            </box>
          ) : (
            body
          )}
        </box>
      </scrollbox>

      {props.typingNames && props.typingNames.length > 0 ? (
        <TypingIndicatorBar
          names={props.typingNames}
          width={width}
          ground={T.paper}
          reducedMotion={props.reducedMotion}
        />
      ) : null}

      <PromptBox
        width={width}
        draftKey={props.draftKey}
        draftsRef={props.draftsRef}
        focused={props.boxFocused}
        resolveAudience={props.resolveAudience}
        computeCompletions={props.computeCompletions}
        onSubmit={props.onSubmitDraft}
        onUserDraftEdit={props.onUserDraftEdit}
        mentionHint={props.mentionHint}
        onMentionHintVisibilityChange={props.onMentionHintVisibilityChange}
        sending={props.sending}
        textareaRef={props.textareaRef}
        controlRef={props.promptControlRef}
        onFocusClick={props.onFocusComposer}
      />
    </box>
  );
});
