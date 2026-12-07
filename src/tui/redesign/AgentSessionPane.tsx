import type { TextareaRenderable } from "@opentui/core";
import { memo, useMemo, type MutableRefObject } from "react";
import type {
  AgentSession,
  PendingInteraction,
  SessionTranscriptSnapshot,
} from "../../shared/protocol.js";
import { buildConversationRenderLines, ConversationViewport } from "../ConversationView.js";
import { statusGlyph, T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import { formatHumanStatus, type ComposerAudiencePreview } from "./model.js";
import { computePromptBoxHeight, PromptBox } from "./PromptBox.js";

export interface AgentSessionScrollMetrics {
  totalRows: number;
  viewportRows: number;
}

export interface AgentSessionPaneProps {
  width: number;
  height: number;
  session: AgentSession;
  returnLabel: string;
  previewBadge?: boolean;
  transcript: SessionTranscriptSnapshot | null;
  focusedRegion: "main" | "composer" | "other";
  scrollOffset: number;
  followMode: boolean;
  scrollMetricsRef?: MutableRefObject<AgentSessionScrollMetrics>;
  onScrollDelta?: (delta: number) => void;
  draft: string;
  draftSyncKey?: string;
  audience: ComposerAudiencePreview;
  sending?: boolean;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  onDraftChange: (next: string) => void;
  onFocusComposer: () => void;
  onBack: () => void;
  onInterrupt: () => void;
  onTakeControl: () => void;
  onReviewPermission: (sessionId: string, interaction: PendingInteraction) => void;
}

const AgentSessionStreamBody = memo(function AgentSessionStreamBody(props: {
  width: number;
  viewportRows: number;
  sessionName: string;
  transcript: SessionTranscriptSnapshot | null;
  scrollOffset: number;
  followMode: boolean;
  scrollMetricsRef?: MutableRefObject<AgentSessionScrollMetrics>;
  onScrollDelta?: (delta: number) => void;
}) {
  const { width, viewportRows, sessionName, transcript, scrollOffset, followMode, scrollMetricsRef, onScrollDelta } = props;
  const innerW = Math.max(20, width - 5);

  const lines = useMemo(() => {
    if (!transcript) return [];
    return buildConversationRenderLines(transcript, innerW, { verbose: false });
  }, [transcript, innerW]);

  if (scrollMetricsRef) {
    scrollMetricsRef.current = {
      totalRows: lines.length,
      viewportRows,
    };
  }

  return (
    <box
      flexDirection="column"
      height={viewportRows}
      width={width}
      backgroundColor={T.paper}
      paddingLeft={2}
      paddingRight={1}
      onMouseScroll={(e) => {
        if (!e.scroll) return;
        const dir = e.scroll.direction === "up" ? -3 : e.scroll.direction === "down" ? 3 : 0;
        if (dir !== 0) onScrollDelta?.(dir);
      }}
    >
      <ConversationViewport
        lines={lines}
        scrollOffset={scrollOffset}
        maxVisibleLines={viewportRows}
        followMode={followMode}
        emptyText={`Watching ${sessionName}. Send a direct private instruction below, or press Take control for the native CLI.`}
        showScrollbar={true}
      />
    </box>
  );
});

/**
 * Tier 2 Agent Session in `Watching` state (spec §3.10):
 * - Quiet tool one-liners + streaming output (reuses virtualized ConversationView + Scrollbar).
 * - Memoized stream body is decoupled from composer draft so typing never re-renders transcript lines.
 * - Message box sends strictly to session input (NEVER quoted or mirrored to Board).
 * - Explicit `Interrupt` and `Take control` actions in the 1-line header.
 */
export function AgentSessionPane(props: AgentSessionPaneProps) {
  const { width, height, session, returnLabel, previewBadge, transcript, focusedRegion } = props;
  const innerW = Math.max(24, width - 4);
  const g = statusGlyph(session.status);

  const meta = `${formatHumanStatus(session.status)} · ${session.model ?? session.harness} · ${session.host}`;
  const livePending = session.pendingInteraction ?? transcript?.pendingInteraction ?? null;
  const promptRows = computePromptBoxHeight({
    value: props.draft,
    focused: focusedRegion === "composer",
  });
  const headerRows = 2 + (livePending ? 1 : 0);
  const viewportRows = Math.max(3, height - headerRows - promptRows);

  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.paper}>
      {/* Slim 1-line header */}
      <box
        height={1}
        flexShrink={0}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        justifyContent="space-between"
      >
        <text onMouseDown={props.onBack}>
          <span fg={T.muted}>Esc ‹ {returnLabel}  ·  </span>
          <span fg={g.color}>{g.glyph} </span>
          <span fg={T.ink}>
            <b>{session.name}</b>
          </span>
          {previewBadge ? <span fg={T.warn}>  PREVIEW</span> : null}
          <span fg={T.muted}>  {truncateToWidth(meta, Math.max(12, Math.floor(innerW * 0.42)))}</span>
        </text>
        <box flexDirection="row" gap={2}>
          {session.status === "working" ? (
            <text fg={T.muted} onMouseDown={props.onInterrupt}>
              ^K interrupt
            </text>
          ) : null}
          <text fg={T.dim} onMouseDown={props.onTakeControl}>
            <span fg={T.muted}>/control</span> Take control
          </text>
        </box>
      </box>
      <box height={1} flexShrink={0} width={width}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Pending permission/question banner inside Watching view */}
      {livePending ? (
        <box
          height={1}
          flexShrink={0}
          width={width}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={T.elevated}
          flexDirection="row"
          justifyContent="space-between"
          onMouseDown={() => props.onReviewPermission(session.id, livePending)}
        >
          <text fg={T.warn}>
            {livePending.kind === "question" ? "▲ awaiting your answer: " : "▲ awaiting permission: "}
            {truncateToWidth(livePending.title, Math.max(16, innerW - 28))}
          </text>
          <text fg={props.focusedRegion === "main" ? T.focus : T.dim}>
            <b>
              {livePending.kind === "question"
                ? props.focusedRegion === "main"
                  ? "↵ Answer"
                  : "/review · Esc → ↵ Answer"
                : props.focusedRegion === "main"
                  ? "↵ Review"
                  : "/review · Esc → ↵ Review"}
            </b>
          </text>
        </box>
      ) : null}

      {/* Virtualized, memoized streaming transcript body */}
      <AgentSessionStreamBody
        width={width}
        viewportRows={viewportRows}
        sessionName={session.name}
        transcript={transcript}
        scrollOffset={props.scrollOffset}
        followMode={props.followMode}
        scrollMetricsRef={props.scrollMetricsRef}
        onScrollDelta={props.onScrollDelta}
      />

      {/* Direct private session composer */}
      <PromptBox
        width={width}
        value={props.draft}
        syncKey={props.draftSyncKey}
        onChange={props.onDraftChange}
        focused={focusedRegion === "composer"}
        audience={props.audience}
        sending={props.sending}
        textareaRef={props.textareaRef}
        onFocusClick={props.onFocusComposer}
      />
    </box>
  );
}
