import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, type MutableRefObject } from "react";
import { T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import { Hq2CompactBadge } from "../wordmark.js";
import { formatSpecTimestamp, type ActivityItem } from "./model.js";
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

function kindLabel(kind: ActivityItem["kind"]): string {
  switch (kind) {
    case "permission":
      return "Permission";
    case "question":
      return "Question";
    case "decision":
      return "Decision";
    case "assistant_request":
      return "Request";
    case "notify_auth":
      return "Notify";
    case "review":
      return "Review";
    case "mention":
      return "Mention";
  }
}

/**
 * Slack-style Activity / Notifications panel (spec §3.6):
 * - Group 1: AWAITING YOUR RESPONSE (no dismiss; leaves only when answered/allowed/denied/withdrawn).
 * - Group 2: FOR YOU (mentions & review invitations; opening marks read).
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
  const innerW = Math.max(24, width - 4);

  const renderRow = (item: ActivityItem, flatIndex: number) => {
    const isSel = flatIndex === selectedIndex;
    const bg = isSel ? T.selection : item.group === "awaiting" ? T.elevated : T.paper;
    const marker = isSel && focused ? "▎" : " ";
    const markerColor = isSel && focused ? T.focus : T.faint;
    const timeStr = formatSpecTimestamp(item.createdAt);
    const stateTag =
      item.group === "awaiting"
        ? "▲ awaiting"
        : item.unread
          ? "● unread"
          : "  read";
    const stateColor =
      item.group === "awaiting" ? T.warn : item.unread ? T.focus : T.muted;

    const headLeft = `${kindLabel(item.kind)}  ${item.authorLabel} · ${item.placeLabel}`;
    const rightMeta = `${timeStr}  ${stateTag}`;
    const leftBudget = Math.max(12, innerW - rightMeta.length - 4);

    return (
      <box
        key={item.id}
        id={`act-${item.id}`}
        height={2}
        width={width - 2}
        marginLeft={1}
        marginBottom={item.group === "awaiting" ? 1 : 0}
        backgroundColor={bg}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
        onMouseDown={() => onSelect(item, flatIndex)}
      >
        <box height={1} flexDirection="row" justifyContent="space-between">
          <text>
            <span fg={markerColor}>{marker} </span>
            <span fg={item.group === "awaiting" ? T.warn : T.ink}>
              <b>{truncateToWidth(headLeft, leftBudget)}</b>
            </span>
          </text>
          <text>
            <span fg={T.muted}>{timeStr}  </span>
            <span fg={stateColor}>{stateTag}</span>
          </text>
        </box>
        <box height={1} paddingLeft={2}>
          <text fg={item.unread || item.group === "awaiting" ? T.dim : T.muted}>
            {truncateToWidth(item.detail || item.title, Math.max(16, innerW - 3))}
          </text>
        </box>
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
          {narrowMode ? "select to jump" : "newest first · select to jump to the message"}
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
            <text fg={T.muted}>All clear. Nothing is waiting for you.</text>
          </box>
        ) : (
          <box flexDirection="column">
            {awaiting.length > 0 ? (
              <>
                <box height={1} paddingLeft={2} marginBottom={1}>
                  <text>
                    <span fg={T.warn}>
                      <b>AWAITING YOUR RESPONSE</b>
                    </span>
                    <span fg={T.muted}> ({awaiting.length})</span>
                  </text>
                </box>
                {awaiting.map((item, i) => renderRow(item, i))}
              </>
            ) : (
              <box height={1} paddingLeft={2} marginBottom={1}>
                <text fg={T.muted}>All clear. Nothing is waiting for you.</text>
              </box>
            )}

            {forYou.length > 0 ? (
              <>
                <box height={1} paddingLeft={2} marginTop={1} marginBottom={1}>
                  <text>
                    <span fg={T.muted}>
                      <b>FOR YOU</b>
                    </span>
                    <span fg={T.faint}> ({forYou.length})</span>
                  </text>
                </box>
                {forYou.map((item, i) => renderRow(item, awaiting.length + i))}
              </>
            ) : null}
          </box>
        )}
      </scrollbox>
    </box>
  );
});
