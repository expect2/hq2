import { MouseButton, type MouseEvent, type ScrollBoxRenderable, type TextareaRenderable } from "@opentui/core";
import { memo, useEffect, useRef, type MutableRefObject, type ReactNode } from "react";
import { T } from "../tokens.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { Hq2CompactBadge } from "../wordmark.js";
import type { ComposerAudiencePreview } from "./model.js";
import { foldLabel, formatAgo, type TeamPageItem } from "./nav-model.js";
import { nativeScrollbarOptions } from "./native-list.js";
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
  scrollboxRef?: MutableRefObject<ScrollBoxRenderable | null>;
  draftKey: string;
  draftsRef: MutableRefObject<Record<string, string>>;
  resolveAudience: (draftText: string) => ComposerAudiencePreview;
  computeCompletions?: (draftText: string) => PromptCompletionItem[];
  onSubmitDraft: (plainText: string) => void;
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
  width: number;
  onOpenItem: (index: number) => void;
}) {
  const { item, index, selected, typing, sending, width } = props;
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
    const head = `${item.agentName} ${what} · ${formatAgo(item.requestedAt)}`;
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
        marginTop={1}
        marginBottom={item.expanded ? 1 : 0}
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
    const head = `${who} · ${formatAgo(item.createdAt)}${tail}`;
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

  // A thread.
  const counts: string[] = [];
  if (item.replyCount > 0) counts.push(plural(item.replyCount, "reply", "replies"));
  else counts.push("no replies yet");
  const newText =
    item.newCount > 0 ? (item.newExact ? `${item.newCount} new` : "new replies") : "";
  const rightPlain = [
    item.asksYou ? "asks you" : "",
    counts.join(" · "),
    newText,
  ]
    .filter(Boolean)
    .join(" · ");
  const titleW = Math.max(12, innerW - displayWidth(rightPlain) - 3);
  const emphasised = item.newCount > 0 || item.asksYou;
  const second = [
    `started by ${item.startedBy}`,
    `newest ${formatAgo(item.updatedAt)}`,
    item.artifactRef ? `artifact ${item.artifactRef}` : "",
    sending ? "sending…" : "",
    typing ? "someone is typing…" : "",
  ]
    .filter(Boolean)
    .join(" · ");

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
      <box height={1} flexDirection="row" justifyContent="space-between">
        <text wrapMode="none">
          {marker}
          <span fg={emphasised || selected ? T.ink : T.dim}>
            {emphasised || selected ? (
              <b>{truncateToWidth(item.title, titleW)}</b>
            ) : (
              truncateToWidth(item.title, titleW)
            )}
          </span>
        </text>
        <text wrapMode="none">
          {item.asksYou ? <span fg={T.warn}>asks you · </span> : null}
          <span fg={T.muted}>{counts.join(" · ")}</span>
          {newText ? (
            <span fg={T.ink}>
              {" · "}
              <b>{newText}</b>
            </span>
          ) : null}
        </text>
      </box>
      <text wrapMode="none" fg={typing ? T.working : T.muted}>
        {"    "}
        {truncateToWidth(second, innerW - 2)}
      </text>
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
                return `${w.ownerName}'s helper "${w.title}" (${statusBits.join(" · ")})`;
              })
              .join(" · "),
            innerW - 2,
          )}
        </text>
      ) : null}
      {item.latestText ? (
        <text wrapMode="none" fg={T.dim}>
          {"    "}
          {truncateToWidth(item.latestText, innerW - 2)}
        </text>
      ) : null}
    </box>
  );
});

/**
 * A team's (or group's) page: its threads first, newest activity on top, each with its latest reply; agents waiting
 * for the human above them; messages agents sent each other folded into one line below. One message box at the
 * bottom starts a new thread. The lit row is always visible, so it is always clear what Enter will open.
 */
export const TeamPage = memo(function TeamPage(props: TeamPageProps) {
  const { width, height, title, subtitle, items, selectedIndex, narrowMode, awaitingTotal } = props;
  const localScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const setRef = (el: ScrollBoxRenderable | null) => {
    localScrollRef.current = el;
    if (props.scrollboxRef) props.scrollboxRef.current = el;
  };

  const selectedId = items[selectedIndex]?.id;
  useEffect(() => {
    const sb = localScrollRef.current;
    if (!sb || sb.isDestroyed || !selectedId) return;
    if (selectedIndex === 0) {
      sb.scrollTo(0);
      return;
    }
    sb.scrollChildIntoView(`tp-row-${selectedId}`, { align: "nearest", inset: 1 });
  }, [selectedId, selectedIndex]);

  const innerW = Math.max(24, width - 4);
  const threadCount = items.filter((i) => i.kind === "thread").length;
  const requestCount = items.filter((i) => i.kind === "request").length;
  const titleW = Math.max(10, Math.floor(innerW * 0.45));
  const firstThreadIdx = items.findIndex((i) => i.kind !== "request");

  const body: ReactNode[] = [];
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
    if (idx === firstThreadIdx) {
      body.push(
        <box key="h-threads" height={1} paddingLeft={3} marginBottom={1} marginTop={requestCount > 0 ? 1 : 0}>
          <text fg={T.muted} wrapMode="none">
            THREADS
          </text>
        </box>,
      );
      if (threadCount === 0) {
        body.push(
          <box key="h-empty" height={1} paddingLeft={3} marginBottom={1}>
            <text fg={T.muted} wrapMode="none">
              No threads yet. Type below to start one.
            </text>
          </box>,
        );
      }
    }
    body.push(
      <TeamPageRowView
        key={item.id}
        item={item}
        index={idx}
        selected={idx === selectedIndex}
        typing={item.kind === "thread" && Boolean(props.typingThreadIds?.has(item.id))}
        sending={Boolean(props.sendingIds?.has(item.id))}
        width={width}
        onOpenItem={props.onOpenItem}
      />,
    );
  });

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
        paddingTop={1}
      >
        <box flexDirection="column" paddingBottom={1}>
          {items.length === 0 ? (
            <>
              <box height={1} paddingLeft={3} marginBottom={1}>
                <text fg={T.muted} wrapMode="none">
                  THREADS
                </text>
              </box>
              <box height={1} paddingLeft={3}>
                <text fg={T.muted} wrapMode="none">
                  No threads yet. Type below to start one.
                </text>
              </box>
            </>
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
        sending={props.sending}
        textareaRef={props.textareaRef}
        controlRef={props.promptControlRef}
        onFocusClick={props.onFocusComposer}
      />
    </box>
  );
});
