import type { InputRenderable, TextareaRenderable } from "@opentui/core";
import type { RefObject } from "react";
import { resolveEffectiveQuotaForSession } from "../../daemon/quota.js";
import type { ContextUsage, DaemonSnapshot, SessionPlanState, SessionRuntimeStatus } from "../../shared/protocol.js";
import { animatedStatusGlyph } from "../animations.js";
import type { ComposerDisplayLines } from "../BoardView.js";
import {
  AgentAutocompletePopup,
  type AgentAutocompleteCandidate,
  budgetConversationBody,
  computeAgentAutocompleteRows,
  computeInteractionCardRows,
  InteractionCard,
  type InteractionCardNav,
  PinnedPlanStrip,
} from "../ConversationOverlays.js";
import {
  ConversationLessBar,
  ConversationViewport,
  type ConversationViewportProps,
  type LessPromptMode,
} from "../ConversationView.js";
import { ComposerTextarea } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { ComposerFrame, Rule } from "../ui/index.js";
import type { ActiveRequest } from "./active-request.js";
import type { LeftRow } from "./left-rows.js";
import {
  NOTIFICATION_AUTH_CARD_ROWS,
  NotificationAuthCard,
  QUOTA_PAUSED_CARD_ROWS,
  QuotaPausedCard,
  WAITING_FOR_INPUT_CARD_ROWS,
  WaitingForInputCard,
} from "./SessionCards.js";
import { buildSessionHeaderChips, SESSION_HEADER_ROWS, SessionHeader } from "./SessionHeader.js";

/** Inline `/` slash-command or `@file` autocomplete popup state. */
export type AgentAutocompleteState = {
  kind: "command" | "file";
  candidates: AgentAutocompleteCandidate[];
  selectedIdx: number;
} | null;

/** Rows above the conversation viewport: the 2-row `SessionHeader` + the focus hairline. */
export const AGENT_PREVIEW_HEADER_ROWS = SESSION_HEADER_ROWS + 1;
/** Max visible composer text rows. */
export const AGENT_PREVIEW_COMPOSER_MAX_LINES = 4;

/** Inner width of the preview body (pane padded 1 column each side). Cards / bars / composer use it. */
export function agentPreviewInnerWidth(paneWidth: number): number {
  return Math.max(24, Math.floor(paneWidth) - 2);
}

/** Composer text rows actually rendered for a wrapped composer display. */
export function agentPreviewComposerLines(display: Pick<ComposerDisplayLines, "lines">): number {
  return Math.min(AGENT_PREVIEW_COMPOSER_MAX_LINES, Math.max(1, display.lines.length));
}

export type AgentPreviewCardKind = "notification-auth" | "interaction" | "waiting" | "quota" | null;

/**
 * The ONE card the agent conversation shows. Answerable cards come straight from the displayed
 * request (`resolveDisplayedRequest` in `active-request.ts` — the same value the keyboard answers,
 * so render order can never differ from dispatch order); the non-answerable quota banner shows
 * only when no request card does.
 */
export function resolveAgentPreviewCard(
  request: ActiveRequest | null | undefined,
  status: SessionRuntimeStatus,
): AgentPreviewCardKind {
  switch (request?.kind) {
    case "notification-auth":
      return "notification-auth";
    case "interaction":
      return "interaction";
    case "raw-waiting":
      return "waiting";
    default:
      return status === "quota_limited" ? "quota" : null;
  }
}

/** Exact rows of the card chosen by {@link resolveAgentPreviewCard} at pane width `paneWidth`. */
export function computeAgentPreviewCardRows(
  kind: AgentPreviewCardKind,
  request: ActiveRequest | null | undefined,
  paneWidth: number,
): number {
  switch (kind) {
    case "notification-auth":
      return NOTIFICATION_AUTH_CARD_ROWS;
    case "interaction":
      return computeInteractionCardRows(
        request?.kind === "interaction" ? request.interaction : null,
        agentPreviewInnerWidth(paneWidth),
      );
    case "waiting":
      return WAITING_FOR_INPUT_CARD_ROWS;
    case "quota":
      return QUOTA_PAUSED_CARD_ROWS;
    default:
      return 0;
  }
}

/**
 * THE exact Agents-preview row budget (the App sizes the viewport, scrolls by keys and renders the
 * pane with this one value): body = header(2) + hairline(1) + viewport + less bar + plan strip +
 * ONE card + autocomplete + composer frame. The interaction card is height-bounded so the composer
 * and at least `MIN_TRANSCRIPT_ROWS` transcript lines always stay visible.
 */
export function computeAgentPreviewMetrics(p: {
  /** Agents-tab body rows (between the app header and the footer). */
  bodyRows: number;
  paneWidth: number;
  request: ActiveRequest | null | undefined;
  status: SessionRuntimeStatus;
  plan: SessionPlanState | null | undefined;
  verbose: boolean;
  /** Composer frame rows (text lines + 2), 0 without a composer. */
  composerRows: number;
  autocompleteRows: number;
  lessBarRows: number;
  nav?: InteractionCardNav;
  selectKeysLive?: boolean;
}) {
  const cardKind = resolveAgentPreviewCard(p.request, p.status);
  const fixedCardRows = cardKind && cardKind !== "interaction" ? computeAgentPreviewCardRows(cardKind, p.request, p.paneWidth) : 0;
  const interaction = cardKind === "interaction" && p.request?.kind === "interaction" ? p.request.interaction : null;
  const bodyRows = Math.max(
    1,
    p.bodyRows - AGENT_PREVIEW_HEADER_ROWS - p.composerRows - fixedCardRows - p.autocompleteRows - p.lessBarRows,
  );
  const budget = budgetConversationBody({
    bodyRows,
    plan: p.plan,
    verbose: p.verbose,
    requestShown: cardKind !== null,
    interaction,
    cardWidth: agentPreviewInnerWidth(p.paneWidth),
    nav: p.nav,
    selectKeysLive: p.selectKeysLive,
  });
  return {
    cardKind,
    fixedCardRows,
    planRows: budget.planRows,
    planVerbose: budget.planVerbose,
    cardMaxRows: budget.cardMaxRows,
    cardLayout: budget.cardLayout,
    maxVisibleLines: budget.viewportRows,
  };
}

/** Rows of the autocomplete popup as rendered (only while the composer has focus). */
export function computeAgentPreviewAutocompleteRows(
  autocomplete: AgentAutocompleteState,
  composerFocused: boolean,
): number {
  return composerFocused && autocomplete ? computeAgentAutocompleteRows(autocomplete.candidates.length) : 0;
}

/** Props for the Agents-tab right pane when an agent row is selected. */
export interface AgentPreviewPaneProps {
  /** The selected agent row. */
  row: Extract<LeftRow, { kind: "agent" }>;
  /** Terminal width. */
  columns: number;
  /** Left sidebar width (right pane width = columns - leftWidth). */
  leftWidth: number;
  /** The conversation side of the Agents tab has focus (header hairline turns `T.focus`). */
  focused: boolean;
  /** Shared animation clock frame. */
  spinnerFrame: number;
  /** Verbose transcript mode (`v`). */
  verbose: boolean;
  /** Harness quota states (quota chip / paused card). */
  harnessQuotas: DaemonSnapshot["harnessQuotas"];
  /** Conversation lines after `&` filter. */
  lines: ConversationViewportProps["lines"];
  /** Conversation line count before `&` filter (scroll badge denominator). */
  unfilteredLineCount: number;
  /** Clamped scroll offset into `lines`. */
  scrollOffset: number;
  /** Maximum scroll offset. */
  maxScroll: number;
  /** Viewport height in lines (exact; see `AGENT_PREVIEW_HEADER_ROWS` and the `compute…` helpers). */
  maxVisibleLines: number;
  /** Follow (stick to bottom) mode. */
  followMode: boolean;
  /** `less` search highlight toggle. */
  searchHighlightOn: boolean;
  /** Line indices matching the active search. */
  matchLineSet: Set<number>;
  /** Line index of the current search match. */
  activeMatchLine: number | null;
  /** Active `&` filter pattern. */
  filterPattern: string | null;
  /** `less` prompt mode (search / filter / none). */
  promptMode: LessPromptMode;
  /** `less` prompt text. */
  promptText: string;
  /** `less` prompt change handler. */
  onPromptChange: (next: string) => void;
  /** `less` prompt input should hold keyboard focus. */
  promptFocused: boolean;
  /** Ref to the `less` prompt input renderable. */
  promptInputRef: RefObject<InputRenderable | null>;
  /** Pending `less` count prefix (e.g. `12`). */
  countPrefix: string;
  /** `less` status message. */
  statusMessage: string | null;
  /** Preview is in reader mode (conversation focused, composer not). */
  readerActive: boolean;
  /** Pinned live plan. */
  plan: SessionPlanState | null | undefined;
  /** Render the plan strip verbose (collapsed while a request is shown and rows are short). */
  planVerbose?: boolean;
  /** Max rows of the interaction card (`computeAgentPreviewMetrics().cardMaxRows`). */
  cardMaxRows?: number;
  /** Keyboard navigation of the interaction card. */
  cardNav?: InteractionCardNav;
  /** `↑`/`↓`/`Enter` reach the card right now (false while the sidebar list has focus). */
  cardSelectKeysLive?: boolean;
  /** Context-window usage (header chip). */
  contextUsage: ContextUsage | null | undefined;
  /**
   * The request displayed for this agent (`resolveDisplayedRequest`) — the ONLY source of the
   * answerable card drawn here (notification auth / interaction / raw waiting).
   */
  request: ActiveRequest | null;
  /** Slash-command / `@file` autocomplete popup. */
  autocomplete: AgentAutocompleteState;
  /** Composer has focus (TYPING). */
  composerFocused: boolean;
  /** Composer textarea should hold keyboard focus. */
  composerInputFocused: boolean;
  /** Current composer text. */
  composerText: string;
  /** Composer change handler. */
  onComposerChange: (next: string) => void;
  /** Ref to the composer textarea renderable. */
  composerTextareaRef: RefObject<TextareaRenderable | null>;
  /** Wrapped composer display metrics. */
  composerDisplay: ComposerDisplayLines;
}

/**
 * Agent preview — the sibling of the full-screen `SessionView`: `SessionHeader` + focus hairline,
 * conversation viewport, `less` bar, plan strip, exactly one needs-you card, autocomplete popup and
 * the always-open composer. Every block has an exact row count so the App can size the viewport.
 */
export function AgentPreviewPane(props: AgentPreviewPaneProps) {
  const {
    row,
    columns,
    leftWidth,
    focused,
    spinnerFrame,
    verbose,
    harnessQuotas,
    lines,
    unfilteredLineCount,
    scrollOffset,
    maxScroll,
    maxVisibleLines,
    followMode,
    filterPattern,
    statusMessage,
    readerActive,
    request,
    autocomplete,
    composerFocused,
    composerText,
    composerDisplay,
  } = props;
  const session = row.session;
  const team = row.team;
  const paneWidth = Math.max(24, columns - leftWidth);
  const innerWidth = agentPreviewInnerWidth(paneWidth);
  const st = animatedStatusGlyph(session.status, spinnerFrame);
  const quota = resolveEffectiveQuotaForSession(harnessQuotas, session);

  const scrollPct = maxScroll === 0 ? 100 : Math.round((scrollOffset / maxScroll) * 100);
  const scrollBadge =
    lines.length === 0
      ? ""
      : followMode
        ? readerActive || statusMessage?.startsWith("FOLLOW")
          ? "FOLLOW"
          : ""
        : `${scrollOffset + 1}-${Math.min(lines.length, scrollOffset + maxVisibleLines)}/${lines.length}${
            filterPattern ? `/${unfilteredLineCount}` : ""
          } (${scrollPct}%)`;

  const title = team ? `${team.name} / ${session.name}` : session.title || session.name;
  const titleSuffix = [
    session.role ? `· ${session.role}` : "",
    session.title && session.title !== session.name ? (team ? `· ${session.title}` : `· ${session.name}`) : "",
  ]
    .filter(Boolean)
    .join(" ");
  const chips = buildSessionHeaderChips(session, { contextUsage: props.contextUsage, quota, verbose });

  // A request belonging to another session is never drawn here (defensive: App passes this row's).
  const shownRequest = request && "sessionId" in request && request.sessionId === session.id ? request : null;
  const card = resolveAgentPreviewCard(shownRequest, session.status);
  const showAutocomplete = computeAgentPreviewAutocompleteRows(autocomplete, composerFocused) > 0;

  const queueMode =
    session.runtimeMode === "protocol" && (session.status === "working" || session.status === "waiting_for_input");
  const composerTitle = queueMode ? `Queue → ${session.name}` : `Message ${session.name}`;
  const composerBottom =
    composerDisplay.paragraphCount > 1
      ? `${composerDisplay.paragraphCount} lines`
      : composerDisplay.hiddenAbove > 0
        ? `↑${composerDisplay.hiddenAbove}`
        : undefined;
  const composerLines = agentPreviewComposerLines(composerDisplay);

  return (
    <box flexDirection="column" flexGrow={1} backgroundColor={T.paper}>
      <SessionHeader
        width={paneWidth}
        title={title}
        titleSuffix={titleSuffix || undefined}
        marker={filterPattern ? "&" : undefined}
        status={{
          glyph: st.glyph,
          label: session.status === "quota_limited" && session.statusDetail ? session.statusDetail : st.label,
          color: st.color,
        }}
        badge={scrollBadge ? { text: scrollBadge, color: followMode ? T.working : T.muted } : undefined}
        chips={chips}
      />
      <Rule color={focused ? T.focus : T.border} />

      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1}>
        <ConversationViewport
          lines={lines}
          scrollOffset={scrollOffset}
          maxVisibleLines={maxVisibleLines}
          followMode={followMode}
          searchHighlightOn={props.searchHighlightOn}
          matchLineSet={props.matchLineSet}
          activeMatchLine={props.activeMatchLine}
          filterPattern={filterPattern}
          emptyText="No messages yet — anything you send appears here."
        />

        <ConversationLessBar
          promptMode={props.promptMode}
          promptText={props.promptText}
          onPromptChange={props.onPromptChange}
          promptFocused={props.promptFocused}
          promptInputRef={props.promptInputRef}
          countPrefix={props.countPrefix}
          statusMessage={statusMessage}
          filterPattern={filterPattern}
          followMode={followMode}
          readerActive={readerActive}
          width={innerWidth}
        />

        <PinnedPlanStrip plan={props.plan} verbose={props.planVerbose ?? verbose} width={innerWidth} />

        {card === "notification-auth" && shownRequest?.kind === "notification-auth" ? (
          <NotificationAuthCard request={shownRequest.request} width={innerWidth} />
        ) : card === "interaction" && shownRequest?.kind === "interaction" ? (
          <InteractionCard
            interaction={shownRequest.interaction}
            width={innerWidth}
            maxRows={props.cardMaxRows}
            nav={props.cardNav}
            selectKeysLive={props.cardSelectKeysLive}
          />
        ) : card === "waiting" ? (
          <WaitingForInputCard detail={session.statusDetail} width={innerWidth} />
        ) : card === "quota" ? (
          <QuotaPausedCard harness={session.harness} bucket={quota?.bucket} detail={session.statusDetail} width={innerWidth} />
        ) : null}

        {showAutocomplete && autocomplete ? (
          <AgentAutocompletePopup
            kind={autocomplete.kind}
            candidates={autocomplete.candidates}
            selectedIdx={autocomplete.selectedIdx}
            width={innerWidth}
          />
        ) : null}

        <ComposerFrame
          title={composerTitle}
          bottomTitle={composerBottom}
          focused={composerFocused}
          height={composerLines + 2}
        >
          <box flexDirection="row" height={composerLines}>
            <text fg={composerFocused ? T.focus : T.faint} wrapMode="none" width={2} height={1}>
              {composerDisplay.hiddenAbove > 0 ? "↑ " : "› "}
            </text>
            <ComposerTextarea
              value={composerText}
              onChange={props.onComposerChange}
              focused={props.composerInputFocused}
              height={composerLines}
              accentColor={T.focus}
              backgroundColor={T.paper}
              focusedBackgroundColor={T.paper}
              placeholder={`Message ${session.name}…`}
              textareaRef={props.composerTextareaRef}
            />
          </box>
        </ComposerFrame>
      </box>
    </box>
  );
}
