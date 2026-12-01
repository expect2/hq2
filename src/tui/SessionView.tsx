import type { AgentSession, Team } from "../shared/protocol.js";
import { animatedStatusGlyph, brailleSpinner, buildPulseBarSpans } from "./animations.js";
import { buildComposerDisplayLines } from "./BoardView.js";
import {
  ConversationViewport,
  type ConversationRenderLine,
} from "./ConversationView.js";
import { T, truncate } from "./tokens.js";

export interface SessionViewProps {
  session: AgentSession;
  team?: Team;
  lines: ConversationRenderLine[];
  scrollOffset: number;
  followMode: boolean;
  verbose: boolean;
  spinnerFrame?: number;
  composerFocused: boolean;
  composerText: string;
  pendingAttachAfterTurn: boolean;
  handoffConfirmOpen: boolean;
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
  // rows - headerRows (top masthead) - 1 (footer) - 2 (outer border) - 2 (session header + margin)
  const bodyRows = Math.max(6, params.rows - params.headerRows - 5 - composerRows - bannerRows);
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
  const hasStatusBanner =
    pendingAttachAfterTurn || handoffConfirmOpen || session.status === "waiting_for_input";

  const { composerTextWidth, maxStreamLines } = computeSessionViewLayout({
    columns,
    rows,
    headerRows,
    composerFocused,
    composerText,
    hasStatusBanner,
  });

  const composerDisplay = buildComposerDisplayLines(
    composerText,
    composerTextWidth,
    4,
    composerFocused,
  );

  const maxScroll = Math.max(0, lines.length - maxStreamLines);
  const clampedScroll = followMode ? maxScroll : Math.max(0, Math.min(scrollOffset, maxScroll));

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
        : `${clampedScroll + 1}-${Math.min(lines.length, clampedScroll + maxStreamLines)}/${lines.length}`;

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      backgroundColor={T.paper}
      border
      borderColor={handoffConfirmOpen || pendingAttachAfterTurn ? T.warn : T.ink}
      paddingLeft={1}
      paddingRight={1}
    >
      {/* Session Header */}
      <box flexDirection="row" justifyContent="space-between" gap={1} marginBottom={1} height={1}>
        <text fg={T.ink} wrapMode="none" height={1}>
          <span fg={T.muted}>← </span>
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
        emptyText="Session ready — type below and press Enter, or press Esc then [t] for native CLI in tmux."
      />

      {/* Pending Attach-After-Turn Banner */}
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
              <span fg={T.dim}> (delivers after current turn)</span>
            ) : null}
            {composerDisplay.paragraphCount > 1 ? (
              <span fg={T.dim}> [{composerDisplay.paragraphCount} lines]</span>
            ) : composerDisplay.hiddenAbove > 0 ? (
              <span fg={T.dim}> [↑{composerDisplay.hiddenAbove}]</span>
            ) : null}
          </text>
          <text fg={T.muted} wrapMode="none" height={1}>
            {composerFocused
              ? "Enter send · ^E editor · Esc hotkeys"
              : "Hotkeys · Space type · Esc back"}
          </text>
        </box>
        {!composerFocused && !composerText ? (
          <text fg={T.muted} wrapMode="none" height={1}>
            ▸ Type a message… (press Space to focus)
          </text>
        ) : (
          composerDisplay.lines.map((line, idx) => (
            <text key={idx} fg={composerFocused ? T.ink : T.dim} wrapMode="none" height={1}>
              <span fg={idx === 0 ? (composerFocused ? T.working : T.muted) : T.muted}>
                {idx === 0 ? (composerDisplay.hiddenAbove > 0 ? "↑ " : "▸ ") : "  "}
              </span>
              {line}
            </text>
          ))
        )}
      </box>
    </box>
  );
}
