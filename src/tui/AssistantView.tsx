import type {
  AssistantStateSnapshot,
  HarnessProbeResult,
} from "../shared/protocol.js";
import { animatedStatusGlyph } from "./animations.js";
import { buildComposerDisplayLines } from "./BoardView.js";
import {
  ConversationViewport,
  type ConversationRenderLine,
} from "./ConversationView.js";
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
  composerOpen: boolean;
  composerText: string;
  columns: number;
  rows: number;
  headerRows: number;
}

export function computeAssistantViewportRows(params: {
  rows: number;
  headerRows: number;
  composerOpen: boolean;
  composerLineCount: number;
  hasAuthBanner: boolean;
}): number {
  const bodyRows = Math.max(8, params.rows - params.headerRows - 1);
  const composerReserve = params.composerOpen ? 3 + params.composerLineCount : 0;
  const bannerReserve = params.hasAuthBanner ? 4 : 0;
  return Math.max(4, bodyRows - 4 - composerReserve - bannerReserve);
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
    composerOpen,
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
  const composerDisplay = buildComposerDisplayLines(composerText, composerWidth, 4);
  const maxLines = computeAssistantViewportRows({
    rows,
    headerRows,
    composerOpen,
    composerLineCount: composerDisplay.lines.length,
    hasAuthBanner: Boolean(pendingReq) || Boolean(pendingBug),
  });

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
        emptyText="hq2 Assistant ready — press [Space] or [Enter] to ask about hq2 logs, configure teams/settings, or plan an hq2 change."
      />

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

      {/* Inline Assistant Composer */}
      {composerOpen ? (
        <box
          flexDirection="column"
          backgroundColor={T.elevated}
          border
          borderColor={T.working}
          paddingLeft={1}
          paddingRight={1}
          marginTop={1}
        >
          <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
            <text fg={T.working} wrapMode="none" height={1}>
              <b>Ask hq2 Assistant</b>
              {composerDisplay.paragraphCount > 1 ? (
                <span fg={T.dim}> [{composerDisplay.paragraphCount} lines]</span>
              ) : composerDisplay.hiddenAbove > 0 ? (
                <span fg={T.dim}> [↑{composerDisplay.hiddenAbove}]</span>
              ) : null}
            </text>
            <text fg={T.muted} wrapMode="none" height={1}>
              Enter send · ^E editor · Esc
            </text>
          </box>
          {composerDisplay.lines.map((line, idx) => (
            <text key={idx} fg={T.ink} wrapMode="none" height={1}>
              <span fg={idx === 0 ? T.working : T.muted}>
                {idx === 0 ? (composerDisplay.hiddenAbove > 0 ? "↑ " : "▸ ") : "  "}
              </span>
              {line}
            </text>
          ))}
        </box>
      ) : null}
    </box>
  );
}
