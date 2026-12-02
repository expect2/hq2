import type { InputRenderable, TextareaRenderable } from "@opentui/core";
import type { MutableRefObject } from "react";
import type {
  AgentSession,
  ContextUsage,
  PendingInteraction,
  PendingNotificationAuthRequest,
  SessionPlanState,
  Team,
} from "../shared/protocol.js";
import { animatedStatusGlyph, brailleSpinner, buildPulseBarSpans } from "./animations.js";
import { buildComposerDisplayLines } from "./BoardView.js";
import {
  AgentAutocompletePopup,
  computeInteractionCardRows,
  computePlanStripRows,
  formatContextUsageBadge,
  InteractionCard,
  PinnedPlanStrip,
  type AgentAutocompleteCandidate,
} from "./ConversationOverlays.js";
import {
  computeConversationLessBarRows,
  ConversationLessBar,
  ConversationViewport,
  type ConversationRenderLine,
  type LessPromptMode,
} from "./ConversationView.js";
import { ComposerTextarea } from "./TextInputBox.js";
import { T, truncate } from "./tokens.js";

export interface SessionViewProps {
  session: AgentSession;
  team?: Team;
  lines: ConversationRenderLine[];
  totalUnfilteredLines?: number;
  scrollOffset: number;
  followMode: boolean;
  verbose: boolean;
  spinnerFrame?: number;
  composerFocused: boolean;
  composerInputFocused?: boolean;
  composerText: string;
  onComposerChange?: (next: string) => void;
  composerTextareaRef?: MutableRefObject<TextareaRenderable | null>;
  pendingAttachAfterTurn: boolean;
  handoffConfirmOpen: boolean;
  pendingInteraction?: PendingInteraction | null;
  pendingNotificationAuth?: PendingNotificationAuthRequest | null;
  plan?: SessionPlanState | null;
  contextUsage?: ContextUsage | null;
  autocomplete?: {
    kind: "command" | "file";
    candidates: AgentAutocompleteCandidate[];
    selectedIdx: number;
  } | null;
  lessSearchHighlightOn?: boolean;
  lessMatchLineSet?: Set<number>;
  lessActiveMatchLine?: number | null;
  lessFilterPattern?: string | null;
  lessPromptMode?: LessPromptMode;
  lessPromptText?: string;
  onLessPromptChange?: (next: string) => void;
  lessPromptFocused?: boolean;
  lessPromptInputRef?: MutableRefObject<InputRenderable | null>;
  lessCountPrefix?: string;
  lessStatusMessage?: string | null;
  columns: number;
  rows: number;
  headerRows?: number;
}

export function computeSessionViewLayout(params: {
  columns: number;
  rows: number;
  headerRows: number;
  composerFocused?: boolean;
  composerText: string;
  hasStatusBanner: boolean;
  extraOverlayRows?: number;
}): {
  contentWidth: number;
  composerTextWidth: number;
  composerLineCount: number;
  maxStreamLines: number;
} {
  const contentWidth = Math.max(20, params.columns - 4);
  const composerTextWidth = Math.max(16, params.columns - 10);
  const composerDisplay = buildComposerDisplayLines(
    params.composerText,
    composerTextWidth,
    4,
    params.composerFocused ?? true,
  );
  const composerLineCount = composerDisplay.lines.length;
  const composerRows = composerLineCount + 3;
  const bannerRows = params.hasStatusBanner ? 3 : 0;
  const overlayRows = params.extraOverlayRows ?? 0;
  // rows - headerRows (top masthead) - 1 (footer) - 2 (outer border) - 2 (session header + margin)
  const bodyRows = Math.max(
    4,
    params.rows - params.headerRows - 5 - composerRows - bannerRows - overlayRows,
  );
  return {
    contentWidth,
    composerTextWidth,
    composerLineCount,
    maxStreamLines: bodyRows,
  };
}

export function SessionView(props: SessionViewProps) {
  const {
    session,
    team,
    lines,
    scrollOffset,
    followMode,
    verbose,
    composerFocused,
    composerText,
    pendingAttachAfterTurn,
    handoffConfirmOpen,
    columns,
    rows,
  } = props;

  const headerRows = props.headerRows ?? 1;
  const isBusy = session.status === "working" || session.status === "waiting_for_input";
  const hasInteractionCard =
    Boolean(props.pendingInteraction) && !pendingAttachAfterTurn && !handoffConfirmOpen;
  const hasStatusBanner =
    pendingAttachAfterTurn ||
    handoffConfirmOpen ||
    (!hasInteractionCard && session.status === "waiting_for_input");
  const planRows = computePlanStripRows(props.plan, verbose);
  const interactionRows = hasInteractionCard
    ? computeInteractionCardRows(props.pendingInteraction, columns - 4)
    : 0;
  const notifyAuthRows =
    !pendingAttachAfterTurn && !handoffConfirmOpen && props.pendingNotificationAuth ? 5 : 0;
  const autocompleteRows =
    composerFocused && props.autocomplete && props.autocomplete.candidates.length > 0
      ? props.autocomplete.candidates.length + 3
      : 0;

  const lessBarRows = computeConversationLessBarRows({
    promptMode: props.lessPromptMode,
    countPrefix: props.lessCountPrefix,
    statusMessage: props.lessStatusMessage,
    filterPattern: props.lessFilterPattern,
    readerActive: !composerFocused,
  });

  const { composerTextWidth, maxStreamLines } = computeSessionViewLayout({
    columns,
    rows,
    headerRows,
    composerFocused,
    composerText,
    hasStatusBanner: hasStatusBanner && notifyAuthRows === 0,
    extraOverlayRows: planRows + interactionRows + notifyAuthRows + autocompleteRows + lessBarRows,
  });

  const ctxBadge = formatContextUsageBadge(props.contextUsage);

  const composerDisplay = buildComposerDisplayLines(
    composerText,
    composerTextWidth,
    4,
    composerFocused,
  );

  const maxScroll = Math.max(0, lines.length - maxStreamLines);
  const clampedScroll = followMode ? maxScroll : Math.max(0, Math.min(scrollOffset, maxScroll));
  const pct = maxScroll === 0 ? 100 : Math.round((clampedScroll / maxScroll) * 100);

  const frame = props.spinnerFrame ?? 0;
  const st = animatedStatusGlyph(session.status, frame);
  const attachPulseSpans = buildPulseBarSpans(frame, 8, T.warn);
  const titleLabel = team
    ? `${team.name}/${session.name}`
    : session.title || session.name;
  const modelName = session.model ?? session.settings.model;
  const modeLabel = session.runtimeMode === "interactive" ? "tmux" : "stream";
  const scrollBadge =
    lines.length === 0
      ? ""
      : followMode
        ? "FOLLOW"
        : `${clampedScroll + 1}-${Math.min(lines.length, clampedScroll + maxStreamLines)}/${lines.length}${
            props.lessFilterPattern && props.totalUnfilteredLines !== undefined
              ? `/${props.totalUnfilteredLines}`
              : ""
          } (${pct}%)`;

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      backgroundColor={T.paper}
      border
      borderColor={handoffConfirmOpen || pendingAttachAfterTurn ? T.warn : T.working}
      paddingLeft={1}
      paddingRight={1}
    >
      {/* Session Header */}
      <box flexDirection="row" justifyContent="space-between" gap={1} marginBottom={1} height={1}>
        <text fg={T.ink} wrapMode="none" height={1}>
          <span fg={T.muted}>← </span>
          {props.lessFilterPattern ? (
            <span fg={T.warn}>
              <b>&amp; </b>
            </span>
          ) : null}
          <b>{truncate(titleLabel, Math.max(16, Math.floor(columns * 0.35)))}</b>{" "}
          <span fg={T.dim}>
            · {session.harness}
            {modelName ? ` (${modelName})` : ""} · {session.host}
            {session.branch ? ` · ${session.branch}` : ""} · {modeLabel}
            {(session.queuedMessagesCount ?? 0) > 0
              ? ` · ${session.queuedMessagesCount} queued`
              : ""}
            {verbose ? " · verbose" : ""}
          </span>
          {session.autoApprovePermissions ? (
            <span fg={T.warn}> · auto-approve</span>
          ) : null}
          {ctxBadge ? <span fg={ctxBadge.color}> · {ctxBadge.text}</span> : null}
        </text>
        <text fg={st.color} wrapMode="none" height={1}>
          {st.glyph} {st.label}
          {scrollBadge ? (
            <span fg={followMode ? T.working : T.muted}> · {scrollBadge}</span>
          ) : null}
        </text>
      </box>

      {/* Full-Screen Scrollable Structured Conversation View */}
      <ConversationViewport
        lines={lines}
        scrollOffset={clampedScroll}
        maxVisibleLines={maxStreamLines}
        followMode={followMode}
        searchHighlightOn={props.lessSearchHighlightOn}
        matchLineSet={props.lessMatchLineSet}
        activeMatchLine={props.lessActiveMatchLine}
        filterPattern={props.lessFilterPattern}
        emptyText="Session ready — type below and press Enter, or press Esc for less reader / [t] tmux."
      />

      {/* `less` Search / Filter Prompt or Reader Status Bar */}
      <ConversationLessBar
        promptMode={props.lessPromptMode}
        promptText={props.lessPromptText}
        onPromptChange={props.onLessPromptChange}
        promptFocused={props.lessPromptFocused}
        promptInputRef={props.lessPromptInputRef}
        countPrefix={props.lessCountPrefix}
        statusMessage={props.lessStatusMessage}
        filterPattern={props.lessFilterPattern}
        followMode={followMode}
        readerActive={!composerFocused}
        width={Math.max(24, columns - 4)}
      />

      {/* Pinned Live Plan Progress Strip */}
      <PinnedPlanStrip plan={props.plan} verbose={verbose} width={Math.max(24, columns - 4)} />

      {/* Pending Attach-After-Turn / Handoff / Structured Interaction Card */}
      {pendingAttachAfterTurn ? (
        <box
          backgroundColor={T.elevated}
          border
          borderColor={T.warn}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={T.warn} wrapMode="none" height={1}>
            <b>{brailleSpinner(frame)} ATTACH QUEUED</b>{" "}
            {attachPulseSpans.map((sp, i) => (
              <span key={i} fg={sp.fg}>
                {sp.bold ? <b>{sp.text}</b> : sp.text}
              </span>
            ))}{" "}
            — waiting for current turn to finish · [!] interrupt now · [Esc] cancel wait
          </text>
        </box>
      ) : handoffConfirmOpen ? (
        <box
          backgroundColor={T.elevated}
          border
          borderColor={T.warn}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={T.warn} wrapMode="none" height={1}>
            <b>⚠ WORKING IN STREAM MODE</b> — [w] wait &amp; attach after turn · [!] interrupt &amp;
            open tmux now · [Space] queue msg · [Esc] cancel
          </text>
        </box>
      ) : props.pendingNotificationAuth ? (
        <box
          flexDirection="column"
          backgroundColor={T.elevated}
          border
          borderColor={T.warn}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={T.warn} wrapMode="none" height={1}>
            <b>⚠ ALLOW USER NOTIFICATIONS — {props.pendingNotificationAuth.agentLabel}</b>
          </text>
          <text fg={T.ink} wrapMode="none" height={1}>
            {truncate(
              `${props.pendingNotificationAuth.title ? `${props.pendingNotificationAuth.title}: ` : ""}${props.pendingNotificationAuth.message}`,
              Math.max(20, columns - 8),
            )}
          </text>
          <text fg={T.dim} wrapMode="none" height={1}>
            <span fg={T.working}>[y] Allow for {props.pendingNotificationAuth.agentName} (permanent)</span>
            {"  ·  "}
            <span fg={T.danger}>[n] Deny</span>
          </text>
        </box>
      ) : hasInteractionCard ? (
        <InteractionCard interaction={props.pendingInteraction} width={Math.max(24, columns - 4)} />
      ) : session.status === "waiting_for_input" ? (
        <box
          backgroundColor={T.elevated}
          border
          borderColor={T.warn}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={T.warn} wrapMode="none" height={1}>
            <b>⚠ WAITING FOR INPUT</b>
            {session.statusDetail ? ` · ${truncate(session.statusDetail, 42)}` : ""} — [1]/[y]/[a]
            allow · [n] deny · [t] open tmux
          </text>
        </box>
      ) : null}

      {/* Inline `/` Slash Command & `@file` Autocomplete Popup */}
      {composerFocused && props.autocomplete && props.autocomplete.candidates.length > 0 ? (
        <AgentAutocompletePopup
          kind={props.autocomplete.kind}
          candidates={props.autocomplete.candidates}
          selectedIdx={props.autocomplete.selectedIdx}
          width={Math.max(24, columns - 4)}
        />
      ) : null}

      {/* Persistent Always-Open Multi-line Wrapping Message / Queue Composer */}
      <box
        flexDirection="column"
        backgroundColor={composerFocused ? T.elevated : T.pane}
        border
        borderColor={composerFocused ? T.working : T.border}
        paddingLeft={1}
        paddingRight={1}
      >
        <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
          <text fg={composerFocused ? T.working : T.dim} wrapMode="none" height={1}>
            <b>
              {isBusy && session.runtimeMode === "protocol"
                ? `Queue → ${session.name}`
                : `Message → ${session.name}`}
            </b>
            {isBusy && session.runtimeMode === "protocol" ? (
              <span fg={T.dim}> (^G steer · ^C interrupt)</span>
            ) : null}
            {composerDisplay.paragraphCount > 1 ? (
              <span fg={T.dim}> [{composerDisplay.paragraphCount} lines]</span>
            ) : composerDisplay.hiddenAbove > 0 ? (
              <span fg={T.dim}> [↑{composerDisplay.hiddenAbove}]</span>
            ) : null}
          </text>
          <text fg={T.muted} wrapMode="none" height={1}>
            {composerFocused
              ? "/ cmd · @ file · Enter send · Esc reader"
              : "Reader · r reply · / ? & less · Esc/q back"}
          </text>
        </box>
        <box flexDirection="row" height={Math.min(4, Math.max(1, composerDisplay.lines.length))}>
          <text
            fg={composerFocused ? T.working : T.muted}
            wrapMode="none"
            width={2}
            height={1}
          >
            {composerDisplay.hiddenAbove > 0 ? "↑ " : "▸ "}
          </text>
          <ComposerTextarea
            value={composerText}
            onChange={(next) => props.onComposerChange?.(next)}
            focused={props.composerInputFocused ?? composerFocused}
            height={Math.min(4, Math.max(1, composerDisplay.lines.length))}
            accentColor={T.working}
            placeholder={
              composerFocused
                ? `Message ${session.name}…`
                : "Press r to type · j/k/d/u/Space/b/g/G/% · / search · & filter · F follow"
            }
            textareaRef={props.composerTextareaRef}
          />
        </box>
      </box>
    </box>
  );
}
