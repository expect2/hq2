import type { TextareaRenderable } from "@opentui/core";
import type { MutableRefObject } from "react";
import type {
  AssistantStateSnapshot,
  ContextUsage,
  HarnessProbeResult,
  PendingInteraction,
  SessionPlanState,
} from "../shared/protocol.js";
import { animatedStatusGlyph } from "./animations.js";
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
  ConversationViewport,
  type ConversationRenderLine,
} from "./ConversationView.js";
import { ComposerTextarea } from "./TextInputBox.js";
import { formatCompactModel, T, truncate } from "./tokens.js";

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
  pendingInteraction?: PendingInteraction | null;
  plan?: SessionPlanState | null;
  contextUsage?: ContextUsage | null;
  autocomplete?: {
    kind: "command" | "file";
    candidates: AgentAutocompleteCandidate[];
    selectedIdx: number;
  } | null;
  columns: number;
  rows: number;
  headerRows: number;
}

export function computeAssistantViewportRows(params: {
  rows: number;
  headerRows: number;
  composerLineCount: number;
  hasAuthBanner: boolean;
  extraOverlayRows?: number;
}): number {
  const bodyRows = Math.max(8, params.rows - params.headerRows - 1);
  // marginTop(1) + border(2) + header(1) + composer lines
  const composerReserve = 4 + Math.max(1, params.composerLineCount);
  // marginTop(1) + border(2) + 2 content lines
  const bannerReserve = params.hasAuthBanner ? 5 : 0;
  // outer border(2) + Assistant header(1) + header marginBottom(1) = 4
  return Math.max(
    4,
    bodyRows - 4 - composerReserve - bannerReserve - (params.extraOverlayRows ?? 0),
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

  const isConfigured = Boolean(
    assistant?.config.harness && assistant.config.enabled !== false,
  );

  // First-time inline setup picker right inside the Assistant tab
  if (!isConfigured) {
    const clampedIdx = Math.max(
      0,
      Math.min(Math.max(0, installedHarnesses.length - 1), setupSelectedIdx),
    );
    return (
      <box
        flexDirection="column"
        flexGrow={1}
        backgroundColor={T.paper}
        border
        borderColor={T.border}
        padding={2}
        justifyContent="center"
        alignItems="center"
      >
        <box
          flexDirection="column"
          backgroundColor={T.elevated}
          border
          borderColor={T.border}
          padding={1}
          width="76%"
        >
          <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
            <text fg={T.ink}>
              <b>Set Up hq2 Assistant</b>
            </text>
            <text fg={T.dim}>[S] full settings</text>
          </box>
          <text fg={T.dim}>
            Choose which installed harness powers your hq2 Assistant. You can change this anytime in [S] Settings.
          </text>
          <box marginTop={1} flexDirection="column">
            <text fg={T.muted}>
              • Manipulates hq2 setup (teams, sessions, Board, plugins, templates, hosts)
            </text>
            <text fg={T.muted}>
              • Full access to hq2 logs, state, and transcripts (~/.hq2/hq2d.log, tui.log, streams/)
            </text>
            <text fg={T.muted}>
              • Can edit hq2 source code only after your explicit authorization
            </text>
          </box>

          <box marginTop={1} flexDirection="column">
            {installedHarnesses.length === 0 ? (
              <text fg={T.warn}>
                No supported harnesses detected on PATH (install claude, agy, codex, or grok).
              </text>
            ) : (
              installedHarnesses.map((h, idx) => {
                const isSel = idx === clampedIdx;
                return (
                  <box
                    key={h.id}
                    flexDirection="row"
                    justifyContent="space-between"
                    backgroundColor={isSel ? T.selection : T.elevated}
                    paddingLeft={1}
                    paddingRight={1}
                    height={1}
                  >
                    <text fg={isSel ? T.ink : T.dim} wrapMode="none" height={1}>
                      {isSel ? "▸ " : "  "}
                      <b>{h.id}</b>
                      <span fg={T.muted}> ({h.name})</span>
                    </text>
                    <text fg={T.muted} wrapMode="none" height={1}>
                      {h.version ? truncate(h.version, 32) : h.binary}
                    </text>
                  </box>
                );
              })
            )}
          </box>

          <box marginTop={1} flexDirection="row" justifyContent="space-between">
            <text fg={T.muted}>↑/↓ choose harness · Enter enable Assistant</text>
            <text fg={T.working}>[Enter] Enable</text>
          </box>
        </box>
      </box>
    );
  }

  const session = assistant!.session;
  const harness = assistant!.config.harness!;
  const modelDisplay = formatCompactModel(
    session?.model ?? assistant!.config.model,
    harness,
  );
  const st = session
    ? animatedStatusGlyph(session.status, spinnerFrame)
    : { glyph: "●", color: T.dim, label: "ready" };
  const grant = assistant!.codeEditGrant;
  const pendingReq = assistant!.pendingCodeEditRequest;
  const pendingBug = assistant!.pendingBugReportRequest;
  const policy = assistant!.config.codeEditPolicy ?? "ask";

  const composerWidth = Math.max(16, columns - 10);
  const composerDisplay = buildComposerDisplayLines(composerText, composerWidth, 4, composerFocused);
  const hasInteractionCard = Boolean(props.pendingInteraction) && !pendingReq && !pendingBug;
  const planRows = computePlanStripRows(props.plan, verbose);
  const interactionRows = hasInteractionCard
    ? computeInteractionCardRows(props.pendingInteraction, columns - 4)
    : 0;
  const autocompleteRows =
    composerFocused && props.autocomplete && props.autocomplete.candidates.length > 0
      ? props.autocomplete.candidates.length + 3
      : 0;
  const maxLines = computeAssistantViewportRows({
    rows,
    headerRows,
    composerLineCount: composerDisplay.lines.length,
    hasAuthBanner: Boolean(pendingReq) || Boolean(pendingBug),
    extraOverlayRows: planRows + interactionRows + autocompleteRows,
  });
  const ctxBadge = formatContextUsageBadge(props.contextUsage);

  const codeEditBadge =
    policy === "read-only"
      ? { text: "code edits: read-only", color: T.muted }
      : grant
        ? { text: `code edits: AUTHORIZED (${grant.scope}) [g revoke]`, color: T.warn }
        : { text: "code edits: locked [g]", color: T.dim };

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      backgroundColor={T.paper}
      border
      borderColor={pendingReq || pendingBug ? T.warn : T.border}
      paddingLeft={1}
      paddingRight={1}
    >
      {/* Assistant Header */}
      <box flexDirection="row" justifyContent="space-between" height={1} marginBottom={1}>
        <text fg={T.ink} wrapMode="none" height={1}>
          <b>hq2 Assistant</b>{" "}
          <span fg={T.dim}>
            · {harness}
            {modelDisplay ? ` (${modelDisplay})` : ""}
          </span>{" "}
          <span fg={codeEditBadge.color}>· {codeEditBadge.text}</span>
          {verbose ? <span fg={T.dim}> · verbose</span> : null}
          {ctxBadge ? <span fg={ctxBadge.color}> · {ctxBadge.text}</span> : null}
        </text>
        <text fg={st.color} wrapMode="none" height={1}>
          {st.glyph} {st.label}
          {followMode ? " · FOLLOW" : ""}
        </text>
      </box>

      {/* Main Conversation Stream */}
      <ConversationViewport
        lines={lines}
        scrollOffset={scrollOffset}
        maxVisibleLines={maxLines}
        followMode={followMode}
        emptyText="hq2 Assistant ready — ask about hq2 logs, configure teams/settings, file a bug report, or plan an hq2 change."
      />

      {/* Pinned Live Plan Progress Strip */}
      <PinnedPlanStrip plan={props.plan} verbose={verbose} width={Math.max(24, columns - 4)} />

      {/* Explicit Code-Edit Authorization Banner */}
      {pendingReq ? (
        <box
          flexDirection="column"
          backgroundColor={T.elevated}
          border
          borderColor={T.warn}
          paddingLeft={1}
          paddingRight={1}
          marginTop={1}
        >
          <text fg={T.warn} wrapMode="none" height={1}>
            <b>⚠ CODE EDIT AUTHORIZATION REQUESTED</b>{" "}
            <span fg={T.ink}>{truncate(pendingReq.reason, Math.max(24, columns - 46))}</span>
          </text>
          <text fg={T.dim} wrapMode="none" height={1}>
            Repo: {truncate(pendingReq.sourceRepoPath, Math.max(20, columns - 64))} —{" "}
            <span fg={T.working}>[y] Approve once</span> ·{" "}
            <span fg={T.warn}>[a] Approve for session</span> ·{" "}
            <span fg={T.danger}>[n/Esc] Deny</span>
          </text>
        </box>
      ) : null}

      {/* Explicit Bug-Report Review Banner */}
      {pendingBug ? (
        <box
          flexDirection="column"
          backgroundColor={T.elevated}
          border
          borderColor={T.warn}
          paddingLeft={1}
          paddingRight={1}
          marginTop={1}
        >
          <text fg={T.warn} wrapMode="none" height={1}>
            <b>⚠ BUG REPORT READY → github.com/{pendingBug.repo}</b>{" "}
            <span fg={T.ink}>"{truncate(pendingBug.title, Math.max(20, columns - 56))}"</span>
          </text>
          <text fg={T.dim} wrapMode="none" height={1}>
            Redacted draft: {truncate(pendingBug.filePath, Math.max(18, columns - 68))} —{" "}
            <span fg={T.working}>[y] Submit to GitHub</span> ·{" "}
            <span fg={T.ink}>[e] View/Edit</span> ·{" "}
            <span fg={T.danger}>[n/Esc] Cancel</span>
          </text>
        </box>
      ) : null}

      {/* Structured ACP / Codex / Claude Permission or Question Card */}
      {hasInteractionCard ? (
        <InteractionCard interaction={props.pendingInteraction} width={Math.max(24, columns - 4)} />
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

      {/* Always-Open Inline Assistant Composer */}
      <box
        flexDirection="column"
        backgroundColor={composerFocused ? T.elevated : T.pane}
        border
        borderColor={composerFocused ? T.warn : T.border}
        paddingLeft={1}
        paddingRight={1}
        marginTop={1}
      >
        <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
          <text fg={composerFocused ? T.warn : T.dim} wrapMode="none" height={1}>
            <b>Ask hq2 Assistant</b>
            {composerDisplay.paragraphCount > 1 ? (
              <span fg={T.dim}> [{composerDisplay.paragraphCount} lines]</span>
            ) : composerDisplay.hiddenAbove > 0 ? (
              <span fg={T.dim}> [↑{composerDisplay.hiddenAbove}]</span>
            ) : null}
          </text>
          <text fg={T.muted} wrapMode="none" height={1}>
            {composerFocused
              ? "Enter send · ^E editor · Esc hotkeys"
              : "Hotkeys · Space type · g auth · N new"}
          </text>
        </box>
        <box flexDirection="row" height={Math.min(4, Math.max(1, composerDisplay.lines.length))}>
          <text
            fg={composerFocused ? T.warn : T.muted}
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
            accentColor={T.warn}
            placeholder={
              composerFocused
                ? "Ask about hq2 logs, setup, or changes…"
                : "Ask about hq2 logs, setup, or changes… (press Space to focus)"
            }
            textareaRef={props.composerTextareaRef}
          />
        </box>
      </box>
    </box>
  );
}
