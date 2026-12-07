import type { TextareaRenderable } from "@opentui/core";
import { memo, useMemo, type MutableRefObject } from "react";
import type { AgentSession, BoardMessage, BoardThread } from "../../shared/protocol.js";
import type { ArtifactSummary } from "../../shared/artifacts.js";
import { renderMarkdownLines, type ConversationRenderLine } from "../markdown.js";
import { statusGlyph, T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import { Scrollbar } from "../ui/index.js";
import {
  formatHumanStatus,
  formatSpecTimestamp,
  resolveDisplayAuthorName,
  type ComposerAudiencePreview,
} from "./model.js";
import { computePromptBoxHeight, PromptBox, type PromptCompletionItem } from "./PromptBox.js";

export interface ThreadScrollMetrics {
  totalRows: number;
  viewportRows: number;
}

// =========================================================================
// 1. Thread Drawer (spec §§3.2, 3.3)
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
export function extractArtifactPassageRef(msg: BoardMessage): ArtifactPassageLink | null {
  const labels = msg.labels;
  if (labels?.artifact) {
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
  narrowMode: boolean;
  focusedRegion: "panel" | "panel-composer" | "other";
  selectedPassageIndex?: number;
  scrollOffset: number;
  followMode: boolean;
  scrollMetricsRef?: MutableRefObject<ThreadScrollMetrics>;
  onScrollDelta?: (delta: number) => void;
  draft: string;
  draftSyncKey?: string;
  audience: ComposerAudiencePreview;
  alsoSendToChannel: boolean;
  completions?: readonly PromptCompletionItem[];
  completionIndex?: number;
  sending?: boolean;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  onDraftChange: (next: string) => void;
  onToggleAlsoSend: () => void;
  onPickCompletion?: (item: PromptCompletionItem) => void;
  onFocusComposer: () => void;
  onRemoveGuest: (profile: string) => void;
  onOpenArtifactPassage?: (passage: ArtifactPassageLink) => void;
  onClose: () => void;
}

type ThreadVirtualRow =
  | { kind: "spacer"; key: string }
  | { kind: "divider"; key: string; replyCount: number }
  | {
      kind: "header";
      key: string;
      msgId: string;
      author: string;
      time: string;
      passage: ArtifactPassageLink | null;
    }
  | { kind: "line"; key: string; line: ConversationRenderLine };

const ThreadStreamBody = memo(function ThreadStreamBody(props: {
  width: number;
  viewportRows: number;
  thread: BoardThread | null;
  loadingError?: string | null;
  sessions?: readonly AgentSession[];
  panelFocused: boolean;
  selectedPassageIndex: number;
  scrollOffset: number;
  followMode: boolean;
  scrollMetricsRef?: MutableRefObject<ThreadScrollMetrics>;
  onScrollDelta?: (delta: number) => void;
  onOpenArtifactPassage?: (passage: ArtifactPassageLink) => void;
}) {
  const {
    width,
    viewportRows,
    thread,
    loadingError,
    sessions,
    panelFocused,
    selectedPassageIndex,
    scrollOffset,
    followMode,
    scrollMetricsRef,
    onScrollDelta,
    onOpenArtifactPassage,
  } = props;

  // Reserve 1 column for right scrollbar + 2 left + 1 right padding
  const contentW = Math.max(16, width - 5);

  const { rows, passageMsgIds } = useMemo(() => {
    if (!thread) {
      return { rows: [] as ThreadVirtualRow[], passageMsgIds: [] as string[] };
    }
    const out: ThreadVirtualRow[] = [];
    const passages: string[] = [];

    const appendMsg = (msg: BoardMessage, isRoot: boolean) => {
      const rawAuthor = msg.by?.profile ?? msg.by?.handle ?? msg.by?.name ?? "you";
      const author = resolveDisplayAuthorName(rawAuthor, sessions ?? []);
      const time = formatSpecTimestamp(msg.createdAt);
      const passage = extractArtifactPassageRef(msg);
      if (passage) passages.push(msg.id);

      out.push({
        kind: "header",
        key: `th-h:${msg.id}`,
        msgId: msg.id,
        author,
        time,
        passage,
      });

      const lines = renderMarkdownLines(msg.text, contentW, {
        keyPrefix: msg.id,
        baseFg: isRoot ? T.ink : T.dim,
      });
      for (const l of lines) {
        out.push({ kind: "line", key: l.key, line: l });
      }
      out.push({ kind: "spacer", key: `th-sp:${msg.id}` });
    };

    appendMsg(thread.root, true);
    out.push({ kind: "divider", key: `th-div:${thread.root.id}`, replyCount: thread.replies.length });
    out.push({ kind: "spacer", key: `th-div-sp:${thread.root.id}` });
    for (const r of thread.replies) {
      appendMsg(r, false);
    }
    return { rows: out, passageMsgIds: passages };
  }, [thread, contentW, sessions]);

  if (scrollMetricsRef) {
    scrollMetricsRef.current = {
      totalRows: rows.length,
      viewportRows,
    };
  }

  if (loadingError) {
    return (
      <box flexDirection="column" height={viewportRows} width={width} backgroundColor={T.pane} paddingTop={1} paddingLeft={2} paddingRight={2}>
        <text fg={T.danger}>Failed to load thread: {loadingError}</text>
      </box>
    );
  }

  if (!thread) {
    return (
      <box flexDirection="column" height={viewportRows} width={width} backgroundColor={T.pane} paddingTop={1} paddingLeft={2}>
        <text fg={T.muted}>Loading thread…</text>
      </box>
    );
  }

  const activePassageMsgId =
    panelFocused && passageMsgIds.length > 0
      ? passageMsgIds[Math.max(0, Math.min(selectedPassageIndex, passageMsgIds.length - 1))]
      : undefined;

  const maxScroll = Math.max(0, rows.length - viewportRows);
  const clamped = followMode ? maxScroll : Math.max(0, Math.min(scrollOffset, maxScroll));
  const visible = rows.slice(clamped, clamped + viewportRows);
  const hasScrollbar = rows.length > viewportRows && viewportRows > 0;
  const rowWidth = Math.max(18, width - (hasScrollbar ? 1 : 0));

  return (
    <box
      flexDirection="row"
      height={viewportRows}
      width={width}
      backgroundColor={T.pane}
      onMouseScroll={(e) => {
        if (!e.scroll) return;
        const dir = e.scroll.direction === "up" ? -3 : e.scroll.direction === "down" ? 3 : 0;
        if (dir !== 0) onScrollDelta?.(dir);
      }}
    >
      <box flexDirection="column" width={rowWidth} height={viewportRows} backgroundColor={T.pane}>
        {visible.map((row) => {
          if (row.kind === "spacer") {
            return <box key={row.key} height={1} width={rowWidth} backgroundColor={T.pane} />;
          }
          if (row.kind === "divider") {
            const label = `${row.replyCount} ${row.replyCount === 1 ? "reply" : "replies"} `;
            const ruleLen = Math.max(4, contentW - label.length);
            return (
              <box key={row.key} height={1} width={rowWidth} paddingLeft={2} paddingRight={1} backgroundColor={T.pane}>
                <text fg={T.border} wrapMode="none" height={1}>
                  {label}
                  {"─".repeat(ruleLen)}
                </text>
              </box>
            );
          }
          if (row.kind === "header") {
            const isPassageSelected = Boolean(row.passage && row.msgId === activePassageMsgId);
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                flexDirection="row"
                justifyContent="space-between"
                backgroundColor={T.pane}
              >
                <text wrapMode="none" height={1}>
                  <span fg={T.ink}>
                    <b>{row.author}</b>
                  </span>
                  <span fg={T.muted}>  {row.time}</span>
                </text>
                {row.passage && onOpenArtifactPassage ? (
                  <text
                    wrapMode="none"
                    height={1}
                    fg={isPassageSelected ? T.paper : T.dim}
                    bg={isPassageSelected ? T.focus : undefined}
                    onMouseDown={() => onOpenArtifactPassage(row.passage!)}
                  >
                    {isPassageSelected ? " ↵ Open passage ↗ " : "Esc → ↵ passage"}
                  </text>
                ) : null}
              </box>
            );
          }
          return (
            <box
              key={row.key}
              height={1}
              width={rowWidth}
              paddingLeft={2}
              paddingRight={1}
              backgroundColor={row.line.bg ?? T.pane}
            >
              <text wrapMode="none" height={1} bg={row.line.bg ?? T.pane}>
                {row.line.spans.map((sp, i) => (
                  <span key={i} fg={sp.fg ?? T.dim} bg={sp.bg}>
                    {sp.bold ? <b>{sp.text}</b> : sp.text}
                  </span>
                ))}
              </text>
            </box>
          );
        })}
      </box>
      {hasScrollbar ? (
        <Scrollbar
          total={rows.length}
          visible={viewportRows}
          offset={clamped}
          height={viewportRows}
        />
      ) : null}
    </box>
  );
});

export function ThreadDrawer(props: ThreadDrawerProps) {
  const { width, height, channelTitle, thread, loadingError, sessions, guests, narrowMode, focusedRegion } = props;

  const composerFocused = focusedRegion === "panel-composer" && Boolean(thread);
  const promptRows = computePromptBoxHeight({
    value: props.draft,
    focused: composerFocused,
    completionsCount: thread ? props.completions?.length : 0,
    hasCheckboxLine: true,
  });
  const guestRows = guests.length > 0 ? guests.length + 1 : 0;
  const headerRows = 2 + guestRows;
  const viewportRows = Math.max(3, height - headerRows - promptRows);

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
            <b>Thread</b>
          </span>
          {!narrowMode ? <span fg={T.muted}>  ·  {channelTitle}</span> : null}
        </text>
        <text fg={T.muted} onMouseDown={props.onClose}>
          Esc {focusedRegion === "panel-composer" ? "scroll" : "close"}
        </text>
      </box>
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Active thread guests with one-click Remove (spec §3.3) */}
      {guests.length > 0 ? (
        <box
          flexDirection="column"
          flexShrink={0}
          paddingLeft={2}
          paddingRight={2}
          paddingTop={1}
          backgroundColor={T.elevated}
        >
          {guests.map((g) => (
            <box key={g.profile} height={1} flexDirection="row" justifyContent="space-between">
              <text>
                <span fg={T.ink}>{g.name}</span>
                <span fg={T.muted}> · guest ({g.homeLabel})</span>
              </text>
              <text fg={T.danger} onMouseDown={() => props.onRemoveGuest(g.profile)}>
                Remove
              </text>
            </box>
          ))}
        </box>
      ) : null}

      {/* Virtualized, memoized thread message body (decoupled from draft typing!) */}
      <ThreadStreamBody
        width={width}
        viewportRows={viewportRows}
        thread={thread}
        loadingError={loadingError}
        sessions={sessions}
        panelFocused={focusedRegion === "panel"}
        selectedPassageIndex={props.selectedPassageIndex ?? 0}
        scrollOffset={props.scrollOffset}
        followMode={props.followMode}
        scrollMetricsRef={props.scrollMetricsRef}
        onScrollDelta={props.onScrollDelta}
        onOpenArtifactPassage={props.onOpenArtifactPassage}
      />

      <PromptBox
        width={width}
        value={props.draft}
        syncKey={props.draftSyncKey}
        onChange={props.onDraftChange}
        focused={composerFocused}
        audience={
          loadingError
            ? {
                label: "Thread unavailable — close and retry",
                compactLabel: "Thread unavailable",
                guestInvites: [],
                tone: "warn",
              }
            : !thread
              ? {
                  label: "Loading thread…",
                  compactLabel: "Loading…",
                  guestInvites: [],
                  tone: "default",
                }
              : props.audience
        }
        completions={thread ? props.completions : []}
        completionIndex={props.completionIndex}
        onPickCompletion={props.onPickCompletion}
        sending={props.sending || !thread}
        checkboxLine={{
          label: `Also send to ${channelTitle}`,
          checked: props.alsoSendToChannel,
          onToggle: props.onToggleAlsoSend,
        }}
        textareaRef={props.textareaRef}
        onFocusClick={props.onFocusComposer}
      />
    </box>
  );
}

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

      <scrollbox flexGrow={1} flexShrink={1} flexBasis={0} width={width} backgroundColor={T.pane} paddingTop={1}>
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

      <scrollbox flexGrow={1} flexShrink={1} flexBasis={0} width={width} backgroundColor={T.pane} paddingTop={1}>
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
