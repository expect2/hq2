import type { TextareaRenderable } from "@opentui/core";
import type { MutableRefObject } from "react";
import type {
  AssistantStateSnapshot,
  ContextUsage,
  HarnessProbeResult,
  SessionPlanState,
} from "../shared/protocol.js";
import { animatedStatusGlyph } from "./animations.js";
import { buildComposerDisplayLines } from "./BoardView.js";
import {
  AgentAutocompletePopup,
  computeAgentAutocompleteRows,
  budgetConversationBody,
  formatContextUsageBadge,
  InteractionCard,
  type InteractionCardNav,
  PinnedPlanStrip,
  type AgentAutocompleteCandidate,
} from "./ConversationOverlays.js";
import { ConversationViewport, type ConversationRenderLine } from "./ConversationView.js";
import { type ActiveRequest, resolveDisplayedRequest } from "./shell/active-request.js";
import { ActionCard, type CardChoice, computeActionCardRows } from "./shell/SessionCards.js";
import { SESSION_HEADER_ROWS, SessionHeader, type SessionHeaderChip } from "./shell/SessionHeader.js";
import { truncateToWidth } from "./text-wrap.js";
import { ComposerTextarea } from "./TextInputBox.js";
import { formatCompactModel, T } from "./tokens.js";
import { Card, ComposerFrame, EmptyState, KeyHints, Rule } from "./ui/index.js";

export interface AssistantViewProps {
  assistant?: AssistantStateSnapshot;
  installedHarnesses: HarnessProbeResult[];
  setupSelectedIdx: number;
  lines: ConversationRenderLine[];
  scrollOffset: number;
  followMode: boolean;
  verbose: boolean;
  spinnerFrame: number;
  composerFocused: boolean;
  composerInputFocused?: boolean;
  composerText: string;
  onComposerChange?: (next: string) => void;
  composerTextareaRef?: MutableRefObject<TextareaRenderable | null>;
  /**
   * The displayed request (`resolveDisplayedRequest` in `shell/active-request.ts`) — the ONLY source
   * of the code-edit / bug-report / interaction card drawn here (one at a time, in the resolver's
   * priority), so it is exactly what keys answer. Omit it (standalone use) to derive it from
   * `assistant` with the same resolver.
   */
  request?: ActiveRequest | null;
  plan?: SessionPlanState | null;
  contextUsage?: ContextUsage | null;
  autocomplete?: {
    kind: "command" | "file";
    candidates: AgentAutocompleteCandidate[];
    selectedIdx: number;
  } | null;
  /** Keyboard navigation of the interaction card (highlighted option / detail scroll). */
  cardNav?: InteractionCardNav;
  columns: number;
  rows: number;
  headerRows: number;
}

/** Rows of the app footer (global hint strip) below the view. */
const APP_FOOTER_ROWS = 1;
const COMPOSER_MAX_LINES = 4;
/** Rows above the Assistant viewport: the 2-row `SessionHeader` + its hairline. */
export const ASSISTANT_VIEW_HEADER_ROWS = SESSION_HEADER_ROWS + 1;

/** Exact rows of the code-edit / bug-report authorization cards (border 2 + 2 lines + choices 1). */
export const ASSISTANT_AUTH_CARD_ROWS = 5;

const CODE_EDIT_CHOICES: CardChoice[] = [
  { key: "y", label: "Approve once", tone: "working" },
  { key: "a", label: "Approve for session", tone: "warn" },
  { key: "n", label: "Deny", tone: "danger" },
];

const BUG_REPORT_CHOICES: CardChoice[] = [
  { key: "y", label: "Submit to GitHub", tone: "working" },
  { key: "e", label: "View/Edit", tone: "neutral" },
  { key: "n", label: "Cancel", tone: "danger" },
];

/**
 * Exact conversation viewport height of the configured Assistant view:
 * `rows = headerRows + ASSISTANT_VIEW_HEADER_ROWS + viewport + overlays + auth card + composer + footer`.
 */
export function computeAssistantViewportRows(params: {
  rows: number;
  headerRows: number;
  composerLineCount: number;
  hasAuthBanner: boolean;
  extraOverlayRows?: number;
  /** Exact auth card rows when `hasAuthBanner` (default `ASSISTANT_AUTH_CARD_ROWS`). */
  authBannerRows?: number;
}): number {
  const composerRows = Math.min(COMPOSER_MAX_LINES, Math.max(1, params.composerLineCount)) + 2;
  const bannerRows = params.hasAuthBanner ? (params.authBannerRows ?? ASSISTANT_AUTH_CARD_ROWS) : 0;
  return Math.max(
    1,
    params.rows -
      params.headerRows -
      APP_FOOTER_ROWS -
      ASSISTANT_VIEW_HEADER_ROWS -
      composerRows -
      bannerRows -
      (params.extraOverlayRows ?? 0),
  );
}

/** The request the configured Assistant view draws (resolved exactly as it renders it). */
function assistantViewRequest(props: AssistantViewProps, configured: boolean): ActiveRequest | null {
  const assistant = props.assistant;
  // `request` omitted (standalone use) → derive it with the SAME pure resolver the App uses.
  return props.request !== undefined
    ? props.request
    : resolveDisplayedRequest({
        activeTab: "assistant",
        assistant: {
          configured,
          session: assistant?.session,
          codeEdit: assistant?.pendingCodeEditRequest,
          bugReport: assistant?.pendingBugReportRequest,
          interaction: null,
          interactionSessionId: null,
        },
      });
}

/**
 * THE exact layout of the configured `AssistantView` for `props` — the view renders it and the
 * App's key handler scrolls with it (one viewport height per view).
 */
export function computeAssistantViewMetrics(props: AssistantViewProps) {
  const { assistant, columns, rows, headerRows, composerFocused, composerText, verbose } = props;
  const configured = Boolean(assistant?.config.harness && assistant.config.enabled !== false);
  const innerWidth = Math.max(24, columns - 2);
  const req = assistantViewRequest(props, configured);
  const pendingReq = req?.kind === "assistant-code-edit" ? req.request : null;
  const pendingBug = req?.kind === "assistant-bug-report" ? req.request : null;
  const pendingInteraction = req?.kind === "interaction" && req.scope === "assistant" ? req.interaction : null;
  const composerDisplay = buildComposerDisplayLines(
    composerText,
    Math.max(16, columns - 10),
    COMPOSER_MAX_LINES,
    composerFocused,
  );
  const composerLineCount = Math.min(COMPOSER_MAX_LINES, Math.max(1, composerDisplay.lines.length));
  const showAutocomplete =
    composerFocused && Boolean(props.autocomplete) && (props.autocomplete?.candidates.length ?? 0) > 0;
  const autocompleteRows = showAutocomplete ? computeAgentAutocompleteRows(props.autocomplete!.candidates.length) : 0;
  const authRows =
    (pendingReq ? computeActionCardRows(2, CODE_EDIT_CHOICES, innerWidth) : 0) +
    (pendingBug ? computeActionCardRows(2, BUG_REPORT_CHOICES, innerWidth) : 0);
  const bodyRows = computeAssistantViewportRows({
    rows,
    headerRows,
    composerLineCount,
    hasAuthBanner: authRows > 0,
    authBannerRows: authRows,
    extraOverlayRows: autocompleteRows,
  });
  const budget = budgetConversationBody({
    bodyRows,
    plan: props.plan,
    verbose,
    requestShown: Boolean(req),
    interaction: pendingInteraction,
    cardWidth: innerWidth,
    nav: props.cardNav,
  });
  return {
    configured,
    innerWidth,
    pendingReq,
    pendingBug,
    pendingInteraction,
    composerDisplay,
    composerLineCount,
    showAutocomplete,
    planVerbose: budget.planVerbose,
    cardMaxRows: budget.cardMaxRows,
    cardLayout: budget.cardLayout,
    maxLines: budget.viewportRows,
  };
}

function AssistantSetup(props: {
  installedHarnesses: HarnessProbeResult[];
  setupSelectedIdx: number;
  columns: number;
}) {
  const { installedHarnesses, setupSelectedIdx, columns } = props;
  const cardWidth = Math.max(40, Math.min(84, columns - 8));
  const inner = cardWidth - 4;
  const clampedIdx = Math.max(0, Math.min(Math.max(0, installedHarnesses.length - 1), setupSelectedIdx));

  if (installedHarnesses.length === 0) {
    return (
      <box flexDirection="column" flexGrow={1} backgroundColor={T.paper}>
        <EmptyState
          title="Set Up hq2 Assistant"
          hints={[
            "No supported harnesses detected on PATH.",
            "Install claude, agy, codex, or grok, then reopen this tab.",
          ]}
          keyHints={[{ key: "S", label: "settings" }]}
          width={columns}
        />
      </box>
    );
  }

  const bullets = [
    "Manipulates hq2 setup (teams, sessions, Board, plugins, templates, hosts)",
    "Full access to hq2 logs, state, and transcripts (~/.hq2/hq2d.log, tui.log, streams/)",
    "Can edit hq2 source code only after your explicit authorization",
  ];

  return (
    <box flexDirection="column" flexGrow={1} backgroundColor={T.paper} justifyContent="center" alignItems="center">
      <Card title="Set Up hq2 Assistant" width={cardWidth}>
        <text fg={T.dim} wrapMode="none" height={1}>
          {truncateToWidth("Choose which installed harness powers your hq2 Assistant.", inner)}
        </text>
        <box height={1} />
        {bullets.map((b, i) => (
          <text key={i} fg={T.muted} wrapMode="none" height={1}>
            {truncateToWidth(`• ${b}`, inner)}
          </text>
        ))}
        <box height={1} />
        {installedHarnesses.map((h, idx) => {
          const isSel = idx === clampedIdx;
          const right = h.version ? truncateToWidth(h.version, 28) : h.binary;
          const leftW = Math.max(4, inner - right.length - 1);
          return (
            <box key={h.id} flexDirection="row" backgroundColor={isSel ? T.selection : T.elevated} height={1}>
              <text fg={isSel ? T.ink : T.dim} wrapMode="none" height={1} width={leftW}>
                <span fg={isSel ? T.focus : T.faint}>{isSel ? "▸ " : "  "}</span>
                <b>{h.id}</b>
                <span fg={T.muted}>{truncateToWidth(` (${h.name})`, Math.max(0, leftW - h.id.length - 2))}</span>
              </text>
              <text fg={T.muted} wrapMode="none" height={1} width={right.length + 1}>
                {` ${right}`}
              </text>
            </box>
          );
        })}
        <box height={1} />
        <KeyHints
          hints={[
            { key: "↑↓", label: "choose", priority: 2 },
            { key: "↵", label: "enable Assistant", priority: 3 },
            { key: "S", label: "full settings", priority: 1 },
          ]}
          width={inner}
        />
      </Card>
    </box>
  );
}

export function AssistantView(props: AssistantViewProps) {
  const {
    assistant,
    installedHarnesses,
    setupSelectedIdx,
    lines,
    scrollOffset,
    followMode,
    verbose,
    spinnerFrame,
    composerFocused,
    composerText,
    columns,
    rows,
    headerRows,
  } = props;

  const isConfigured = Boolean(assistant?.config.harness && assistant.config.enabled !== false);

  if (!isConfigured) {
    return (
      <AssistantSetup installedHarnesses={installedHarnesses} setupSelectedIdx={setupSelectedIdx} columns={columns} />
    );
  }

  const m = computeAssistantViewMetrics(props);
  const { innerWidth, pendingReq, pendingBug, pendingInteraction, composerDisplay, composerLineCount, showAutocomplete, maxLines } = m;
  const session = assistant!.session;
  const harness = assistant!.config.harness!;
  const modelDisplay = formatCompactModel(session?.model ?? assistant!.config.model, harness);
  const st = session
    ? animatedStatusGlyph(session.status, spinnerFrame)
    : { glyph: "●", color: T.dim, label: "ready" };
  const grant = assistant!.codeEditGrant;
  const policy = assistant!.config.codeEditPolicy ?? "ask";
  const hasInteractionCard = Boolean(pendingInteraction);
  const queueMode =
    session?.runtimeMode === "protocol" && (session.status === "working" || session.status === "waiting_for_input");
  const composerTitle = queueMode ? "Queue → hq2 Assistant" : "Message hq2 Assistant";

  const maxScroll = Math.max(0, lines.length - maxLines);
  const clampedScroll = followMode ? maxScroll : Math.max(0, Math.min(scrollOffset, maxScroll));

  const ctxBadge = formatContextUsageBadge(props.contextUsage);
  const chips: SessionHeaderChip[] = [];
  if (modelDisplay) chips.push({ text: modelDisplay, priority: 60 });
  if (modelDisplay !== harness) chips.push({ text: harness, priority: 50 });
  chips.push(
    policy === "read-only"
      ? { text: "code edits: read-only", priority: 70 }
      : grant
        ? { text: `code edits: authorized (${grant.scope})`, color: T.warn, priority: 90 }
        : { text: "code edits: locked", priority: 70 },
  );
  if (ctxBadge) chips.push({ text: ctxBadge.text, color: ctxBadge.color, priority: 80 });
  if (verbose) chips.push({ text: "verbose", color: T.dim, priority: 20 });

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
        title="hq2 Assistant"
        status={st}
        badge={followMode && lines.length > 0 ? { text: "FOLLOW", color: T.working } : undefined}
        chips={chips}
      />
      <Rule color={T.focus} />

      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1}>
        <ConversationViewport
          lines={lines}
          scrollOffset={clampedScroll}
          maxVisibleLines={maxLines}
          followMode={followMode}
          emptyText="hq2 Assistant ready — ask about logs, teams, settings, bug reports or hq2 changes."
        />

        <PinnedPlanStrip plan={props.plan} verbose={m.planVerbose} width={innerWidth} />

        {pendingReq ? (
          <ActionCard
            title="⚠ CODE EDIT AUTHORIZATION REQUESTED"
            tone="warn"
            lines={[
              pendingReq.reason,
              [
                { text: "Repo ", fg: T.muted },
                { text: pendingReq.sourceRepoPath, fg: T.dim },
              ],
            ]}
            choices={CODE_EDIT_CHOICES}
            width={innerWidth}
          />
        ) : null}

        {pendingBug ? (
          <ActionCard
            title={`⚠ BUG REPORT READY → github.com/${pendingBug.repo}`}
            tone="warn"
            lines={[
              `"${pendingBug.title}"`,
              [
                { text: "Redacted draft ", fg: T.muted },
                { text: pendingBug.filePath, fg: T.dim },
              ],
            ]}
            choices={BUG_REPORT_CHOICES}
            width={innerWidth}
          />
        ) : null}

        {hasInteractionCard ? (
          <InteractionCard interaction={pendingInteraction} width={innerWidth} maxRows={m.cardMaxRows} nav={props.cardNav} />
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
          <box flexDirection="row" height={composerLineCount}>
            <text fg={composerFocused ? T.focus : T.faint} wrapMode="none" width={2} height={1}>
              {composerDisplay.hiddenAbove > 0 ? "↑ " : "› "}
            </text>
            <ComposerTextarea
              value={composerText}
              onChange={(next) => props.onComposerChange?.(next)}
              focused={props.composerInputFocused ?? composerFocused}
              height={composerLineCount}
              accentColor={T.focus}
              backgroundColor={T.paper}
              focusedBackgroundColor={T.paper}
              placeholder="Ask about hq2 logs, setup, or changes…"
              textareaRef={props.composerTextareaRef}
            />
          </box>
        </ComposerFrame>
      </box>
    </box>
  );
}
