import type { TextareaRenderable } from "@opentui/core";
import { memo, useMemo, type MutableRefObject } from "react";
import type {
  AgentSession,
  BoardMessage,
  PendingInteraction,
} from "../../shared/protocol.js";
import {
  deriveArtifactCardActions,
  type ArtifactCardAction,
  type ArtifactSummary,
} from "../../shared/artifacts.js";
import { renderMarkdownLines, type ConversationRenderLine } from "../markdown.js";
import { T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import { Scrollbar } from "../ui/index.js";
import { Hq2CompactBadge, Hq2Wordmark } from "../wordmark.js";
import {
  findArtifactForMessage,
  formatSpecTimestamp,
  resolveDisplayAuthorName,
  type ComposerAudiencePreview,
  type WorkspaceNavTarget,
} from "./model.js";
import { computePromptBoxHeight, PromptBox, type PromptCompletionItem } from "./PromptBox.js";

export interface StreamPostRowRange {
  postIdx: number;
  startRow: number;
  endRow: number;
}

export interface ConversationScrollMetrics {
  totalRows: number;
  viewportRows: number;
  postRowRanges: readonly StreamPostRowRange[];
}

export interface StreamPostItem {
  id: string;
  message: BoardMessage;
  authorName: string;
  authorRole?: string;
  authorSession?: AgentSession;
  replyCount: number;
  artifact?: ArtifactSummary;
  isOpenRequest?: boolean;
  requestKind?: "permission" | "decision" | "question";
  pendingInteraction?: PendingInteraction;
  sessionId?: string;
  pending?: boolean;
}

export interface ConversationPaneProps {
  width: number;
  height: number;
  target: WorkspaceNavTarget;
  title: string;
  subtitle?: string;
  localBadge?: boolean;
  previewBadge?: boolean;
  headerDoors: {
    agentsCount?: number;
    participantsCount?: number;
    showPanes?: boolean;
    showOpenSession?: boolean;
    artifactsCount: number;
    showRemoveGroup?: boolean;
  };
  narrowMode: boolean;
  awaitingTotal: number;
  posts: readonly StreamPostItem[];
  artifacts: readonly ArtifactSummary[];
  sessions?: readonly AgentSession[];
  focusedRegion: "main" | "composer" | "other";
  selectedPostIndex: number;
  selectedCardActionIndex?: number;
  welcomeActionIndex?: number;
  unreadBelowCount: number;
  scrollOffset: number;
  followMode: boolean;
  scrollMetricsRef?: MutableRefObject<ConversationScrollMetrics>;
  onScrollDelta?: (delta: number) => void;
  draft: string;
  draftSyncKey?: string;
  audience: ComposerAudiencePreview;
  completions?: readonly PromptCompletionItem[];
  completionIndex?: number;
  sending?: boolean;
  standalonePendingStatus?: string | null;
  emptyWorkspace?: boolean;
  boardDisconnected?: boolean;
  searchQuery?: string;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  onJumpBottom?: () => void;
  onDraftChange: (next: string) => void;
  onPickCompletion?: (item: PromptCompletionItem) => void;
  onFocusComposer: () => void;
  onOpenMenu?: () => void;
  onOpenAgents?: () => void;
  onOpenPanes?: () => void;
  onOpenArtifacts?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenThread: (threadId: string) => void;
  onOpenArtifactBrowser: (
    ref: string,
    revision?: number,
    opts?: { view?: ArtifactCardAction["kind"]; target?: string },
  ) => void;
  onReviewPermission: (sessionId: string, interaction: PendingInteraction) => void;
  onAnswerRequest: (post: StreamPostItem) => void;
  onRemoveGroup?: () => void;
  onCreateTeam?: () => void;
  onCreateAgent?: () => void;
  onConnectBoard?: () => void;
  onSelectPost?: (index: number) => void;
}

interface PreparedPost {
  post: StreamPostItem;
  postIdx: number;
  groupedWithPrev: boolean;
  timeStr: string;
  mdLines: readonly ConversationRenderLine[];
  artifact?: ArtifactSummary;
  artifactAuthor: string;
  cardActions: readonly ArtifactCardAction[];
  isRequest: boolean;
}

type StreamVirtualRow =
  | { kind: "spacer"; key: string; postIdx?: number }
  | { kind: "author"; key: string; postIdx: number; post: StreamPostItem; timeStr: string }
  | { kind: "md"; key: string; postIdx: number; line: ConversationRenderLine }
  | {
      kind: "artifact-head";
      key: string;
      postIdx: number;
      artifact: ArtifactSummary;
      artifactAuthor: string;
    }
  | { kind: "artifact-summary"; key: string; postIdx: number; artifact: ArtifactSummary }
  | { kind: "artifact-parts"; key: string; postIdx: number; artifact: ArtifactSummary }
  | {
      kind: "artifact-actions";
      key: string;
      postIdx: number;
      post: StreamPostItem;
      artifact: ArtifactSummary;
      cardActions: readonly ArtifactCardAction[];
    }
  | {
      kind: "artifact-hint";
      key: string;
      postIdx: number;
      post: StreamPostItem;
      cardActions: readonly ArtifactCardAction[];
    }
  | { kind: "artifact-unavailable"; key: string; postIdx: number; refLabel: string }
  | {
      kind: "pending-interaction";
      key: string;
      postIdx: number;
      sessionId: string;
      interaction: PendingInteraction;
    }
  | { kind: "open-request"; key: string; postIdx: number; post: StreamPostItem; timeStr: string }
  | { kind: "thread-link"; key: string; postIdx: number; post: StreamPostItem };

const ConversationStreamBody = memo(function ConversationStreamBody(props: {
  width: number;
  viewportRows: number;
  totalHeight: number;
  posts: readonly StreamPostItem[];
  artifacts: readonly ArtifactSummary[];
  sessions?: readonly AgentSession[];
  streamFocused: boolean;
  selectedPostIndex: number;
  selectedCardActionIndex: number;
  welcomeActionIndex: number;
  emptyWorkspace?: boolean;
  scrollOffset: number;
  followMode: boolean;
  scrollMetricsRef?: MutableRefObject<ConversationScrollMetrics>;
  onScrollDelta?: (delta: number) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenThread: (threadId: string) => void;
  onOpenArtifactBrowser: (
    ref: string,
    revision?: number,
    opts?: { view?: ArtifactCardAction["kind"]; target?: string },
  ) => void;
  onReviewPermission: (sessionId: string, interaction: PendingInteraction) => void;
  onAnswerRequest: (post: StreamPostItem) => void;
  onCreateTeam?: () => void;
  onCreateAgent?: () => void;
  onConnectBoard?: () => void;
  onSelectPost?: (index: number) => void;
}) {
  const {
    width,
    viewportRows,
    totalHeight,
    posts,
    artifacts,
    sessions,
    streamFocused,
    selectedPostIndex,
    selectedCardActionIndex,
    welcomeActionIndex,
    emptyWorkspace,
    scrollOffset,
    followMode,
    scrollMetricsRef,
    onScrollDelta,
  } = props;

  const innerW = Math.max(24, width - 5);
  const compactActions = innerW < 92;

  // Expensive Markdown parsing is memoized strictly on data + width (never on typing or selection!)
  const preparedPosts = useMemo<PreparedPost[]>(() => {
    const mdWidth = Math.max(20, innerW - 2);
    return posts.map((post, idx) => {
      const prev = idx > 0 ? posts[idx - 1] : undefined;
      const artifact = post.artifact ?? findArtifactForMessage(post.message, artifacts);
      const isRequest = Boolean(post.isOpenRequest || post.pendingInteraction);
      const prevMs = prev ? Date.parse(prev.message.createdAt) : 0;
      const curMs = Date.parse(post.message.createdAt);
      const groupedWithPrev =
        !isRequest &&
        !artifact &&
        prev !== undefined &&
        prev.authorName === post.authorName &&
        !prev.isOpenRequest &&
        !prev.pendingInteraction &&
        Number.isFinite(prevMs) &&
        Number.isFinite(curMs) &&
        curMs - prevMs >= 0 &&
        curMs - prevMs <= 2 * 60_000;
      const timeStr = formatSpecTimestamp(post.message.createdAt);
      const suppressProse =
        Boolean(artifact) &&
        /^\s*(?:\*\*)?(?:Published|Revised|Updated)\s+A\d+(?:@\d+)?\b/i.test(
          post.message.text,
        );
      const mdLines = suppressProse
        ? []
        : renderMarkdownLines(post.message.text, mdWidth, {
            keyPrefix: post.id,
            baseFg: T.dim,
          });
      const artifactAuthor = artifact
        ? resolveDisplayAuthorName(artifact.author, sessions ?? [])
        : "";
      const cardActions = artifact ? deriveArtifactCardActions(artifact) : [];
      return {
        post,
        postIdx: idx,
        groupedWithPrev,
        timeStr,
        mdLines,
        artifact,
        artifactAuthor,
        cardActions,
        isRequest,
      };
    });
  }, [posts, artifacts, sessions, innerW]);

  // Flat 1-row virtual list + exact per-post row ranges (cheap O(posts), zero Markdown work)
  const { rows, postRowRanges } = useMemo(() => {
    const out: StreamVirtualRow[] = [];
    const ranges: StreamPostRowRange[] = [];

    for (const item of preparedPosts) {
      const { post, postIdx, groupedWithPrev, timeStr, mdLines, artifact, artifactAuthor, cardActions } = item;
      if (!groupedWithPrev && postIdx > 0) {
        out.push({ kind: "spacer", key: `sp:pre:${post.id}` });
      }
      const startRow = out.length;

      if (!groupedWithPrev) {
        out.push({ kind: "author", key: `au:${post.id}`, postIdx, post, timeStr });
      }

      for (const line of mdLines) {
        out.push({ kind: "md", key: line.key, postIdx, line });
      }

      if (artifact) {
        out.push({ kind: "spacer", key: `sp:art:${post.id}`, postIdx });
        out.push({
          kind: "artifact-head",
          key: `art-h:${post.id}`,
          postIdx,
          artifact,
          artifactAuthor,
        });
        out.push({ kind: "artifact-summary", key: `art-s:${post.id}`, postIdx, artifact });
        out.push({ kind: "artifact-parts", key: `art-p:${post.id}`, postIdx, artifact });
        out.push({
          kind: "artifact-actions",
          key: `art-a:${post.id}`,
          postIdx,
          post,
          artifact,
          cardActions,
        });
        const totalActions = cardActions.length + (post.replyCount > 0 ? 1 : 0);
        if (streamFocused && postIdx === selectedPostIndex && totalActions > 0) {
          out.push({
            kind: "artifact-hint",
            key: `art-hint:${post.id}`,
            postIdx,
            post,
            cardActions,
          });
        }
      } else if (post.message.labels?.artifact) {
        out.push({ kind: "spacer", key: `sp:artu:${post.id}`, postIdx });
        out.push({
          kind: "artifact-unavailable",
          key: `art-u:${post.id}`,
          postIdx,
          refLabel: post.message.labels.artifact,
        });
      }

      if (post.pendingInteraction && post.sessionId) {
        out.push({ kind: "spacer", key: `sp:pi:${post.id}`, postIdx });
        out.push({
          kind: "pending-interaction",
          key: `pi:${post.id}`,
          postIdx,
          sessionId: post.sessionId,
          interaction: post.pendingInteraction,
        });
      } else if (post.isOpenRequest) {
        out.push({ kind: "spacer", key: `sp:req:${post.id}`, postIdx });
        out.push({
          kind: "open-request",
          key: `req:${post.id}`,
          postIdx,
          post,
          timeStr,
        });
      }

      if (post.replyCount > 0) {
        out.push({ kind: "thread-link", key: `th:${post.id}`, postIdx, post });
      }

      ranges.push({ postIdx, startRow, endRow: Math.max(startRow + 1, out.length) });
    }

    if (out.length > 0) {
      out.push({ kind: "spacer", key: "sp:tail" });
    }
    return { rows: out, postRowRanges: ranges };
  }, [preparedPosts, streamFocused, selectedPostIndex]);

  if (scrollMetricsRef) {
    scrollMetricsRef.current = {
      totalRows: rows.length,
      viewportRows,
      postRowRanges,
    };
  }

  if (emptyWorkspace) {
    return (
      <box flexDirection="column" height={viewportRows} width={width} backgroundColor={T.paper} paddingLeft={2} paddingRight={2} paddingTop={1} gap={1}>
        {totalHeight >= 18 && width >= 44 ? (
          <Hq2Wordmark ground={T.paper} />
        ) : (
          <Hq2CompactBadge ground={T.paper} />
        )}
        <text fg={T.ink}>
          <b>Welcome to hq2.</b>
        </text>
        <text fg={T.dim}>
          Start a team or standalone agent, or connect Vercel Board for shared team conversations.
        </text>
        <box flexDirection="row" gap={2} marginTop={1}>
          {[
            { label: "New team", onRun: props.onCreateTeam },
            { label: "New agent", onRun: props.onCreateAgent },
            { label: "Connect Board", onRun: props.onConnectBoard },
          ].map((act, idx) => {
            const active = streamFocused && welcomeActionIndex === idx;
            return (
              <text
                key={act.label}
                fg={T.ink}
                bg={active ? T.selection : T.elevated}
                onMouseDown={act.onRun}
              >
                {active ? <span fg={T.focus}>▸ </span> : "  "}
                <b>{act.label}</b>
                {"  "}
              </text>
            );
          })}
        </box>
        <text fg={T.muted}>
          {streamFocused
            ? "←/→ choose  ↵ open  Tab message box"
            : "Shift+Tab or ↑ setup actions  ·  /team  /agent  /board  ·  Ctrl+K commands"}
        </text>
      </box>
    );
  }

  if (posts.length === 0) {
    return (
      <box flexDirection="column" height={viewportRows} width={width} backgroundColor={T.paper} paddingLeft={2} paddingTop={1}>
        <text fg={T.muted}>
          No messages yet. Type below to start the conversation.
        </text>
      </box>
    );
  }

  const maxScroll = Math.max(0, rows.length - viewportRows);
  const clamped = followMode ? maxScroll : Math.max(0, Math.min(scrollOffset, maxScroll));
  const visible = rows.slice(clamped, clamped + viewportRows);
  const hasScrollbar = rows.length > viewportRows && viewportRows > 0;
  const rowWidth = Math.max(20, width - (hasScrollbar ? 1 : 0));
  const cardWidth = Math.max(20, rowWidth - 4);

  return (
    <box
      flexDirection="row"
      height={viewportRows}
      width={width}
      backgroundColor={T.paper}
      onMouseScroll={(e) => {
        if (!e.scroll) return;
        const dir = e.scroll.direction === "up" ? -3 : e.scroll.direction === "down" ? 3 : 0;
        if (dir !== 0) onScrollDelta?.(dir);
      }}
    >
      <box flexDirection="column" width={rowWidth} height={viewportRows} backgroundColor={T.paper}>
        {visible.map((row) => {
          const isSelected =
            row.postIdx !== undefined && streamFocused && row.postIdx === selectedPostIndex;
          const rowBg = isSelected ? T.selection : T.paper;

          if (row.kind === "spacer") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                backgroundColor={row.postIdx !== undefined ? rowBg : T.paper}
                onMouseDown={row.postIdx !== undefined ? () => props.onSelectPost?.(row.postIdx!) : undefined}
              />
            );
          }

          if (row.kind === "author") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                flexDirection="row"
                justifyContent="space-between"
                backgroundColor={rowBg}
                onMouseDown={() => props.onSelectPost?.(row.postIdx)}
              >
                <text
                  wrapMode="none"
                  height={1}
                  onMouseDown={() => {
                    if (row.post.authorSession) {
                      props.onOpenSession?.(row.post.authorSession.id);
                    } else {
                      props.onSelectPost?.(row.postIdx);
                    }
                  }}
                >
                  {isSelected ? <span fg={T.focus}>▎</span> : null}
                  <span fg={T.ink}>
                    <b>{row.post.authorName}</b>
                  </span>
                  {row.post.authorRole ? <span fg={T.muted}>  {row.post.authorRole}</span> : null}
                  <span fg={T.muted}>  {row.timeStr}</span>
                  {row.post.pending ? <span fg={T.muted}>  sending…</span> : null}
                </text>
              </box>
            );
          }

          if (row.kind === "md") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={row.line.bg ?? rowBg}
                onMouseDown={() => props.onSelectPost?.(row.postIdx)}
              >
                <text wrapMode="none" height={1} bg={row.line.bg ?? rowBg}>
                  {row.line.spans.map((sp, sIdx) => (
                    <span key={sIdx} fg={sp.fg ?? T.dim} bg={sp.bg}>
                      {sp.bold ? <b>{sp.text}</b> : sp.text}
                    </span>
                  ))}
                </text>
              </box>
            );
          }

          if (row.kind === "artifact-head") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={rowBg}
                onMouseDown={() => props.onSelectPost?.(row.postIdx)}
              >
                <box
                  height={1}
                  width={cardWidth}
                  paddingLeft={1}
                  paddingRight={1}
                  flexDirection="row"
                  justifyContent="space-between"
                  backgroundColor={T.elevated}
                >
                  <text wrapMode="none" height={1}>
                    <span fg={T.focus}>▎ </span>
                    <span fg={T.focus}>
                      <b>{row.artifact.latestRevisionRef}</b>
                    </span>
                    <span fg={T.ink}>
                      <b>  {truncateToWidth(row.artifact.title, Math.max(12, cardWidth - 30))}</b>
                    </span>
                  </text>
                  <text fg={T.muted} wrapMode="none" height={1}>
                    {row.artifactAuthor} · {formatSpecTimestamp(row.artifact.updatedAt)}
                  </text>
                </box>
              </box>
            );
          }

          if (row.kind === "artifact-summary") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={rowBg}
                onMouseDown={() => props.onSelectPost?.(row.postIdx)}
              >
                <box height={1} width={cardWidth} paddingLeft={3} paddingRight={1} backgroundColor={T.elevated}>
                  <text fg={T.dim} wrapMode="none" height={1}>
                    {truncateToWidth(row.artifact.summary, Math.max(16, cardWidth - 4))}
                  </text>
                </box>
              </box>
            );
          }

          if (row.kind === "artifact-parts") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={rowBg}
                onMouseDown={() => props.onSelectPost?.(row.postIdx)}
              >
                <box
                  height={1}
                  width={cardWidth}
                  paddingLeft={3}
                  paddingRight={1}
                  flexDirection="row"
                  justifyContent="space-between"
                  backgroundColor={T.elevated}
                >
                  <text fg={T.muted} wrapMode="none" height={1}>
                    {truncateToWidth(
                      row.artifact.parts.map((p) => p.name).join(" · "),
                      Math.max(12, cardWidth - 22),
                    )}
                  </text>
                  <text fg={T.muted} wrapMode="none" height={1}>
                    {row.artifact.annotationCount}{" "}
                    {row.artifact.annotationCount === 1 ? "annotation" : "annotations"}
                  </text>
                </box>
              </box>
            );
          }

          if (row.kind === "artifact-actions") {
            const totalActions = row.cardActions.length + (row.post.replyCount > 0 ? 1 : 0);
            const activeActionIdx =
              isSelected && totalActions > 0
                ? Math.max(0, Math.min(selectedCardActionIndex, totalActions - 1))
                : -1;
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={rowBg}
                onMouseDown={() => props.onSelectPost?.(row.postIdx)}
              >
                <box
                  height={1}
                  width={cardWidth}
                  paddingLeft={3}
                  paddingRight={1}
                  flexDirection="row"
                  gap={compactActions ? 1 : 2}
                  backgroundColor={T.elevated}
                >
                  {row.cardActions.map((act, aIdx) => {
                    const focused = activeActionIdx === aIdx;
                    const labelText =
                      !compactActions && act.detail ? `${act.label} · ${act.detail}` : act.label;
                    return (
                      <text
                        key={act.id}
                        wrapMode="none"
                        height={1}
                        fg={focused ? T.paper : T.focus}
                        bg={focused ? T.focus : T.elevated}
                        onMouseDown={() =>
                          props.onOpenArtifactBrowser(
                            row.artifact.ref,
                            row.artifact.latestRevisionNumber,
                            {
                              view: act.kind,
                              target: act.partName ?? act.url,
                            },
                          )
                        }
                      >
                        <b>{focused ? ` ${labelText} ` : labelText}</b>
                      </text>
                    );
                  })}
                  {row.post.replyCount > 0 ? (
                    <text
                      wrapMode="none"
                      height={1}
                      fg={activeActionIdx === row.cardActions.length ? T.paper : T.dim}
                      bg={activeActionIdx === row.cardActions.length ? T.focus : T.elevated}
                      onMouseDown={() => props.onOpenThread(row.post.id)}
                    >
                      <b>
                        {activeActionIdx === row.cardActions.length
                          ? ` Thread (${row.post.replyCount}) `
                          : `Thread (${row.post.replyCount})`}
                      </b>
                    </text>
                  ) : null}
                </box>
              </box>
            );
          }

          if (row.kind === "artifact-hint") {
            const totalActions = row.cardActions.length + (row.post.replyCount > 0 ? 1 : 0);
            const activeActionIdx = Math.max(0, Math.min(selectedCardActionIndex, totalActions - 1));
            const selectedAction =
              activeActionIdx < row.cardActions.length ? row.cardActions[activeActionIdx] : undefined;
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={rowBg}
              >
                <box height={1} width={cardWidth} paddingLeft={3} paddingRight={1} backgroundColor={T.elevated}>
                  <text fg={T.muted} wrapMode="none" height={1}>
                    {truncateToWidth(
                      `${compactActions && selectedAction?.detail ? `${selectedAction.label}: ${selectedAction.detail}  ` : ""}${totalActions > 1 ? "←/→ choose  ↵ open" : "↵ open"}`,
                      Math.max(16, cardWidth - 4),
                    )}
                  </text>
                </box>
              </box>
            );
          }

          if (row.kind === "artifact-unavailable") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={rowBg}
                onMouseDown={() => props.onSelectPost?.(row.postIdx)}
              >
                <box height={1} width={cardWidth} paddingLeft={1} backgroundColor={T.elevated}>
                  <text fg={T.muted} wrapMode="none" height={1}>
                    ▎ Artifact {row.refLabel} unavailable (publishing host offline or removed)
                  </text>
                </box>
              </box>
            );
          }

          if (row.kind === "pending-interaction") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={rowBg}
                onMouseDown={() => props.onReviewPermission(row.sessionId, row.interaction)}
              >
                <box height={1} width={cardWidth} paddingLeft={1} paddingRight={1} backgroundColor={T.elevated}>
                  <text wrapMode="none" height={1}>
                    <span fg={T.warn}>
                      {row.interaction.kind === "question"
                        ? `▎ ▲ awaiting your answer · ${formatSpecTimestamp(row.interaction.requestedAt)}`
                        : `▎ ▲ awaiting your permission · ${formatSpecTimestamp(row.interaction.requestedAt)}`}
                    </span>
                    <span fg={isSelected ? T.focus : T.dim}>
                      <b>
                        {row.interaction.kind === "question"
                          ? isSelected
                            ? "    ↵ Answer"
                            : "    /review · Answer"
                          : isSelected
                            ? "    ↵ Review"
                            : "    /review · Review"}
                      </b>
                    </span>
                  </text>
                </box>
              </box>
            );
          }

          if (row.kind === "open-request") {
            return (
              <box
                key={row.key}
                height={1}
                width={rowWidth}
                paddingLeft={2}
                paddingRight={1}
                backgroundColor={rowBg}
                onMouseDown={() => props.onAnswerRequest(row.post)}
              >
                <text wrapMode="none" height={1}>
                  <span fg={T.warn}>▲ awaiting your answer · {row.timeStr}</span>
                  <span fg={isSelected ? T.focus : T.dim}>
                    <b>{isSelected ? "    ↵ Answer" : "    Esc → ↵ Answer"}</b>
                  </span>
                </text>
              </box>
            );
          }

          // thread-link
          return (
            <box
              key={row.key}
              height={1}
              width={rowWidth}
              paddingLeft={2}
              paddingRight={1}
              backgroundColor={rowBg}
              onMouseDown={() => props.onOpenThread(row.post.id)}
            >
              <text fg={isSelected ? T.focus : T.dim} wrapMode="none" height={1}>
                {isSelected ? "↵ " : ""}
                {row.post.replyCount} {row.post.replyCount === 1 ? "reply" : "replies"} ▸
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

/**
 * Main Tier 1 Conversation screen (spec §§3.1, 5):
 * - 1-line header with clear doors (Agents (n) · Panes · Artifacts (n), or Open session · Artifacts).
 * - Virtualized, memoized stream body decoupled from composer draft (zero keystroke lag!).
 * - Always-visible destination-labeled PromptBox at the bottom.
 */
export function ConversationPane(props: ConversationPaneProps) {
  const {
    width,
    height,
    title,
    localBadge,
    previewBadge,
    headerDoors,
    narrowMode,
    awaitingTotal,
    posts,
    artifacts,
    sessions,
    focusedRegion,
    selectedPostIndex,
    unreadBelowCount,
    draft,
    audience,
    completions,
    completionIndex,
    sending,
    standalonePendingStatus,
    emptyWorkspace,
    boardDisconnected,
    textareaRef,
  } = props;

  const innerW = Math.max(24, width - 4);
  const streamFocused = focusedRegion === "main";
  const hasExtraTopBar = Boolean(standalonePendingStatus && props.target.kind === "standalone");
  const promptRows = computePromptBoxHeight({
    value: draft,
    focused: focusedRegion === "composer",
    completionsCount: completions?.length ?? 0,
    hasExtraTopBar,
  });
  const fixedRows =
    2 + // header + hairline
    (boardDisconnected ? 1 : 0) +
    (props.searchQuery !== undefined ? 1 : 0) +
    (unreadBelowCount > 0 ? 1 : 0);
  const viewportRows = Math.max(3, height - fixedRows - promptRows);

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.paper}>
      {/* 1-line header */}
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
        <box flexDirection="row" onMouseDown={narrowMode ? props.onOpenMenu : undefined}>
          {narrowMode ? (
            <>
              <text fg={T.dim}>☰ </text>
              <Hq2CompactBadge ground={T.paper} />
              {title !== "hq2" ? <text fg={T.muted}> · </text> : null}
              {awaitingTotal > 0 ? <text fg={T.warn}> ▲{awaitingTotal} </text> : null}
            </>
          ) : null}
          <text>
            {!(narrowMode && title === "hq2") ? (
              <span fg={T.ink}>
                <b>
                  {truncateToWidth(
                    title,
                    Math.max(10, Math.floor(innerW * (narrowMode ? 0.3 : 0.45))),
                  )}
                </b>
              </span>
            ) : null}
            {previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
            {localBadge ? <span fg={T.muted}>  local</span> : null}
          </text>
        </box>
        <box flexDirection="row" gap={2}>
          {headerDoors.agentsCount !== undefined ? (
            <text fg={T.dim} onMouseDown={props.onOpenAgents}>
              <span fg={T.muted}>/agents</span> ({headerDoors.agentsCount})
            </text>
          ) : null}
          {headerDoors.participantsCount !== undefined ? (
            <text fg={T.dim} onMouseDown={props.onOpenAgents}>
              <span fg={T.muted}>/agents</span> Participants ({headerDoors.participantsCount})
            </text>
          ) : null}
          {headerDoors.showPanes ? (
            <text fg={T.dim} onMouseDown={props.onOpenPanes}>
              <span fg={T.muted}>/panes</span>
              {width >= 100 ? " side by side" : ""}
            </text>
          ) : null}
          {headerDoors.showOpenSession ? (
            <text
              fg={T.dim}
              onMouseDown={() => {
                if (props.target.kind === "standalone") {
                  props.onOpenSession?.(props.target.sessionId);
                }
              }}
            >
              <span fg={T.muted}>/watch</span> session
            </text>
          ) : null}
          <text fg={T.dim} onMouseDown={props.onOpenArtifacts}>
            <span fg={T.muted}>/artifacts</span> ({headerDoors.artifactsCount})
          </text>
          {headerDoors.showRemoveGroup ? (
            <text fg={T.muted} onMouseDown={props.onRemoveGroup}>
              ^K Remove
            </text>
          ) : null}
        </box>
      </box>

      {/* Hairline */}
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Optional Board disconnect banner (keeps drafts & confirmed content visible) */}
      {boardDisconnected ? (
        <box height={1} flexShrink={0} width={width} paddingLeft={2} backgroundColor={T.elevated}>
          <text fg={T.warn}>
            ▲ Board disconnected — confirmed messages and drafts are preserved. Retrying…
          </text>
        </box>
      ) : null}

      {/* Optional search filter indicator */}
      {props.searchQuery !== undefined ? (
        <box height={1} flexShrink={0} width={width} paddingLeft={2} backgroundColor={T.elevated}>
          <text fg={T.focus}>
            Search: <span fg={T.ink}>{props.searchQuery || "(type to filter, Esc to clear)"}</span>
          </text>
        </box>
      ) : null}

      {/* Virtualized, memoized chronological stream */}
      <ConversationStreamBody
        width={width}
        viewportRows={viewportRows}
        totalHeight={height}
        posts={posts}
        artifacts={artifacts}
        sessions={sessions}
        streamFocused={streamFocused}
        selectedPostIndex={selectedPostIndex}
        selectedCardActionIndex={props.selectedCardActionIndex ?? 0}
        welcomeActionIndex={props.welcomeActionIndex ?? 0}
        emptyWorkspace={emptyWorkspace}
        scrollOffset={props.scrollOffset}
        followMode={props.followMode}
        scrollMetricsRef={props.scrollMetricsRef}
        onScrollDelta={props.onScrollDelta}
        onOpenSession={props.onOpenSession}
        onOpenThread={props.onOpenThread}
        onOpenArtifactBrowser={props.onOpenArtifactBrowser}
        onReviewPermission={props.onReviewPermission}
        onAnswerRequest={props.onAnswerRequest}
        onCreateTeam={props.onCreateTeam}
        onCreateAgent={props.onCreateAgent}
        onConnectBoard={props.onConnectBoard}
        onSelectPost={props.onSelectPost}
      />

      {/* Unread-below indicator when scrolled up */}
      {unreadBelowCount > 0 ? (
        <box
          height={1}
          flexShrink={0}
          width={width}
          paddingLeft={2}
          backgroundColor={T.pane}
          onMouseDown={props.onJumpBottom}
        >
          <text fg={T.dim}>
            <span fg={T.ink}>G / End</span> ↓ {unreadBelowCount} new
          </text>
        </box>
      ) : null}

      {/* Persistent destination-labeled composer */}
      <PromptBox
        width={width}
        value={draft}
        syncKey={props.draftSyncKey}
        onChange={props.onDraftChange}
        focused={focusedRegion === "composer"}
        audience={audience}
        completions={completions}
        completionIndex={completionIndex}
        onPickCompletion={props.onPickCompletion}
        sending={sending}
        extraTopBar={
          hasExtraTopBar
            ? {
                label: standalonePendingStatus!,
                actionLabel: "/watch · Open session",
                onAction: () => {
                  if (props.target.kind === "standalone") {
                    props.onOpenSession?.(props.target.sessionId);
                  }
                },
              }
            : null
        }
        textareaRef={textareaRef}
        onFocusClick={props.onFocusComposer}
      />
    </box>
  );
}
