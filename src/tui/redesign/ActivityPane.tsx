import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, type MutableRefObject, type ReactNode } from "react";
import { T } from "../tokens.js";
import { displayWidth, truncateToWidth, wrapTextLines } from "../text-wrap.js";
import { Hq2CompactBadge } from "../wordmark.js";
import type { ActivityItem } from "./model.js";
import { formatAgo } from "./nav-model.js";
import { nativeScrollbarOptions } from "./native-list.js";

export interface ActivityPaneProps {
  width: number;
  height: number;
  focused: boolean;
  awaiting: readonly ActivityItem[];
  forYou: readonly ActivityItem[];
  selectedIndex: number;
  narrowMode: boolean;
  previewBadge?: boolean;
  scrollboxRef?: MutableRefObject<ScrollBoxRenderable | null>;
  onOpenMenu?: () => void;
  onSelect: (item: ActivityItem, index: number) => void;
}

/** The kind of request, in words, shown on the right of a "needs you" row. */
export function requestKindWord(kind: ActivityItem["kind"]): string {
  switch (kind) {
    case "native_prompt":
      return "terminal prompt";
    case "permission":
    case "notify_auth":
      return "permission";
    case "question":
      return "question";
    case "decision":
      return "decision";
    case "assistant_request":
      return "request";
    case "work_cleanup":
      return "cleanup";
    case "session_error":
      return "error";
    case "interrupted_turn":
      return "interrupted";
    case "undelivered_message":
      return "undelivered";
    case "pending_upgrade":
      return "upgrade";
    case "chatter_hold":
      return "chatter limit";
    case "review":
      return "review asked";
    case "slack_assignment":
      return "slack private";
    default:
      return "";
  }
}

/** The right-hand words of a "new for you" row: "3 for you", "review asked". */
export function newForYouWord(item: ActivityItem): string {
  if (item.kind === "slack_assignment") return "open in Slack ↗";
  if (item.kind === "review") return "review asked";
  if (item.kind === "mention") return "mentions you";
  if (item.forMeCount !== undefined) return `${item.forMeCount} for you`;
  if (item.newExact === false) return "new replies";
  return `${item.newCount ?? 1} new`;
}

/** The muted words after it: all the unread replies of that thread, "of 12 new" ("" when not counted exactly). */
export function newForYouOf(item: ActivityItem): string {
  if (item.kind !== "new_replies" || item.forMeCount === undefined) return "";
  if (item.newExact === false || item.newCount === undefined) return "";
  return `of ${item.newCount} new`;
}

/** Text over at most `maxLines` lines of `width` columns; the last line ends in "…" when there is more. */
function wrapUpTo(text: string, width: number, maxLines: number): string[] {
  const flat = text.replace(/\s+/g, " ").trim();
  const lines = wrapTextLines(flat, width);
  if (lines.length <= maxLines) return lines;
  const head = lines.slice(0, maxLines - 1);
  const rest = lines.slice(maxLines - 1).join(" ");
  return [...head, truncateToWidth(rest, width)];
}

const LIT_HELP = "Enter opens the request. Opening it does not answer it.";

/**
 * Activity: two lists that say only what is true.
 * - NEEDS YOU: an agent waiting for permission or an answer, an open decision, an assistant request. A row stays
 *   until it is answered; opening it does not answer it.
 * - NEW FOR YOU: threads with unread replies that are for the human (by the one rule, `repliesForMe`: naming
 *   them, answering a message of theirs, or right after one), and review requests. A row leaves once it has been
 *   read.
 */
export const ActivityPane = memo(function ActivityPane({
  width,
  height,
  focused,
  awaiting,
  forYou,
  selectedIndex,
  narrowMode,
  previewBadge,
  scrollboxRef,
  onOpenMenu,
  onSelect,
}: ActivityPaneProps) {
  const allItems = [...awaiting, ...forYou];
  // Row box: width - 2 with a margin of 1 and padding of 1 on each side; then the marker (2) and room for the
  // scrollbar.
  const lineW = Math.max(20, width - 9);
  const nowMs = Date.now();

  const rowFrame = (item: ActivityItem, flatIndex: number, lines: number, body: ReactNode) => {
    const isSel = flatIndex === selectedIndex;
    return (
      <box
        key={item.id}
        id={`act-${item.id}`}
        height={lines}
        width={width - 2}
        marginLeft={1}
        marginBottom={1}
        backgroundColor={isSel ? T.selection : T.paper}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
        onMouseDown={() => onSelect(item, flatIndex)}
      >
        {body}
      </box>
    );
  };

  const marker = (flatIndex: number) => {
    const isSel = flatIndex === selectedIndex;
    return <span fg={isSel ? T.focus : T.faint}>{isSel ? (focused ? "▸ " : "▎ ") : "  "}</span>;
  };

  const renderNeedsYou = (item: ActivityItem, flatIndex: number) => {
    const isSel = flatIndex === selectedIndex;
    const ago = formatAgo(item.createdAt, nowMs);
    const where = item.placeLabel && item.placeLabel !== item.authorLabel ? item.placeLabel : "";
    const head = [item.authorLabel, where, ago].filter(Boolean).join(" · ");
    const kindWord = requestKindWord(item.kind);
    const headW = Math.max(8, lineW - displayWidth(kindWord) - 2);
    const text = wrapUpTo(item.requestText || item.detail || item.title, lineW, 2);
    const lines = 1 + text.length + (isSel ? 1 : 0);
    return rowFrame(
      item,
      flatIndex,
      lines,
      <>
        <box height={1} flexDirection="row" justifyContent="space-between">
          <text wrapMode="none">
            {marker(flatIndex)}
            <span fg={T.ink}>
              <b>{truncateToWidth(head, headW)}</b>
            </span>
          </text>
          <text fg={T.warn}>{kindWord}</text>
        </box>
        {text.map((line, i) => (
          <box key={i} height={1} paddingLeft={2}>
            <text fg={T.dim} wrapMode="none">
              {line}
            </text>
          </box>
        ))}
        {isSel ? (
          <box height={1} paddingLeft={2}>
            <text fg={T.muted} wrapMode="none">
              {truncateToWidth(
                item.kind === "native_prompt"
                  ? "Enter opens the agent's terminal to answer."
                  : item.kind === "session_error"
                    ? item.title.includes("crashed")
                      ? "Enter opens the agent; run `hq2 start <name>` or press r to resume."
                      : "Enter opens the agent; install the CLI and hq2 will detect it."
                    : item.kind === "interrupted_turn"
                      ? item.threadId
                        ? "Enter opens the thread; resume an agent to inspect work and continue."
                        : "Enter opens the agent; inspect its work — hq2 did not re-run the prompt."
                      : item.kind === "undelivered_message"
                      ? "No agent received this message; restart or add an agent."
                      : item.kind === "pending_upgrade"
                        ? item.detail || "Run hq2 restart when agents are idle (or install.sh --force-restart)."
                        : item.kind === "chatter_hold"
                          ? "Held wakes deliver once the chatter window clears, or post in the channel to flush now."
                          : LIT_HELP,
                lineW,
              )}
            </text>
          </box>
        ) : null}
      </>,
    );
  };

  const renderNewForYou = (item: ActivityItem, flatIndex: number) => {
    const word = newForYouWord(item);
    const of = newForYouOf(item);
    const right = of ? `${word} ${of}` : word;
    const headW = Math.max(8, lineW - displayWidth(right) - 2);
    const head = `${item.placeLabel} / ${item.title}`;
    const ago = formatAgo(item.createdAt, nowMs);
    const suffix = ago ? ` · newest ${ago}` : "";
    const latest = (item.detail || item.title).replace(/\s+/g, " ").trim();
    const latestW = Math.max(8, lineW - displayWidth(suffix));
    return rowFrame(
      item,
      flatIndex,
      2,
      <>
        <box height={1} flexDirection="row" justifyContent="space-between">
          <text wrapMode="none">
            {marker(flatIndex)}
            <span fg={T.ink}>
              <b>{truncateToWidth(head, headW)}</b>
            </span>
          </text>
          <text wrapMode="none">
            <span fg={T.ink}>{word}</span>
            {of ? <span fg={T.muted}>{` ${of}`}</span> : null}
          </text>
        </box>
        <box height={1} paddingLeft={2}>
          <text wrapMode="none">
            <span fg={T.dim}>{truncateToWidth(latest, latestW)}</span>
            <span fg={T.muted}>{suffix}</span>
          </text>
        </box>
      </>,
    );
  };

  const heading = (label: string, count: number, remark: string, color: string, top: boolean) => {
    const title = `${label} (${count})`;
    const room = Math.max(0, width - 4 - displayWidth(title) - 2);
    return (
      <box height={1} paddingLeft={2} marginTop={top ? 0 : 1} marginBottom={1}>
        <text wrapMode="none">
          <span fg={color}>
            <b>{title}</b>
          </span>
          {room >= 8 ? <span fg={T.muted}>{`  ${truncateToWidth(remark, room)}`}</span> : null}
        </text>
      </box>
    );
  };

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.paper}>
      {/* 1-line header */}
      <box
        height={1}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
      >
        <box flexDirection="row" onMouseDown={narrowMode ? onOpenMenu : undefined}>
          {narrowMode ? (
            <>
              <text fg={T.dim}>☰ </text>
              <Hq2CompactBadge ground={T.paper} />
              <text fg={T.muted}> · </text>
            </>
          ) : null}
          <text>
            <span fg={T.ink}>
              <b>Activity</b>
            </span>
            {previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
          </text>
        </box>
        <text fg={T.muted}>
          {narrowMode ? "newest first" : "newest first · Enter opens"}
        </text>
      </box>
      <box height={1} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      <scrollbox
        ref={(el: ScrollBoxRenderable | null) => {
          if (scrollboxRef) scrollboxRef.current = el;
        }}
        focused={focused}
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        width={width}
        backgroundColor={T.paper}
        viewportCulling={true}
        verticalScrollbarOptions={nativeScrollbarOptions(T.paper)}
        paddingTop={1}
      >
        {allItems.length === 0 ? (
          <box paddingLeft={2} paddingTop={1}>
            <text fg={T.muted}>Nothing needs you. Nothing new for you.</text>
          </box>
        ) : (
          <box flexDirection="column">
            {heading("NEEDS YOU", awaiting.length, "stays here until it is answered", awaiting.length > 0 ? T.warn : T.dim, true)}
            {awaiting.length > 0 ? (
              awaiting.map((item, i) => renderNeedsYou(item, i))
            ) : (
              <box height={1} paddingLeft={4}>
                <text fg={T.muted}>Nothing needs you.</text>
              </box>
            )}
            {heading("NEW FOR YOU", forYou.length, "leaves when you have read it", T.ink, false)}
            {forYou.length > 0 ? (
              forYou.map((item, i) => renderNewForYou(item, awaiting.length + i))
            ) : (
              <box height={1} paddingLeft={4}>
                <text fg={T.muted}>Nothing new for you.</text>
              </box>
            )}
          </box>
        )}
      </scrollbox>
    </box>
  );
});
