import type { MarkdownOptions, ScrollBoxRenderable, SyntaxStyle, TextareaRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { memo, useMemo, useRef, type MutableRefObject, type ReactNode } from "react";
import type {
  AgentSession,
  AssistantStateSnapshot,
  BoardMessage,
  HarnessId,
  HarnessProbeResult,
  MentionSuggestionResult,
  PendingInteraction,
} from "../../shared/protocol.js";
import {
  deriveArtifactCardActions,
  type ArtifactCardAction,
  type ArtifactSummary,
} from "../../shared/artifacts.js";
import { getActiveThemeName, T } from "../tokens.js";
import { displayWidth, truncateToWidth, wrapTextLines } from "../text-wrap.js";
import { KeyHints } from "../ui/KeyHints.js";
import { Hq2CompactBadge, Hq2Wordmark } from "../wordmark.js";
import {
  findArtifactForMessage,
  formatSpecTimestamp,
  isAgentMessage,
  resolveDisplayAuthorName,
  type ComposerAudiencePreview,
  type WorkspaceNavTarget,
} from "./model.js";
import {
  calendarDayKey,
  canGroupSpeakerTurn,
  formatDayBreakLabel,
  formatMessageClockTime,
  isWrittenByMe,
  speakerTurnKey,
} from "./nav-model.js";
import {
  BOTTOM_ANCHOR_CONTENT_OPTIONS,
  DayBreakDivider,
  SELECTED_BAR_BORDER,
  TOP_ALIGN_CONTENT_OPTIONS,
  YOUR_BAND_BORDER,
} from "./ConversationParts.js";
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
import { ArtifactCard } from "./ArtifactCard.js";
import { PromptBox, type PromptBoxHandle, type PromptCompletionItem } from "./PromptBox.js";
import { TypingIndicatorBar } from "./TypingIndicatorBar.js";
import { requestAnnouncement, requestOpenHint } from "./request-wording.js";

export interface StreamPostItem {
  id: string;
  message: BoardMessage;
  authorName: string;
  authorRole?: string;
  authorSession?: AgentSession;
  /** True when written by the signed-in human (`You`). */
  isMe?: boolean;
  /** True when written by an agent (shows dim `agent` tag in header). */
  isAgent?: boolean;
  replyCount: number;
  artifact?: ArtifactSummary;
  isOpenRequest?: boolean;
  requestKind?: "permission" | "decision" | "question";
  pendingInteraction?: PendingInteraction;
  sessionId?: string;
  pending?: boolean;
  pendingAnswerText?: string;
  unsettledRetry?: boolean;
}

export interface ConversationPaneProps {
  width: number;
  height: number;
  target: WorkspaceNavTarget;
  conversationId: string;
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
  /** Signed-in human Board account ids for `isWrittenByMe` fallback. */
  myAccountIds?: readonly string[];
  /** Optional clock override for deterministic timestamp & day-break rendering in tests. */
  nowMs?: number;
  focusedRegion: "main" | "composer" | "other";
  selectedPostIndex: number;
  selectedCardActionIndex?: number;
  welcomeActionIndex?: number;
  unreadBelowCount: number;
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
  standalonePendingStatus?: string | null;
  typingNames?: readonly string[];
  typingThreadIds?: ReadonlySet<string>;
  reducedMotion?: boolean;
  emptyWorkspace?: boolean;
  harnesses?: readonly HarnessProbeResult[];
  assistant?: AssistantStateSnapshot;
  isAssistantTarget?: boolean;
  undeliveredNotice?: string;
  onOpenSettings?: () => void;
  onEnableAssistant?: (harness: HarnessId) => void;
  boardDisconnected?: boolean;
  searchQuery?: string;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  promptControlRef?: MutableRefObject<PromptBoxHandle | null>;
  onUserDraftEdit?: (draftKey: string, nextText: string) => void;
  mentionHint?: MentionSuggestionResult | null;
  onMentionHintVisibilityChange?: (visible: boolean, hint: MentionSuggestionResult | null) => void;
  onJumpBottom?: () => void;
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
  /** How many requests wait for the human in all (decides what Ctrl+] does, so the hint stays true). */
  waitingCount?: number;
  onAnswerRequest: (post: StreamPostItem) => void;
  onRemoveGroup?: () => void;
  onCreateTeam?: () => void;
  onCreateAgent?: () => void;
  onConnectBoard?: () => void;
  onSelectPost?: (index: number) => void;
}

const ConversationPostRow = memo(function ConversationPostRow(props: {
  post: StreamPostItem;
  postIdx: number;
  isMe: boolean;
  isAgent: boolean;
  groupedWithPrev: boolean;
  marginTop: number;
  nowMs?: number;
  artifact?: ArtifactSummary;
  artifactAuthor: string;
  isSelected: boolean;
  isThreadTyping?: boolean;
  selectedCardActionIndex: number;
  width: number;
  innerW: number;
  syntaxStyle: SyntaxStyle;
  renderBlock?: MarkdownOptions["renderBlock"];
  searchController?: NativeSearchController;
  onSelectPost?: (index: number) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenThread: (threadId: string) => void;
  onOpenArtifactBrowser: (
    ref: string,
    revision?: number,
    opts?: { view?: ArtifactCardAction["kind"]; target?: string },
  ) => void;
  onReviewPermission: (sessionId: string, interaction: PendingInteraction) => void;
  /** How many requests wait for the human in all (decides what Ctrl+] does, so the hint stays true). */
  waitingCount?: number;
  onAnswerRequest: (post: StreamPostItem) => void;
}) {
  const {
    post,
    postIdx,
    isMe,
    isAgent,
    groupedWithPrev,
    marginTop,
    nowMs,
    artifact,
    artifactAuthor,
    isSelected,
    isThreadTyping,
    selectedCardActionIndex,
    width,
    innerW,
    syntaxStyle,
    renderBlock,
    searchController,
  } = props;
  const inlineHook = useMemo(
    () => makeSearchInlineHook(searchController, post.id),
    [searchController, post.id],
  );

  // Selection draws `T.selection` + `▎` in `T.focus` over your band; otherwise your turns sit on neutral `T.pane` + `▌` in `T.borderStrong`.
  const rowBg = isSelected ? T.selection : isMe ? T.pane : T.paper;
  const hasLeftBar = isSelected || isMe;
  const leftBarChars = isSelected ? SELECTED_BAR_BORDER : YOUR_BAND_BORDER;
  const leftBarColor = isSelected ? T.focus : T.borderStrong;
  const displayName = isMe ? "You" : post.authorName;
  const timeStr = formatMessageClockTime(post.message.createdAt, nowMs);
  const isRequest = Boolean(post.isOpenRequest || post.pendingInteraction);
  const suppressProse =
    Boolean(artifact) &&
    /^\s*(?:\*\*)?(?:Published|Revised|Updated)\s+A\d+(?:@\d+)?\b/i.test(post.message.text);

  return (
    <box
      id={`post-${post.id}`}
      flexDirection="column"
      width={Math.max(20, width - 1)}
      marginTop={marginTop}
      border={hasLeftBar ? ["left"] : undefined}
      customBorderChars={hasLeftBar ? leftBarChars : undefined}
      borderColor={hasLeftBar ? leftBarColor : undefined}
      paddingLeft={hasLeftBar ? 1 : 2}
      paddingRight={2}
      backgroundColor={rowBg}
      onMouseDown={() => props.onSelectPost?.(postIdx)}
    >
      {/* Author header (omitted when grouped within 5 minutes on the same day; always shown for requests/artifacts) */}
      {!groupedWithPrev ? (
        <box height={1} flexDirection="row" justifyContent="space-between">
          <text
            wrapMode="none"
            onMouseDown={() => {
              if (post.authorSession) {
                props.onOpenSession?.(post.authorSession.id);
              } else {
                props.onSelectPost?.(postIdx);
              }
            }}
          >
            <span fg={T.ink}>
              <b>{displayName}</b>
            </span>
            {isAgent ? <span fg={T.muted}>{"  agent"}</span> : null}
            {timeStr ? <span fg={T.muted}>{`  ${timeStr}`}</span> : null}
            {post.pending ? <span fg={T.muted}>{"  sending…"}</span> : null}
          </text>
        </box>
      ) : null}

      {/* Native OpenTUI Markdown prose */}
      {!suppressProse ? (
        <markdown
          content={post.message.text}
          syntaxStyle={syntaxStyle}
          renderBlock={renderBlock}
          inlineHook={inlineHook}
          fg={T.dim}
          bg={rowBg}
          conceal={true}
        />
      ) : null}

      {/* Artifact Card (raised T.elevated surface, direct independent actions) */}
      {artifact ? (
        <ArtifactCard
          artifact={artifact}
          author={artifactAuthor}
          innerW={innerW}
          activeIndex={isSelected ? Math.max(0, selectedCardActionIndex) : -1}
          trailing={
            post.replyCount > 0
              ? { label: `Thread (${post.replyCount})`, onOpen: () => props.onOpenThread(post.id) }
              : null
          }
          chooseHint="←/→ choose  ↵ open"
          openHint="↵ open"
          onOpenAction={(act) =>
            props.onOpenArtifactBrowser(artifact.ref, artifact.latestRevisionNumber, {
              view: act.kind,
              target: act.partName ?? act.url,
            })
          }
        />
      ) : post.message.labels?.artifact ? (
        <box
          height={1}
          width={Math.max(20, innerW - 2)}
          marginTop={1}
          paddingLeft={1}
          backgroundColor={T.elevated}
        >
          <text fg={T.muted} wrapMode="none">
            ▎ Artifact {post.message.labels.artifact} unavailable (publishing host offline or removed)
          </text>
        </box>
      ) : null}

      {/* Request block (Review or Answer only — never inline Approve!) */}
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
          <text wrapMode="none">
            <span fg={T.warn}>
              {`▎ ${requestAnnouncement(post.authorName, post.pendingInteraction.kind)} · ${formatSpecTimestamp(post.pendingInteraction.requestedAt)}`}
            </span>
            <span fg={isSelected ? T.focus : T.muted}>
              {`    ${requestOpenHint({ enterOpens: isSelected, waitingCount: props.waitingCount })}`}
            </span>
          </text>
        </box>
      ) : post.isOpenRequest ? (
        <box flexDirection="column" marginTop={1}>
          <box height={1} flexDirection="row" justifyContent="space-between">
            <text wrapMode="none" onMouseDown={() => props.onAnswerRequest(post)}>
              <span fg={T.warn}>
                {post.unsettledRetry
                  ? `▲ your answer was posted but not recorded · ${timeStr}`
                  : `${post.authorName} asks you for a decision · ${timeStr}`}
              </span>
              <span fg={isSelected ? T.focus : T.muted}>
                {post.unsettledRetry
                  ? isSelected
                    ? "    Enter tries again"
                    : "    open it and press Enter to try again"
                  : `    ${requestOpenHint({ enterOpens: isSelected, waitingCount: props.waitingCount })}`}
              </span>
            </text>
          </box>
          {post.pendingAnswerText ? (
            <box height={1} paddingLeft={2}>
              <text wrapMode="none">
                <span fg={T.muted}>↳ you  sending…  </span>
                <span fg={T.dim}>
                  {truncateToWidth(post.pendingAnswerText.replace(/\s+/g, " ").trim(), Math.max(12, innerW - 20))}
                </span>
              </text>
            </box>
          ) : null}
        </box>
      ) : null}

      {/* Thread link + live thread typing indicator */}
      {post.replyCount > 0 || isThreadTyping ? (
        <box height={1} marginTop={artifact || isRequest ? 0 : 0}>
          <text
            wrapMode="none"
            fg={isSelected ? T.focus : T.dim}
            onMouseDown={() => props.onOpenThread(post.id)}
          >
            {post.replyCount > 0 ? (
              <>
                {isSelected ? "↵ " : ""}
                {post.replyCount} {post.replyCount === 1 ? "reply" : "replies"} ▸
              </>
            ) : null}
            {isThreadTyping ? (
              <span fg={T.working}>
                {post.replyCount > 0 ? "  ● typing…" : "● typing…"}
              </span>
            ) : null}
          </text>
        </box>
      ) : null}
    </box>
  );
});

const ConversationStreamBody = memo(function ConversationStreamBody(props: {
  width: number;
  totalHeight: number;
  conversationId: string;
  posts: readonly StreamPostItem[];
  artifacts: readonly ArtifactSummary[];
  sessions?: readonly AgentSession[];
  myAccountIds?: readonly string[];
  nowMs?: number;
  streamFocused: boolean;
  selectedPostIndex: number;
  selectedCardActionIndex: number;
  welcomeActionIndex: number;
  emptyWorkspace?: boolean;
  harnesses?: readonly HarnessProbeResult[];
  assistant?: AssistantStateSnapshot;
  isAssistantTarget?: boolean;
  onOpenSettings?: () => void;
  onEnableAssistant?: (harness: HarnessId) => void;
  scrollboxRef?: MutableRefObject<ScrollBoxRenderable | null>;
  expandHistoryRef?: MutableRefObject<((targetIndex: number) => void) | null>;
  historyBridgeRef?: MutableRefObject<WindowedHistoryBridge | null>;
  searchController?: NativeSearchController;
  filterView?: PaneFilterView | null;
  rebuildingFilterView?: PaneFilterView | null;
  typingThreadIds?: ReadonlySet<string>;
  onOpenSession?: (sessionId: string) => void;
  onOpenThread: (threadId: string) => void;
  onOpenArtifactBrowser: (
    ref: string,
    revision?: number,
    opts?: { view?: ArtifactCardAction["kind"]; target?: string },
  ) => void;
  onReviewPermission: (sessionId: string, interaction: PendingInteraction) => void;
  /** How many requests wait for the human in all (decides what Ctrl+] does, so the hint stays true). */
  waitingCount?: number;
  onAnswerRequest: (post: StreamPostItem) => void;
  onCreateTeam?: () => void;
  onCreateAgent?: () => void;
  onConnectBoard?: () => void;
  onSelectPost?: (index: number) => void;
}) {
  const {
    width,
    totalHeight,
    conversationId,
    posts,
    artifacts,
    sessions,
    myAccountIds,
    nowMs,
    streamFocused,
    selectedPostIndex,
    selectedCardActionIndex,
    welcomeActionIndex,
    emptyWorkspace,
    harnesses,
    assistant,
    isAssistantTarget,
    scrollboxRef,
    expandHistoryRef,
    historyBridgeRef,
    searchController,
    filterView,
    rebuildingFilterView,
    typingThreadIds,
  } = props;

  const renderer = useRenderer();
  const themeName = getActiveThemeName();
  const localScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const effectiveScrollRef = scrollboxRef ?? localScrollRef;
  const syntaxStyle = useHq2MarkdownStyle();
  const codeRenderer = useMemo(() => makeCodeSurfaceRenderer(renderer), [renderer, themeName]);
  const innerW = Math.max(24, width - 5);

  const history = useWindowedHistory({
    totalCount: posts.length,
    resetKey: conversationId,
    scrollRef: effectiveScrollRef,
    anchorNodeIdPrefix: "post-",
    getItemId: (idx) => posts[idx]?.id,
    onExpandRef: expandHistoryRef,
    historyBridgeRef,
  });

  const rowWidth = Math.max(20, width - 1);
  const visibleSlice = useMemo(() => {
    const effectiveSessions = sessions ?? [];
    const effectiveAccountIds = myAccountIds ?? [];
    const out: Array<{
      post: StreamPostItem;
      postIdx: number;
      isMe: boolean;
      isAgent: boolean;
      showDayBreak: boolean;
      dayLabel: string;
      groupedWithPrev: boolean;
      marginTop: number;
      artifact?: ArtifactSummary;
      artifactAuthor: string;
    }> = [];
    let prevDayKey: string | null =
      history.startIndex > 0 ? calendarDayKey(posts[history.startIndex - 1]?.message.createdAt) : null;
    let prevTurnMeta: {
      speakerKey: string | null;
      createdAt: string;
      pending: boolean;
      breaksAfter: boolean;
    } | null = null;

    for (let idx = history.startIndex; idx < posts.length; idx++) {
      const post = posts[idx]!;
      const artifact = post.artifact ?? findArtifactForMessage(post.message, artifacts);
      const isRequest = Boolean(post.isOpenRequest || post.pendingInteraction);
      const isMe =
        post.isMe !== undefined
          ? post.isMe
          : isWrittenByMe(post.message.by, effectiveAccountIds);
      const isAgent =
        post.isAgent !== undefined
          ? post.isAgent
          : isAgentMessage(post.message.by, effectiveAccountIds, post.authorSession);
      const dayKey = calendarDayKey(post.message.createdAt);
      const showDayBreak = Boolean(dayKey && (idx === history.startIndex || dayKey !== prevDayKey));
      const speakerKey = speakerTurnKey({
        isMe,
        by: post.message.by,
        authorSession: post.authorSession,
      });
      const breaksBefore = showDayBreak || isRequest || Boolean(artifact);
      const groupedWithPrev =
        prevTurnMeta !== null &&
        canGroupSpeakerTurn(prevTurnMeta, {
          speakerKey,
          createdAt: post.message.createdAt,
          pending: Boolean(post.pending),
          breaksBefore,
        });
      const marginTop = groupedWithPrev || showDayBreak || idx === history.startIndex ? 0 : 1;
      const artifactAuthor = artifact
        ? resolveDisplayAuthorName(artifact.author, effectiveSessions)
        : "";
      out.push({
        post,
        postIdx: idx,
        isMe,
        isAgent,
        showDayBreak,
        dayLabel: showDayBreak ? formatDayBreakLabel(post.message.createdAt, nowMs) : "",
        groupedWithPrev,
        marginTop,
        artifact,
        artifactAuthor,
      });

      prevDayKey = dayKey ?? prevDayKey;
      prevTurnMeta = {
        speakerKey,
        createdAt: post.message.createdAt,
        pending: Boolean(post.pending),
        breaksAfter: isRequest || Boolean(artifact) || post.replyCount > 0 || Boolean(typingThreadIds?.has(post.id)),
      };
    }
    return out;
  }, [posts, history.startIndex, artifacts, sessions, myAccountIds, nowMs, typingThreadIds]);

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
      focused={streamFocused}
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      width={width}
      backgroundColor={T.paper}
      stickyScroll={true}
      stickyStart="bottom"
      viewportCulling={true}
      verticalScrollbarOptions={nativeScrollbarOptions(T.paper)}
      contentOptions={
        !emptyWorkspace && !filterView && posts.length > 0
          ? BOTTOM_ANCHOR_CONTENT_OPTIONS
          : TOP_ALIGN_CONTENT_OPTIONS
      }
      paddingTop={0}
    >
      {emptyWorkspace ? (
        (() => {
          const installedClis = (harnesses ?? []).filter((h) => h.available);
          const noClisInstalled = harnesses !== undefined && installedClis.length === 0;
          const compactWelcome = noClisInstalled && totalHeight <= 24;
          const useBigWordmark = totalHeight >= (noClisInstalled ? 25 : 18) && width >= 44;
          const hintWidth = Math.max(20, width - 4);
          return (
            <box
              flexDirection="column"
              paddingLeft={2}
              paddingRight={2}
              paddingTop={compactWelcome ? 0 : 1}
              gap={compactWelcome ? 0 : 1}
            >
              {useBigWordmark ? (
                <Hq2Wordmark ground={T.paper} />
              ) : (
                <Hq2CompactBadge ground={T.paper} />
              )}
              <box marginTop={compactWelcome ? 1 : 0} flexDirection="column">
                <text fg={T.ink}>
                  <b>Welcome to hq2.</b>
                </text>
                {wrapTextLines(
                  "Start a team or standalone agent, or connect Vercel Board for shared team conversations.",
                  hintWidth,
                ).map((line, i) => (
                  <text key={`wsub-${i}`} fg={T.dim} wrapMode="none">
                    {line}
                  </text>
                ))}
              </box>
              {installedClis.length > 0 ? (
                <text fg={T.dim}>
                  <span fg={T.working}>● </span>
                  Detected CLIs:{" "}
                  <span fg={T.ink}>{installedClis.map((h) => h.id).join(", ")}</span>
                </text>
              ) : noClisInstalled ? (
                <box flexDirection="column" marginTop={compactWelcome ? 1 : 0}>
                  <text fg={T.warn}>No coding CLIs detected on PATH.</text>
                  {wrapTextLines(
                    "Supported: claude, codex, agy, grok — e.g. npm i -g @anthropic-ai/claude-code or @openai/codex.",
                    hintWidth,
                  ).map((line, i) => (
                    <text key={`wcli-${i}`} fg={T.dim} wrapMode="none">
                      {line}
                    </text>
                  ))}
                  {wrapTextLines(
                    "Install one and hq2 will detect it automatically.",
                    hintWidth,
                  ).map((line, i) => (
                    <text key={`wauto-${i}`} fg={T.muted} wrapMode="none">
                      {line}
                    </text>
                  ))}
                </box>
              ) : null}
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
              <box marginTop={compactWelcome ? 1 : 0} height={1}>
                <KeyHints
                  hints={
                    streamFocused
                      ? [
                          { key: "←/→", label: "choose", priority: 4 },
                          { key: "↵", label: "open", priority: 3 },
                          { key: "↓", label: "message box", priority: 2 },
                          { key: "S", label: "settings", priority: 1 },
                        ]
                      : [
                          { key: "↑", label: "setup actions", priority: 4 },
                          { key: "/team", label: "/agent /board", priority: 1 },
                          { key: "^K", label: "commands", priority: 3 },
                        ]
                  }
                  width={hintWidth}
                />
              </box>
            </box>
          );
        })()
      ) : filterView ? (
        <FilteredLinesList filterView={filterView} itemPrefix="post-" ground={T.paper} padX={2} />
      ) : posts.length === 0 ? (
        (() => {
          const installedClis = (harnesses ?? []).filter((h) => h.available);
          const noClisInstalled = harnesses !== undefined && installedClis.length === 0;
          const assistantDisabled = isAssistantTarget && assistant?.config.enabled === false;
          const assistantUnconfigured =
            isAssistantTarget && !assistantDisabled && !assistant?.config.harness;
          const firstInstalled = installedClis[0];
          const hintWidth = Math.max(20, width - 4);
          return (
            <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} gap={1}>
              {assistantDisabled ? (
                <>
                  <text fg={T.dim}>hq2 Assistant is disabled.</text>
                  <box height={1}>
                    <KeyHints
                      hints={[{ key: "S", label: "settings", priority: 3 }]}
                      width={hintWidth}
                    />
                  </box>
                </>
              ) : assistantUnconfigured && firstInstalled ? (
                <>
                  <text fg={T.ink}>
                    hq2 Assistant is ready to enable using <b>{firstInstalled.id}</b>.
                  </text>
                  <box height={1}>
                    <KeyHints
                      hints={[
                        { key: "↵", label: `enable (${firstInstalled.id})`, priority: 4 },
                        { key: "S", label: "settings", priority: 3 },
                      ]}
                      width={hintWidth}
                    />
                  </box>
                </>
              ) : assistantUnconfigured && noClisInstalled ? (
                <>
                  <text fg={T.warn}>No coding CLIs detected on PATH for hq2 Assistant.</text>
                  <text fg={T.dim}>
                    Supported: claude, codex, agy, grok — install one and hq2 will detect it automatically.
                  </text>
                  <box height={1}>
                    <KeyHints
                      hints={[{ key: "S", label: "settings", priority: 3 }]}
                      width={hintWidth}
                    />
                  </box>
                </>
              ) : (
                <>
                  <text fg={T.muted}>
                    No messages yet. Type below to start the conversation.
                  </text>
                  {isAssistantTarget ? (
                    <box height={1}>
                      <KeyHints
                        hints={[{ key: "S", label: "settings", priority: 2 }]}
                        width={hintWidth}
                      />
                    </box>
                  ) : null}
                </>
              )}
            </box>
          );
        })()
      ) : (
        <box flexDirection="column" paddingBottom={0}>
          {history.hiddenAboveCount > 0 ? (
            <box height={1} paddingLeft={2} marginBottom={1}>
              <text fg={T.muted}>
                ↑ {history.hiddenAboveCount} earlier messages — scroll up or press g to load
              </text>
            </box>
          ) : null}
          {visibleSlice.flatMap((entry, i) => {
            const nodes: ReactNode[] = [];
            if (entry.showDayBreak) {
              nodes.push(
                <DayBreakDivider
                  key={`post-day-${entry.post.id}`}
                  label={entry.dayLabel}
                  width={rowWidth}
                  ground={T.paper}
                  marginTop={i === 0 ? 0 : 1}
                />,
              );
            }
            nodes.push(
              <ConversationPostRow
                key={entry.post.id}
                post={entry.post}
                postIdx={entry.postIdx}
                isMe={entry.isMe}
                isAgent={entry.isAgent}
                groupedWithPrev={entry.groupedWithPrev}
                marginTop={entry.marginTop}
                nowMs={nowMs}
                artifact={entry.artifact}
                artifactAuthor={entry.artifactAuthor}
                isSelected={streamFocused && entry.postIdx === selectedPostIndex}
                isThreadTyping={Boolean(typingThreadIds?.has(entry.post.id))}
                selectedCardActionIndex={selectedCardActionIndex}
                width={width}
                innerW={innerW}
                syntaxStyle={syntaxStyle}
                renderBlock={codeRenderer}
                searchController={searchController}
                onSelectPost={props.onSelectPost}
                onOpenSession={props.onOpenSession}
                onOpenThread={props.onOpenThread}
                onOpenArtifactBrowser={props.onOpenArtifactBrowser}
                onReviewPermission={props.onReviewPermission}
                waitingCount={props.waitingCount}
                onAnswerRequest={props.onAnswerRequest}
              />,
            );
            return nodes;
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
        backgroundColor={T.paper}
        zIndex={10}
      >
        <FilteredLinesList filterView={rebuildingFilterView} itemPrefix="post-ov-" ground={T.paper} padX={2} />
      </box>
    ) : null}
    </box>
  );
});

/**
 * Main Tier 1 Conversation screen (spec §§3.1, 5):
 * - Native OpenTUI `<scrollbox>` (sticky bottom, viewportCulling, native wheel/scrollbar) + native `<markdown>`.
 * - OpenCode-style progressive history slice (newest 40, +60 on scroll up, anchor held).
 * - Uncontrolled `PromptBox` isolates typing state from the stream and root completely.
 */
export const ConversationPane = memo(function ConversationPane(props: ConversationPaneProps) {
  const {
    width,
    height,
    conversationId,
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
    sending,
    standalonePendingStatus,
    emptyWorkspace,
    boardDisconnected,
    textareaRef,
  } = props;

  const innerW = Math.max(24, width - 4);
  const streamFocused = focusedRegion === "main";
  const hasExtraTopBar = Boolean(standalonePendingStatus && props.target.kind === "standalone");

  const titleMaxW = Math.max(10, Math.floor(innerW * (narrowMode ? 0.3 : 0.45)));
  const shownTitle = !(narrowMode && title === "hq2") ? truncateToWidth(title, titleMaxW) : "";
  // Hq2CompactBadge ("hq2▌▌▌▌") is 7 display cells wide (astra 761)
  const leftUsedW =
    (narrowMode
      ? 2 + 7 + (title !== "hq2" ? 3 : 0) + (awaitingTotal > 0 ? ` ▲${awaitingTotal} `.length : 0)
      : 0) +
    displayWidth(shownTitle) +
    (previewBadge ? 9 : 0) +
    (localBadge ? 7 : 0);
  const rightBudget = Math.max(0, innerW - leftUsedW - 2);

  interface HeaderDoorSpec {
    id: string;
    cmd: string;
    fullSuffix: string;
    compactSuffix: string;
    dimCmd?: boolean;
    onPress?: () => void;
  }
  const candidateDoors: HeaderDoorSpec[] = [];
  if (headerDoors.agentsCount !== undefined) {
    candidateDoors.push({
      id: "agents",
      cmd: "/agents",
      fullSuffix: ` (${headerDoors.agentsCount})`,
      compactSuffix: ` (${headerDoors.agentsCount})`,
      onPress: props.onOpenAgents,
    });
  }
  if (headerDoors.participantsCount !== undefined) {
    candidateDoors.push({
      id: "participants",
      cmd: "/agents",
      fullSuffix: ` Participants (${headerDoors.participantsCount})`,
      compactSuffix: ` (${headerDoors.participantsCount})`,
      onPress: props.onOpenAgents,
    });
  }
  if (headerDoors.showPanes) {
    candidateDoors.push({
      id: "panes",
      cmd: "/panes",
      fullSuffix: width >= 100 ? " side by side" : "",
      compactSuffix: "",
      onPress: props.onOpenPanes,
    });
  }
  if (headerDoors.showOpenSession) {
    candidateDoors.push({
      id: "watch",
      cmd: "/watch",
      fullSuffix: " session",
      compactSuffix: "",
      onPress: () => {
        if (props.target.kind === "standalone") {
          props.onOpenSession?.(props.target.sessionId);
        }
      },
    });
  }
  candidateDoors.push({
    id: "artifacts",
    cmd: "/artifacts",
    fullSuffix: ` (${headerDoors.artifactsCount})`,
    compactSuffix: ` (${headerDoors.artifactsCount})`,
    onPress: props.onOpenArtifacts,
  });
  if (headerDoors.showRemoveGroup) {
    candidateDoors.push({
      id: "remove",
      cmd: "^K Remove",
      fullSuffix: "",
      compactSuffix: "",
      dimCmd: true,
      onPress: props.onRemoveGroup,
    });
  }

  const measureDoors = (doors: HeaderDoorSpec[], useFull: boolean, gapSize: number) =>
    doors.reduce((acc, d, idx) => {
      const labelW = displayWidth(d.cmd) + displayWidth(useFull ? d.fullSuffix : d.compactSuffix);
      return acc + labelW + (idx > 0 ? gapSize : 0);
    }, 0);

  let doorGap = 2;
  let useFullLabels = measureDoors(candidateDoors, true, 2) <= rightBudget;
  let fittedDoors: HeaderDoorSpec[];
  if (useFullLabels) {
    fittedDoors = candidateDoors;
  } else if (measureDoors(candidateDoors, false, 2) <= rightBudget) {
    fittedDoors = candidateDoors;
  } else if (measureDoors(candidateDoors, false, 1) <= rightBudget) {
    doorGap = 1;
    fittedDoors = candidateDoors;
  } else {
    doorGap = 2;
    fittedDoors = [];
    let used = 0;
    for (const d of candidateDoors) {
      const w = displayWidth(d.cmd) + displayWidth(d.compactSuffix);
      const nextUsed = used + (fittedDoors.length > 0 ? doorGap : 0) + w;
      if (nextUsed <= rightBudget) {
        fittedDoors.push(d);
        used = nextUsed;
      }
    }
  }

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
        <box flexDirection="row" flexShrink={0} onMouseDown={narrowMode ? props.onOpenMenu : undefined}>
          {narrowMode ? (
            <>
              <text fg={T.dim} wrapMode="none">☰ </text>
              <Hq2CompactBadge ground={T.paper} />
              {title !== "hq2" ? <text fg={T.muted} wrapMode="none"> · </text> : null}
              {awaitingTotal > 0 ? <text fg={T.warn} wrapMode="none"> ▲{awaitingTotal} </text> : null}
            </>
          ) : null}
          <text wrapMode="none">
            {shownTitle ? (
              <span fg={T.ink}>
                <b>{shownTitle}</b>
              </span>
            ) : null}
            {previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
            {localBadge ? <span fg={T.muted}>  local</span> : null}
          </text>
        </box>
        <box flexDirection="row" flexShrink={0} gap={doorGap}>
          {fittedDoors.map((d) => {
            const suffix = useFullLabels ? d.fullSuffix : d.compactSuffix;
            return (
              <text
                key={d.id}
                wrapMode="none"
                flexShrink={0}
                fg={d.dimCmd ? T.muted : T.dim}
                onMouseDown={d.onPress}
              >
                <span fg={T.muted}>{d.cmd}</span>
                {suffix}
              </text>
            );
          })}
        </box>
      </box>

      {/* Hairline */}
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Optional Board disconnect banner */}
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

      {/* Native OpenTUI scrollbox + native Markdown chronological stream */}
      <ConversationStreamBody
        width={width}
        totalHeight={height}
        conversationId={conversationId}
        posts={posts}
        artifacts={artifacts}
        sessions={sessions}
        myAccountIds={props.myAccountIds}
        nowMs={props.nowMs}
        streamFocused={streamFocused}
        selectedPostIndex={selectedPostIndex}
        selectedCardActionIndex={props.selectedCardActionIndex ?? 0}
        welcomeActionIndex={props.welcomeActionIndex ?? 0}
        emptyWorkspace={emptyWorkspace}
        harnesses={props.harnesses}
        assistant={props.assistant}
        isAssistantTarget={props.isAssistantTarget}
        onOpenSettings={props.onOpenSettings}
        onEnableAssistant={props.onEnableAssistant}
        scrollboxRef={props.scrollboxRef}
        expandHistoryRef={props.expandHistoryRef}
        historyBridgeRef={props.historyBridgeRef}
        searchController={props.searchController}
        filterView={props.filterView}
        rebuildingFilterView={props.rebuildingFilterView}
        typingThreadIds={props.typingThreadIds}
        onOpenSession={props.onOpenSession}
        onOpenThread={props.onOpenThread}
        onOpenArtifactBrowser={props.onOpenArtifactBrowser}
        onReviewPermission={props.onReviewPermission}
        waitingCount={props.waitingCount}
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

      {props.readerStatusSlot ?? null}

      {props.undeliveredNotice ? (
        <box
          flexShrink={0}
          width={width}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={T.elevated}
        >
          <text fg={T.warn}>
            ⚠ {props.undeliveredNotice}
          </text>
        </box>
      ) : null}

      {props.typingNames && props.typingNames.length > 0 ? (
        <TypingIndicatorBar
          names={props.typingNames}
          width={width}
          ground={T.paper}
          reducedMotion={props.reducedMotion}
        />
      ) : null}

      {/* Persistent uncontrolled destination-labeled composer */}
      <PromptBox
        width={width}
        draftKey={props.draftKey}
        draftsRef={props.draftsRef}
        focused={focusedRegion === "composer"}
        resolveAudience={props.resolveAudience}
        computeCompletions={props.computeCompletions}
        onSubmit={props.onSubmitDraft}
        onUserDraftEdit={props.onUserDraftEdit}
        mentionHint={props.mentionHint}
        onMentionHintVisibilityChange={props.onMentionHintVisibilityChange}
        sending={sending}
        maxLines={height >= 36 ? 8 : height >= 28 ? 6 : 4}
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
        controlRef={props.promptControlRef}
        onFocusClick={props.onFocusComposer}
      />
    </box>
  );
});
