import type { TextareaRenderable } from "@opentui/core";
import type { RefObject } from "react";
import type { AgentSession, BoardThreadSummary } from "../../shared/protocol.js";
import { animatedStatusGlyph } from "../animations.js";
import {
  buildBoardFeedBlocks,
  type ComposerDisplayLines,
  type MentionCandidate,
  MentionAutocompletePopup,
  mentionPopupRows,
  sliceBoardFeedWindow,
} from "../BoardView.js";
import type { StyledSpan } from "../markdown.js";
import { displayWidth, truncateToWidth, wrapTextLines } from "../text-wrap.js";
import { ComposerTextarea } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { ComposerFrame, Rule, SectionLabel } from "../ui/index.js";
import type { LeftRow } from "./left-rows.js";
import { SESSION_HEADER_ROWS } from "./SessionHeader.js";

/** Lines of shared context shown before the `+N more lines` marker. */
export const TEAM_CONTEXT_PREVIEW_LINES = 3;
/** Wrapped goal lines shown at most. */
export const TEAM_GOAL_MAX_LINES = 2;
const COMPOSER_MAX_LINES = 4;

/** Props for the Agents-tab right pane when a team row is selected. */
export interface TeamOverviewPaneProps {
  /** The selected team row. */
  row: Extract<LeftRow, { kind: "team" }>;
  /** All member sessions of the team (status strip). */
  members: AgentSession[];
  /** Terminal width. */
  columns: number;
  /** Left sidebar width (right pane width = columns - leftWidth). */
  leftWidth: number;
  /** Pane height in rows (body between app header and footer). */
  height: number;
  /** The right side of the Agents tab has focus (header hairline turns `T.focus`). */
  focused: boolean;
  /** Team board threads (incl. optimistic pending posts, newest first). */
  peekThreads: BoardThreadSummary[];
  /** Shared animation clock frame. */
  spinnerFrame: number;
  /** Render the team-post composer (board posting available). */
  showComposer: boolean;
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
  /** `@mention` suggestions for the popup. */
  mentionSuggestions: MentionCandidate[];
  /** Highlighted mention suggestion. */
  mentionSelectedIdx: number;
  /** Clock for relative ages (tests). */
  nowMs?: number;
}

function statusGroupRank(s: AgentSession): number {
  if (s.status === "waiting_for_input") return 0;
  if (s.status === "working") return 1;
  return 2;
}

/** Teammate chips ordered needs-you → working → idle (stable by name inside a group). */
export function orderTeammates(members: readonly AgentSession[]): AgentSession[] {
  return [...members].sort((a, b) => statusGroupRank(a) - statusGroupRank(b) || a.name.localeCompare(b.name));
}

/** Fits `glyph name` chips into one row of `width` columns, ending with `+N` when some don't fit. */
export function fitTeammateChips(
  members: readonly AgentSession[],
  width: number,
): { shown: AgentSession[]; hidden: number } {
  const ordered = orderTeammates(members);
  const shown: AgentSession[] = [];
  let used = 0;
  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i]!;
    const chipW = 2 + displayWidth(s.name) + (shown.length > 0 ? 2 : 0);
    const restAfter = ordered.length - i - 1;
    const moreW = restAfter > 0 ? 2 + `+${restAfter}`.length : 0;
    if (used + chipW + moreW > width) break;
    shown.push(s);
    used += chipW;
  }
  return { shown, hidden: ordered.length - shown.length };
}

function SpanRow({ spans }: { spans: StyledSpan[] }) {
  return (
    <text wrapMode="none" height={1} fg={T.ink}>
      {spans.map((sp, i) => (
        <span key={i} fg={sp.fg ?? T.ink} bg={sp.bg}>
          {sp.bold ? <b>{sp.text}</b> : sp.text}
        </span>
      ))}
    </text>
  );
}

/** Team overview: header band, teammate status strip, goal, shared context, board peek, team-post composer. */
export function TeamOverviewPane(props: TeamOverviewPaneProps) {
  const {
    row,
    members,
    columns,
    leftWidth,
    height,
    focused,
    peekThreads,
    spinnerFrame,
    showComposer,
    composerFocused,
    composerDisplay,
    mentionSuggestions,
    mentionSelectedIdx,
  } = props;
  const team = row.team;
  const paneWidth = Math.max(24, columns - leftWidth);
  const inner = Math.max(16, paneWidth - 2);
  const channel = team.boardChannel.replace(/^#/, "");

  // ── Header band (2 rows, like SessionHeader) ──
  const mode = team.templateName ?? "";
  const modeChip = mode ? ` ${mode} ` : "";
  const channelText = `#${channel}`;
  const headLeftBudget = Math.max(4, inner - displayWidth(modeChip) - (modeChip ? 2 : 0));
  const nameText = truncateToWidth(team.name, Math.max(4, headLeftBudget - displayWidth(channelText) - 2));
  const channelShown = truncateToWidth(channelText, Math.max(0, headLeftBudget - displayWidth(nameText) - 2));
  const waiting = members.filter((m) => m.status === "waiting_for_input").length;
  const working = members.filter((m) => m.status === "working").length;
  const meta: StyledSpan[] = [{ text: `${members.length} ${members.length === 1 ? "agent" : "agents"}`, fg: T.muted }];
  if (waiting > 0) meta.push({ text: " · ", fg: T.faint }, { text: `${waiting} need you`, fg: T.warn });
  if (working > 0) meta.push({ text: " · ", fg: T.faint }, { text: `${working} working`, fg: T.muted });
  const where = team.repoRoot ?? team.cwd;
  if (where) meta.push({ text: " · ", fg: T.faint }, { text: where, fg: T.muted });
  const metaFitted = fitSpans(meta, inner);

  // ── Status strip ──
  const strip = fitTeammateChips(members, inner);

  // ── Goal / context ──
  const goalAll = team.task?.trim() ? wrapTextLines(team.task.trim(), inner) : [];
  const goalLines = goalAll.slice(0, TEAM_GOAL_MAX_LINES);
  if (goalAll.length > TEAM_GOAL_MAX_LINES && goalLines.length > 0) {
    goalLines[goalLines.length - 1] = truncateToWidth(`${goalLines[goalLines.length - 1]!} …`, inner);
  }
  const ctxAll = team.context?.trim() ? team.context.replace(/\s+$/, "").split("\n") : [];
  const ctxLines = ctxAll.slice(0, TEAM_CONTEXT_PREVIEW_LINES);
  const ctxMore = ctxAll.length - ctxLines.length;

  // ── Row budget for the board peek ──
  const composerLines = Math.min(COMPOSER_MAX_LINES, Math.max(1, composerDisplay.lines.length));
  const showMentions = showComposer && composerFocused && mentionSuggestions.length > 0;
  const composerRows = showComposer ? composerLines + 2 + (showMentions ? mentionPopupRows(mentionSuggestions.length) : 0) : 0;
  const aboveRows =
    SESSION_HEADER_ROWS +
    1 + // hairline
    1 + // status strip
    1 + // gap
    (goalLines.length > 0 ? 1 + goalLines.length + 1 : 0) +
    (ctxLines.length > 0 ? 1 + ctxLines.length + (ctxMore > 0 ? 1 : 0) + 1 : 0) +
    1; // board label
  const feedRows = Math.max(0, Math.floor(height) - aboveRows - composerRows);
  const feedCw = Math.max(8, inner - 2);
  const blocks = buildBoardFeedBlocks(peekThreads, feedCw, {
    showChannel: false,
    spinnerFrame,
    nowMs: props.nowMs,
    maxBodyRows: 2,
  });
  const feed = sliceBoardFeedWindow(blocks, 0, Math.max(1, feedRows));

  return (
    <box flexDirection="column" flexGrow={1} backgroundColor={T.paper}>
      <box flexDirection="column" height={SESSION_HEADER_ROWS} flexShrink={0} backgroundColor={T.pane} paddingLeft={1} paddingRight={1}>
        <box flexDirection="row" height={1}>
          <text wrapMode="none" height={1} fg={T.ink} flexGrow={1}>
            <b>{nameText}</b>
            {channelShown ? <span fg={T.focus}>{`  ${channelShown}`}</span> : null}
          </text>
          {modeChip ? (
            <text wrapMode="none" height={1} width={displayWidth(modeChip)}>
              <span fg={T.dim} bg={T.selection}>
                {modeChip}
              </span>
            </text>
          ) : null}
        </box>
        <SpanRow spans={metaFitted} />
      </box>
      <Rule color={focused ? T.focus : T.border} />

      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1}>
        <box height={1} flexShrink={0}>
          {members.length === 0 ? (
            <text wrapMode="none" height={1} fg={T.muted}>
              No teammates yet.
            </text>
          ) : (
            <text wrapMode="none" height={1} fg={T.ink}>
              {strip.shown.map((m, i) => {
                const g = animatedStatusGlyph(m.status, spinnerFrame);
                const quiet = m.status === "completed" || m.status === "stopped";
                return (
                  <span key={m.id}>
                    {i > 0 ? "  " : ""}
                    <span fg={g.color}>{g.glyph}</span>
                    <span fg={quiet ? T.dim : T.ink}>{` ${m.name}`}</span>
                  </span>
                );
              })}
              {strip.hidden > 0 ? <span fg={T.muted}>{`  +${strip.hidden}`}</span> : null}
            </text>
          )}
        </box>
        <box height={1} flexShrink={0} />

        {goalLines.length > 0 ? (
          <box flexDirection="column" flexShrink={0}>
            <SectionLabel label="Goal" />
            {goalLines.map((line, i) => (
              <text key={i} wrapMode="none" height={1} fg={T.ink}>
                {truncateToWidth(line, inner)}
              </text>
            ))}
            <box height={1} />
          </box>
        ) : null}

        {ctxLines.length > 0 ? (
          <box flexDirection="column" flexShrink={0}>
            <SectionLabel label="Shared context" />
            {ctxLines.map((line, i) => (
              <text key={i} wrapMode="none" height={1} fg={T.dim}>
                {truncateToWidth(line, inner)}
              </text>
            ))}
            {ctxMore > 0 ? (
              <text wrapMode="none" height={1} fg={T.muted}>
                {`+${ctxMore} more ${ctxMore === 1 ? "line" : "lines"}`}
              </text>
            ) : null}
            <box height={1} />
          </box>
        ) : null}

        <box height={1} flexShrink={0}>
          <SectionLabel label="Team board" count={peekThreads.length} />
        </box>
        <box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
          {peekThreads.length === 0 ? (
            <text wrapMode="none" height={1} fg={T.muted}>
              {truncateToWidth(`No threads in #${channel} yet.`, inner)}
            </text>
          ) : (
            feed.visible.map((blk, vi) => (
              <box key={blk.thread.id} flexDirection="column" flexShrink={0} marginTop={vi > 0 ? 1 : 0}>
                {blk.rows.map((r, ri) => (
                  <box key={ri} height={1} flexDirection="row" paddingLeft={2}>
                    <SpanRow spans={r} />
                  </box>
                ))}
              </box>
            ))
          )}
        </box>

        {showComposer ? (
          <box flexDirection="column" flexShrink={0}>
            {showMentions ? (
              <MentionAutocompletePopup candidates={mentionSuggestions} selectedIdx={mentionSelectedIdx} maxWidth={inner} />
            ) : null}
            <ComposerFrame
              title={truncateToWidth(`Post to #${channel}`, Math.max(4, inner - 6))}
              bottomTitle={
                composerDisplay.paragraphCount > 1
                  ? `${composerDisplay.paragraphCount} lines`
                  : composerDisplay.hiddenAbove > 0
                    ? `↑${composerDisplay.hiddenAbove}`
                    : undefined
              }
              focused={composerFocused}
              height={composerLines + 2}
            >
              <box flexDirection="row" height={composerLines}>
                <text fg={composerFocused ? T.focus : T.faint} wrapMode="none" width={2} height={1}>
                  {composerDisplay.hiddenAbove > 0 ? "↑ " : "› "}
                </text>
                <ComposerTextarea
                  value={props.composerText}
                  onChange={props.onComposerChange}
                  focused={props.composerInputFocused}
                  height={composerLines}
                  accentColor={T.focus}
                  backgroundColor={T.paper}
                  focusedBackgroundColor={T.paper}
                  placeholder={`Post to #${channel}…`}
                  textareaRef={props.composerTextareaRef}
                />
              </box>
            </ComposerFrame>
          </box>
        ) : null}
      </box>
    </box>
  );
}

function fitSpans(spans: StyledSpan[], width: number): StyledSpan[] {
  const out: StyledSpan[] = [];
  let left = Math.max(0, Math.floor(width));
  for (const sp of spans) {
    if (left <= 0) break;
    const w = displayWidth(sp.text);
    if (w <= left) {
      out.push(sp);
      left -= w;
    } else {
      out.push({ ...sp, text: truncateToWidth(sp.text, left) });
      left = 0;
    }
  }
  return out;
}
