import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import type { MutableRefObject } from "react";
import type {
  AgentSession,
  BoardMessage,
  DaemonSnapshot,
  PendingInteraction,
} from "../../shared/protocol.js";
import {
  deriveArtifactCardActions,
  type ArtifactCardAction,
  type ArtifactSummary,
} from "../../shared/artifacts.js";
import { renderMarkdownLines } from "../markdown.js";
import { T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import { Hq2CompactBadge, Hq2Wordmark } from "../wordmark.js";
import {
  findArtifactForMessage,
  formatSpecTimestamp,
  resolveDisplayAuthorName,
  type ComposerAudiencePreview,
  type WorkspaceNavTarget,
} from "./model.js";
import { PromptBox, type PromptCompletionItem } from "./PromptBox.js";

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
  draft: string;
  audience: ComposerAudiencePreview;
  completions?: readonly PromptCompletionItem[];
  completionIndex?: number;
  sending?: boolean;
  standalonePendingStatus?: string | null;
  emptyWorkspace?: boolean;
  boardDisconnected?: boolean;
  searchQuery?: string;
  scrollboxRef?: MutableRefObject<ScrollBoxRenderable | null>;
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

/**
 * Main Tier 1 Conversation screen (spec §§3.1, 5):
 * - 1-line header with clear doors (Agents (n) · Panes · Artifacts (n), or Open session · Artifacts).
 * - Surfaces-not-boxes chronological stream (consecutive posts by one author within 2 min share a
 *   header; requests & artifacts always repeat author/time so incoming items stand on their own).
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

      {/* Main chronological stream */}
      <scrollbox
        ref={(el: ScrollBoxRenderable | null) => {
          if (props.scrollboxRef) props.scrollboxRef.current = el;
        }}
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        width={width}
        backgroundColor={T.paper}
        paddingTop={1}
        stickyScroll={unreadBelowCount === 0}
        stickyStart="bottom"
      >
        {emptyWorkspace ? (
          <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} gap={1}>
            {height >= 18 && width >= 44 ? (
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
                const active =
                  focusedRegion === "main" && (props.welcomeActionIndex ?? 0) === idx;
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
              {focusedRegion === "main"
                ? "←/→ choose  ↵ open  Tab message box"
                : "Shift+Tab or ↑ setup actions  ·  /team  /agent  /board  ·  Ctrl+K commands"}
            </text>
          </box>
        ) : posts.length === 0 ? (
          <box paddingLeft={2} paddingTop={1}>
            <text fg={T.muted}>
              No messages yet. Type below to start the conversation.
            </text>
          </box>
        ) : (
          <box flexDirection="column" paddingBottom={1}>
            {posts.map((post, idx) => {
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

              const isSelected = streamFocused && idx === selectedPostIndex;
              const rowBg = isSelected ? T.selection : T.paper;
              const timeStr = formatSpecTimestamp(post.message.createdAt);
              // Suppress redundant auto-generated "Published A17@2 — Title" boilerplate prose above an Artifact card (review 469 #4)
              const suppressProse =
                Boolean(artifact) &&
                /^\s*(?:\*\*)?(?:Published|Revised|Updated)\s+A\d+(?:@\d+)?\b/i.test(
                  post.message.text,
                );
              const mdLines = suppressProse
                ? []
                : renderMarkdownLines(post.message.text, Math.max(20, innerW - 2), {
                    keyPrefix: post.id,
                    baseFg: T.dim,
                  });
              const artifactAuthor = artifact
                ? resolveDisplayAuthorName(artifact.author, sessions ?? [])
                : "";

              return (
                <box
                  key={post.id}
                  flexDirection="column"
                  width={width}
                  marginTop={groupedWithPrev ? 0 : idx === 0 ? 0 : 1}
                  paddingLeft={2}
                  paddingRight={2}
                  backgroundColor={rowBg}
                  onMouseDown={() => props.onSelectPost?.(idx)}
                >
                  {/* Author header (omitted when grouped within 2 minutes; always shown for requests/artifacts) */}
                  {!groupedWithPrev ? (
                    <box height={1} flexDirection="row" justifyContent="space-between">
                      <text
                        onMouseDown={() => {
                          if (post.authorSession) {
                            props.onOpenSession?.(post.authorSession.id);
                          }
                        }}
                      >
                        {isSelected ? <span fg={T.focus}>▎</span> : null}
                        <span fg={post.authorSession ? T.ink : T.ink}>
                          <b>{post.authorName}</b>
                        </span>
                        {post.authorRole ? <span fg={T.muted}>  {post.authorRole}</span> : null}
                        <span fg={T.muted}>  {timeStr}</span>
                        {post.pending ? <span fg={T.muted}>  sending…</span> : null}
                      </text>
                    </box>
                  ) : null}

                  {/* Message prose (rich Markdown) */}
                  {mdLines.map((line) => (
                    <text key={line.key} bg={line.bg ?? rowBg}>
                      {line.spans.map((sp, sIdx) => (
                        <span key={sIdx} fg={sp.fg ?? T.dim} bg={sp.bg}>
                          {sp.bold ? <b>{sp.text}</b> : sp.text}
                        </span>
                      ))}
                    </text>
                  ))}

                  {/* Artifact Card (raised T.elevated surface, direct independent actions per Design §3 & §8) */}
                  {artifact ? (() => {
                    const cardActions = deriveArtifactCardActions(artifact);
                    const totalActions = cardActions.length + (post.replyCount > 0 ? 1 : 0);
                    const activeActionIdx = isSelected && totalActions > 0
                      ? Math.max(0, Math.min(props.selectedCardActionIndex ?? 0, totalActions - 1))
                      : -1;
                    const compactActions = innerW < 92;
                    const selectedAction =
                      activeActionIdx >= 0 && activeActionIdx < cardActions.length
                        ? cardActions[activeActionIdx]
                        : undefined;
                    return (
                    <box
                      flexDirection="column"
                      width={Math.max(20, innerW - 2)}
                      marginTop={1}
                      paddingLeft={1}
                      paddingRight={1}
                      backgroundColor={T.elevated}
                    >
                      <box height={1} flexDirection="row" justifyContent="space-between">
                        <text>
                          <span fg={T.focus}>▎ </span>
                          <span fg={T.focus}>
                            <b>{artifact.latestRevisionRef}</b>
                          </span>
                          <span fg={T.ink}>
                            <b>  {truncateToWidth(artifact.title, Math.max(12, innerW - 30))}</b>
                          </span>
                        </text>
                        <text fg={T.muted}>
                          {artifactAuthor} · {formatSpecTimestamp(artifact.updatedAt)}
                        </text>
                      </box>
                      <box paddingLeft={2}>
                        <text fg={T.dim}>{truncateToWidth(artifact.summary, Math.max(16, innerW - 6))}</text>
                      </box>
                      <box height={1} paddingLeft={2} flexDirection="row" justifyContent="space-between">
                        <text fg={T.muted}>
                          {truncateToWidth(
                            artifact.parts.map((p) => p.name).join(" · "),
                            Math.max(12, innerW - 24),
                          )}
                        </text>
                        <text fg={T.muted}>
                          {artifact.annotationCount}{" "}
                          {artifact.annotationCount === 1 ? "annotation" : "annotations"}
                        </text>
                      </box>
                      <box height={1} paddingLeft={2} flexDirection="row" gap={compactActions ? 1 : 2}>
                        {cardActions.map((act, aIdx) => {
                          const focused = activeActionIdx === aIdx;
                          const labelText =
                            !compactActions && act.detail
                              ? `${act.label} · ${act.detail}`
                              : act.label;
                          return (
                            <text
                              key={act.id}
                              fg={focused ? T.paper : T.focus}
                              bg={focused ? T.focus : T.elevated}
                              onMouseDown={() =>
                                props.onOpenArtifactBrowser(
                                  artifact.ref,
                                  artifact.latestRevisionNumber,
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
                        {post.replyCount > 0 ? (
                          <text
                            fg={activeActionIdx === cardActions.length ? T.paper : T.dim}
                            bg={activeActionIdx === cardActions.length ? T.focus : T.elevated}
                            onMouseDown={() => props.onOpenThread(post.id)}
                          >
                            <b>
                              {activeActionIdx === cardActions.length
                                ? ` Thread (${post.replyCount}) `
                                : `Thread (${post.replyCount})`}
                            </b>
                          </text>
                        ) : null}
                      </box>
                      {isSelected && totalActions > 0 ? (
                        <box height={1} paddingLeft={2}>
                          <text fg={T.muted}>
                            {truncateToWidth(
                              `${compactActions && selectedAction?.detail ? `${selectedAction.label}: ${selectedAction.detail}  ` : ""}${totalActions > 1 ? "←/→ choose  ↵ open" : "↵ open"}`,
                              Math.max(16, innerW - 6),
                            )}
                          </text>
                        </box>
                      ) : null}
                    </box>
                    );
                  })() : post.message.labels?.artifact ? (
                    <box
                      height={1}
                      width={Math.max(20, innerW - 2)}
                      marginTop={1}
                      paddingLeft={1}
                      backgroundColor={T.elevated}
                    >
                      <text fg={T.muted}>
                        ▎ Artifact {post.message.labels.artifact} unavailable (publishing host offline or removed)
                      </text>
                    </box>
                  ) : null}

                  {/* Request block (raised surface + gold marker; Review or Answer only — never inline Approve!) */}
                  {post.pendingInteraction && post.sessionId ? (
                    <box
                      flexDirection="column"
                      width={Math.max(20, innerW - 2)}
                      marginTop={1}
                      paddingLeft={1}
                      paddingRight={1}
                      backgroundColor={T.elevated}
                      onMouseDown={() =>
                        props.onReviewPermission(post.sessionId!, post.pendingInteraction!)
                      }
                    >
                      <text>
                        <span fg={T.warn}>
                          {post.pendingInteraction.kind === "question"
                            ? `▎ ▲ awaiting your answer · ${formatSpecTimestamp(post.pendingInteraction.requestedAt)}`
                            : `▎ ▲ awaiting your permission · ${formatSpecTimestamp(post.pendingInteraction.requestedAt)}`}
                        </span>
                        <span fg={isSelected ? T.focus : T.dim}>
                          <b>
                            {post.pendingInteraction.kind === "question"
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
                  ) : post.isOpenRequest ? (
                    <box
                      height={1}
                      marginTop={1}
                      flexDirection="row"
                      justifyContent="space-between"
                    >
                      <text onMouseDown={() => props.onAnswerRequest(post)}>
                        <span fg={T.warn}>▲ awaiting your answer · {timeStr}</span>
                        <span fg={isSelected ? T.focus : T.dim}>
                          <b>{isSelected ? "    ↵ Answer" : "    Shift+Tab → ↵ Answer"}</b>
                        </span>
                      </text>
                    </box>
                  ) : null}

                  {/* Thread link */}
                  {post.replyCount > 0 ? (
                    <box height={1} marginTop={artifact || isRequest ? 0 : 0}>
                      <text fg={isSelected ? T.focus : T.dim} onMouseDown={() => props.onOpenThread(post.id)}>
                        {isSelected ? "↵ " : ""}
                        {post.replyCount} {post.replyCount === 1 ? "reply" : "replies"} ▸
                      </text>
                    </box>
                  ) : null}
                </box>
              );
            })}
          </box>
        )}
      </scrollbox>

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
            <span fg={T.ink}>End</span> ↓ {unreadBelowCount} new
          </text>
        </box>
      ) : null}

      {/* Persistent destination-labeled composer */}
      <PromptBox
        width={width}
        value={draft}
        onChange={props.onDraftChange}
        focused={focusedRegion === "composer"}
        audience={audience}
        completions={completions}
        completionIndex={completionIndex}
        onPickCompletion={props.onPickCompletion}
        sending={sending}
        extraTopBar={
          standalonePendingStatus && props.target.kind === "standalone"
            ? {
                label: standalonePendingStatus,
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
