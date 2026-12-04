import type { InputRenderable, TextareaRenderable } from "@opentui/core";
import type { MutableRefObject } from "react";
import type {
  AgentSession,
  ContextUsage,
  HarnessQuotaState,
  SessionPlanState,
  Team,
} from "../shared/protocol.js";
import { animatedStatusGlyph, brailleSpinner, buildPulseBarSpans } from "./animations.js";
import { buildComposerDisplayLines } from "./BoardView.js";
import {
  AgentAutocompletePopup,
  computeAgentAutocompleteRows,
  budgetConversationBody,
  InteractionCard,
  type InteractionCardNav,
  PinnedPlanStrip,
  type AgentAutocompleteCandidate,
} from "./ConversationOverlays.js";
import {
  computeConversationLessBarRows,
  ConversationLessBar,
  ConversationViewport,
  type ConversationRenderLine,
  type LessPromptMode,
  type StyledSpan,
} from "./ConversationView.js";
import { type ActiveRequest, resolveDisplayedRequest } from "./shell/active-request.js";
import { resolveAgentPreviewCard } from "./shell/AgentPreviewPane.js";
import {
  ActionCard,
  type CardChoice,
  computeActionCardRows,
  NOTIFICATION_AUTH_CARD_ROWS,
  NotificationAuthCard,
  QUOTA_PAUSED_CARD_ROWS,
  QuotaPausedCard,
  WAITING_FOR_INPUT_CARD_ROWS,
  WaitingForInputCard,
} from "./shell/SessionCards.js";
import { buildSessionHeaderChips, SESSION_HEADER_ROWS, SessionHeader } from "./shell/SessionHeader.js";
import { ComposerTextarea } from "./TextInputBox.js";
import { T } from "./tokens.js";
import { ComposerFrame, Rule } from "./ui/index.js";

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
  /**
   * The request displayed for this session (`resolveDisplayedRequest` in `shell/active-request.ts`)
   * — the ONLY source of the answerable card drawn here, so it is exactly what keys answer. Omit
   * it (standalone use) to derive it from `session` with the same resolver.
   */
  request?: ActiveRequest | null;
  plan?: SessionPlanState | null;
  contextUsage?: ContextUsage | null;
  sessionQuota?: HarnessQuotaState;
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
  /** Keyboard navigation of the interaction card (highlighted option / detail scroll). */
  cardNav?: InteractionCardNav;
  columns: number;
  rows: number;
  headerRows?: number;
}

/** Rows of the app footer (global hint strip) below the full-screen views. */
const APP_FOOTER_ROWS = 1;
/** Max visible composer text rows. */
const COMPOSER_MAX_LINES = 4;
/** Default height of a one-line status card (waiting / quota / attach / handoff). */
export const SESSION_STATUS_CARD_ROWS = 4;
/** Rows above the full-screen conversation viewport: the 2-row `SessionHeader` + its hairline. */
export const SESSION_VIEW_HEADER_ROWS = SESSION_HEADER_ROWS + 1;

/** Composer text width used to estimate wrapped composer rows (pane pad 2 + frame 4 + prompt 2 + slack 2). */
export function sessionComposerTextWidth(columns: number): number {
  return Math.max(16, columns - 10);
}

/**
 * Vertical budget for the full-screen `SessionView`:
 * `rows = headerRows + SESSION_VIEW_HEADER_ROWS + viewport + overlays + banner + composer + footer`.
 * `maxStreamLines` is the exact conversation viewport height.
 */
export function computeSessionViewLayout(params: {
  columns: number;
  rows: number;
  headerRows: number;
  composerFocused?: boolean;
  composerText: string;
  hasStatusBanner: boolean;
  extraOverlayRows?: number;
  /** Exact rows of the status card when `hasStatusBanner` (default `SESSION_STATUS_CARD_ROWS`). */
  statusBannerRows?: number;
}): {
  contentWidth: number;
  composerTextWidth: number;
  composerLineCount: number;
  maxStreamLines: number;
} {
  const contentWidth = Math.max(20, params.columns - 4);
  const composerTextWidth = sessionComposerTextWidth(params.columns);
  const composerDisplay = buildComposerDisplayLines(
    params.composerText,
    composerTextWidth,
    COMPOSER_MAX_LINES,
    params.composerFocused ?? true,
  );
  const composerLineCount = Math.min(COMPOSER_MAX_LINES, Math.max(1, composerDisplay.lines.length));
  // rounded frame (2) + text rows
  const composerRows = composerLineCount + 2;
  const bannerRows = params.hasStatusBanner ? (params.statusBannerRows ?? SESSION_STATUS_CARD_ROWS) : 0;
  const overlayRows = params.extraOverlayRows ?? 0;
  const bodyRows = Math.max(
    1,
    params.rows -
      params.headerRows -
      APP_FOOTER_ROWS -
      SESSION_VIEW_HEADER_ROWS -
      composerRows -
      bannerRows -
      overlayRows,
  );
  return {
    contentWidth,
    composerTextWidth,
    composerLineCount,
    maxStreamLines: bodyRows,
  };
}

const ATTACH_CHOICES: CardChoice[] = [
  { key: "!", label: "Interrupt now", tone: "danger" },
  { key: "esc", label: "Cancel wait", tone: "neutral" },
];
const HANDOFF_CHOICES: CardChoice[] = [
  { key: "w", label: "Wait & attach after turn", tone: "working" },
  { key: "!", label: "Interrupt & open tmux now", tone: "danger" },
  { key: "space", label: "Queue message", tone: "neutral" },
  { key: "esc", label: "Cancel", tone: "neutral" },
];

/** The request card drawn by a `SessionView` (resolved exactly as the view renders it). */
function sessionViewRequest(props: SessionViewProps): ActiveRequest | null {
  const { session } = props;
  // `request` omitted (standalone use) → derive it with the SAME pure resolver the App uses.
  const given =
    props.request !== undefined
      ? props.request
      : resolveDisplayedRequest({
          activeTab: "agents",
          agents: {
            fullScreenSession: session,
            selectedSession: null,
            narrowLayout: false,
            paneFocus: "conversation",
            interaction: null,
            interactionSessionId: null,
            notificationAuthRequests: [],
          },
        });
  // The attach / handoff cards replace any request card (the resolver knows: `attachQueued`).
  return !props.pendingAttachAfterTurn &&
    !props.handoffConfirmOpen &&
    given &&
    "sessionId" in given &&
    given.sessionId === session.id
    ? given
    : null;
}

/**
 * THE exact layout of a full-screen `SessionView` for `props` — the view renders it and the App's
 * key handler scrolls with it (one viewport height per view, so one line is one line).
 */
export function computeSessionViewMetrics(props: SessionViewProps) {
  const { session, columns, rows, composerFocused, composerText, verbose } = props;
  const headerRows = props.headerRows ?? 1;
  // Pane is padded 1 column each side; cards / bars / composer span the inner width.
  const innerWidth = Math.max(24, columns - 2);
  const request = sessionViewRequest(props);
  const card = resolveAgentPreviewCard(request, session.status);
  const interaction = card === "interaction" && request?.kind === "interaction" ? request.interaction : null;

  // Exactly one status card at a time (priority order matches the render below).
  const fixedCardRows = props.pendingAttachAfterTurn
    ? computeActionCardRows(1, ATTACH_CHOICES, innerWidth)
    : props.handoffConfirmOpen
      ? computeActionCardRows(1, HANDOFF_CHOICES, innerWidth)
      : card === "notification-auth"
        ? NOTIFICATION_AUTH_CARD_ROWS
        : card === "waiting"
          ? WAITING_FOR_INPUT_CARD_ROWS
          : card === "quota"
            ? QUOTA_PAUSED_CARD_ROWS
            : 0;

  const showAutocomplete =
    composerFocused && Boolean(props.autocomplete) && (props.autocomplete?.candidates.length ?? 0) > 0;
  const autocompleteRows = showAutocomplete ? computeAgentAutocompleteRows(props.autocomplete!.candidates.length) : 0;
  const lessBarRows = computeConversationLessBarRows({
    promptMode: props.lessPromptMode,
    countPrefix: props.lessCountPrefix,
    statusMessage: props.lessStatusMessage,
    filterPattern: props.lessFilterPattern,
    readerActive: !composerFocused,
  });

  const { composerTextWidth, composerLineCount, maxStreamLines: bodyRows } = computeSessionViewLayout({
    columns,
    rows,
    headerRows,
    composerFocused,
    composerText,
    hasStatusBanner: false,
    extraOverlayRows: fixedCardRows + autocompleteRows + lessBarRows,
  });
  const budget = budgetConversationBody({
    bodyRows,
    plan: props.plan,
    verbose,
    requestShown: Boolean(request) || props.pendingAttachAfterTurn || props.handoffConfirmOpen || card === "quota",
    interaction,
    cardWidth: innerWidth,
    nav: props.cardNav,
  });
  return {
    headerRows,
    innerWidth,
    request,
    card,
    fixedCardRows,
    showAutocomplete,
    autocompleteRows,
    lessBarRows,
    composerTextWidth,
    composerLineCount,
    planVerbose: budget.planVerbose,
    planRows: budget.planRows,
    cardMaxRows: budget.cardMaxRows,
    cardLayout: budget.cardLayout,
    maxStreamLines: budget.viewportRows,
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
  } = props;

  const isBusy = session.status === "working" || session.status === "waiting_for_input";
  const queueMode = isBusy && session.runtimeMode === "protocol";
  const frame = props.spinnerFrame ?? 0;
  const m = computeSessionViewMetrics(props);
  const { innerWidth, request, card, showAutocomplete, composerTextWidth, composerLineCount, maxStreamLines } = m;

  const composerDisplay = buildComposerDisplayLines(
    composerText,
    composerTextWidth,
    COMPOSER_MAX_LINES,
    composerFocused,
  );

  const maxScroll = Math.max(0, lines.length - maxStreamLines);
  const clampedScroll = followMode ? maxScroll : Math.max(0, Math.min(scrollOffset, maxScroll));
  const pct = maxScroll === 0 ? 100 : Math.round((clampedScroll / maxScroll) * 100);

  const st = animatedStatusGlyph(session.status, frame);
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

  const titleLabel = team ? `${team.name} / ${session.name}` : session.title || session.name;
  const titleSuffix = [
    session.role ? `· ${session.role}` : "",
    team && session.title && session.title !== session.name ? `· ${session.title}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const chips = buildSessionHeaderChips(session, {
    contextUsage: props.contextUsage,
    quota: props.sessionQuota,
    verbose,
  });

  const attachLine: StyledSpan[] = [
    { text: `${brailleSpinner(frame)} `, fg: T.working, bold: true },
    ...buildPulseBarSpans(frame, 8, T.working).map((sp) => ({ text: sp.text, fg: sp.fg, bold: sp.bold })),
    { text: "  waiting for the current turn to finish, then attaching tmux", fg: T.ink },
  ];

  const composerHeight = Math.min(COMPOSER_MAX_LINES, Math.max(1, composerLineCount));
  const composerTitle = queueMode ? `Queue → ${session.name}` : `Message ${session.name}`;
  const composerBottom =
    composerDisplay.paragraphCount > 1
      ? `${composerDisplay.paragraphCount} lines`
      : composerDisplay.hiddenAbove > 0
        ? `↑${composerDisplay.hiddenAbove}`
        : undefined;

  return (
    <box flexDirection="column" flexGrow={1} backgroundColor={T.paper}>
      <SessionHeader
        width={columns}
        title={titleLabel}
        titleSuffix={titleSuffix || undefined}
        marker={props.lessFilterPattern ? "&" : undefined}
        status={{
          glyph: st.glyph,
          label:
            session.status === "quota_limited" && session.statusDetail ? session.statusDetail : st.label,
          color: st.color,
        }}
        badge={scrollBadge ? { text: scrollBadge, color: followMode ? T.working : T.muted } : undefined}
        chips={chips}
      />
      <Rule color={T.focus} />

      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1}>
        <ConversationViewport
          lines={lines}
          scrollOffset={clampedScroll}
          maxVisibleLines={maxStreamLines}
          followMode={followMode}
          searchHighlightOn={props.lessSearchHighlightOn}
          matchLineSet={props.lessMatchLineSet}
          activeMatchLine={props.lessActiveMatchLine}
          filterPattern={props.lessFilterPattern}
          emptyText="No messages yet — anything you send appears here."
        />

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
          width={innerWidth}
        />

        <PinnedPlanStrip plan={props.plan} verbose={m.planVerbose} width={innerWidth} />

        {pendingAttachAfterTurn ? (
          <ActionCard title="ATTACH QUEUED" tone="warn" lines={[attachLine]} choices={ATTACH_CHOICES} width={innerWidth} />
        ) : handoffConfirmOpen ? (
          <ActionCard
            title="⚠ WORKING IN STREAM MODE"
            tone="warn"
            lines={["The agent is mid-turn. Opening tmux now would interrupt it."]}
            choices={HANDOFF_CHOICES}
            width={innerWidth}
          />
        ) : card === "notification-auth" && request?.kind === "notification-auth" ? (
          <NotificationAuthCard request={request.request} width={innerWidth} />
        ) : card === "interaction" && request?.kind === "interaction" ? (
          <InteractionCard interaction={request.interaction} width={innerWidth} maxRows={m.cardMaxRows} nav={props.cardNav} />
        ) : card === "waiting" ? (
          <WaitingForInputCard detail={session.statusDetail} width={innerWidth} />
        ) : card === "quota" ? (
          <QuotaPausedCard
            harness={session.harness}
            bucket={props.sessionQuota?.bucket}
            detail={session.statusDetail}
            width={innerWidth}
          />
        ) : null}

        {showAutocomplete ? (
          <AgentAutocompletePopup
            kind={props.autocomplete!.kind}
            candidates={props.autocomplete!.candidates}
            selectedIdx={props.autocomplete!.selectedIdx}
            width={innerWidth}
          />
        ) : null}

        <ComposerFrame title={composerTitle} bottomTitle={composerBottom} focused={composerFocused}>
          <box flexDirection="row" height={composerHeight}>
            <text fg={composerFocused ? T.focus : T.faint} wrapMode="none" width={2} height={1}>
              {composerDisplay.hiddenAbove > 0 ? "↑ " : "› "}
            </text>
            <ComposerTextarea
              value={composerText}
              onChange={(next) => props.onComposerChange?.(next)}
              focused={props.composerInputFocused ?? composerFocused}
              height={composerHeight}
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
