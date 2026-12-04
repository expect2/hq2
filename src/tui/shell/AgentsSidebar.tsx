import type { InputRenderable } from "@opentui/core";
import { memo, type RefObject } from "react";
import type { DaemonSnapshot } from "../../shared/protocol.js";
import { animatedStatusGlyph } from "../animations.js";
import { truncateToWidth } from "../text-wrap.js";
import { SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { Rule, Scrollbar } from "../ui/index.js";
import type { LeftRow } from "./left-rows.js";
import {
  agentRowActivity,
  agentRowName,
  agentRowRightTag,
  agentRowSuffix,
  buildSidebarLines,
  computeSidebarWindow,
  layoutAgentRow,
  layoutTeamRow,
  type SidebarLine,
} from "./sidebar-layout.js";
import type { MoveModeState } from "./types.js";

/**
 * Rows above the sidebar list: title / filter row + fleet meta row + hairline. Two header rows match
 * the 2-row `SessionHeader` band of the right pane, so both hairlines sit on the same terminal row.
 */
export const SIDEBAR_HEADER_ROWS = 3;

/** Props for the Agents tab left pane (teams & agents list). */
export interface AgentsSidebarProps {
  /** Pane width in columns, including the 1-col right hairline. */
  leftWidth: number;
  /** Pane height in rows (the whole body between app header and footer). */
  height: number;
  /** Which Agents-tab pane has focus (header hairline + selection rail turn `T.focus`). */
  agentsFocus: "list" | "conversation";
  /** `/` filter prompt is open. */
  filterMode: boolean;
  /** Current filter text (shown even after the prompt closes). */
  filterQuery: string;
  /** Filter input change handler. */
  onFilterChange: (next: string) => void;
  /** Filter input should hold keyboard focus. */
  filterInputFocused: boolean;
  /** Ref to the filter input renderable. */
  filterInputRef: RefObject<InputRenderable | null>;
  /** ALL rows (the sidebar windows them itself). */
  rows: LeftRow[];
  /** Absolute index of the selected row (into `rows`). */
  selectedIdx: number;
  /** Shared animation clock frame. */
  spinnerFrame: number;
  /** Active move-agent mode (moving row gets ↕ marker + destination tag). */
  moveMode: MoveModeState | null;
  /** Harness quota states (quota tags). */
  harnessQuotas: DaemonSnapshot["harnessQuotas"];
  /** Mouse-down on a selectable row (only wired when the app enables mouse). */
  onRowClick?: (rowIdx: number) => void;
  /** Clock for relative ages (tests). Defaults to `Date.now()`. */
  nowMs?: number;
  /**
   * Draw the 1-col right hairline against the preview pane (default). The narrow single-pane layout
   * passes `false`: the list spans the whole width and has no neighbour to separate from.
   */
  hairline?: boolean;
}

interface SidebarMeta {
  teams: number;
  working: number;
  waiting: number;
}

function SidebarHeader(props: {
  width: number;
  focused: boolean;
  filterMode: boolean;
  filterQuery: string;
  onFilterChange: (next: string) => void;
  filterInputFocused: boolean;
  filterInputRef: RefObject<InputRenderable | null>;
  agentCount: number;
  meta: SidebarMeta;
}) {
  const { width, focused, filterMode, filterQuery, meta } = props;
  const inner = Math.max(4, width - 2);
  const filtering = filterMode || Boolean(filterQuery);
  const metaParts: Array<{ text: string; fg: string }> = [];
  if (filtering) {
    metaParts.push({ text: `${props.agentCount} ${props.agentCount === 1 ? "match" : "matches"}`, fg: T.muted });
  } else {
    metaParts.push({ text: `${meta.teams} ${meta.teams === 1 ? "team" : "teams"}`, fg: T.muted });
    if (meta.working > 0) metaParts.push({ text: `${meta.working} working`, fg: T.muted });
    if (meta.waiting > 0) metaParts.push({ text: `${meta.waiting} need you`, fg: T.warn });
  }
  let left = inner;
  const metaRow = (
    <text wrapMode="none" height={1} fg={T.muted}>
      {metaParts.map((p, i) => {
        const sep = i > 0 ? " · " : "";
        const txt = truncateToWidth(p.text, Math.max(0, left - sep.length));
        left -= sep.length + txt.length;
        return txt ? (
          <span key={i}>
            <span fg={T.faint}>{sep}</span>
            <span fg={p.fg}>{txt}</span>
          </span>
        ) : null;
      })}
    </text>
  );
  const titleRow = filtering ? (
    <box height={1} flexDirection="row">
      <text fg={filterMode ? T.focus : T.muted} width={2} height={1} wrapMode="none">
        <b>/</b>
      </text>
      {filterMode ? (
        <box flexGrow={1} height={1}>
          <SingleLineInput
            value={filterQuery}
            onChange={props.onFilterChange}
            focused={props.filterInputFocused}
            accentColor={T.focus}
            backgroundColor={T.pane}
            focusedBackgroundColor={T.pane}
            textColor={T.ink}
            focusedTextColor={T.ink}
            placeholder="filter agents"
            inputRef={props.filterInputRef}
          />
        </box>
      ) : (
        <text fg={T.ink} height={1} wrapMode="none">
          {truncateToWidth(filterQuery, Math.max(1, inner - 2))}
        </text>
      )}
    </box>
  ) : (
    <text wrapMode="none" height={1} fg={focused ? T.ink : T.dim}>
      <b>Agents</b>
      <span fg={T.muted}>{props.agentCount > 0 ? `  ${props.agentCount}` : ""}</span>
    </text>
  );
  return (
    <box flexDirection="column" height={2} paddingLeft={1} paddingRight={1} flexShrink={0}>
      {titleRow}
      {metaRow}
    </box>
  );
}

/** Left pane of the Agents tab: title / filter row, grouped rows (NEEDS YOU, teams, STANDALONE), scrollbar. */
export const AgentsSidebar = memo(function AgentsSidebar(props: AgentsSidebarProps) {
  const { leftWidth, height, agentsFocus, rows, selectedIdx, spinnerFrame, moveMode, harnessQuotas, onRowClick } = props;
  const focused = agentsFocus === "list";
  const edge = props.hairline === false ? 0 : 1;
  const listHeight = Math.max(1, Math.floor(height) - SIDEBAR_HEADER_ROWS);
  const lines = buildSidebarLines(rows);
  const win = computeSidebarWindow(lines, selectedIdx, listHeight);
  const hasScrollbar = win.total > listHeight;
  // pane width − right hairline (if any) − scrollbar column
  const rowWidth = Math.max(8, leftWidth - edge - (hasScrollbar ? 1 : 0));
  // rail(1) + space(1) + content + right pad(1)
  const contentWidth = Math.max(4, rowWidth - 3);
  const agentCount = rows.filter((r) => r.kind === "agent").length;
  const meta: SidebarMeta = {
    teams: rows.filter((r) => r.kind === "team").length,
    working: rows.filter((r) => r.kind === "agent" && r.session.status === "working").length,
    waiting: rows.filter((r) => r.kind === "agent" && r.session.status === "waiting_for_input").length,
  };
  const nowMs = props.nowMs ?? Date.now();

  const renderLine = (line: SidebarLine) => {
    if (line.kind === "spacer") return <box key={line.key} height={1} flexShrink={0} />;
    if (line.kind === "label") {
      return (
        <box key={line.key} height={1} paddingLeft={2} flexShrink={0}>
          <text wrapMode="none" height={1}>
            <span fg={T.dim}>
              <b>{truncateToWidth(line.label, Math.max(1, contentWidth - 4))}</b>
            </span>
            <span fg={line.tone === "warn" ? T.warn : T.muted}>{` ${line.count}`}</span>
          </text>
        </box>
      );
    }
    const row = line.row;
    const isSelected = line.rowIdx === selectedIdx;
    const bg = isSelected ? T.selection : T.pane;
    const rail = isSelected ? "▎" : " ";
    const railColor = focused ? T.focus : T.faint;
    const mouseProps = onRowClick ? { onMouseDown: () => onRowClick(line.rowIdx) } : {};

    if (row.kind === "team") {
      const l = layoutTeamRow(
        {
          name: row.team.name,
          mode: row.team.templateName,
          memberCount: row.memberCount,
          waitingCount: row.waitingCount,
          workingCount: row.workingCount,
        },
        contentWidth,
      );
      return (
        <box key={line.key} height={1} flexShrink={0} backgroundColor={bg} {...mouseProps}>
          <text wrapMode="none" height={1} bg={bg} fg={T.ink}>
            <span fg={railColor}>{`${rail} `}</span>
            <b>{l.name}</b>
            <span fg={T.muted}>{l.mode}</span>
            <span>{l.gap}</span>
            <span fg={T.muted}>{l.members}</span>
            {l.waiting ? <span fg={T.warn}>{l.waiting}</span> : null}
            {l.working ? <span fg={T.muted}>{l.working}</span> : null}
            <span> </span>
          </text>
        </box>
      );
    }

    const s = row.session;
    const isMoving = moveMode?.sessionId === s.id;
    const st = animatedStatusGlyph(s.status, spinnerFrame);
    const tag = agentRowRightTag(row, { moveMode, harnessQuotas, nowMs });
    const l = layoutAgentRow(
      {
        indent: row.indented ? 2 : 0,
        glyph: isMoving ? "↕" : st.glyph,
        name: agentRowName(row),
        suffix: agentRowSuffix(s),
        activity: agentRowActivity(s),
        right: tag.text,
      },
      contentWidth,
    );
    const quiet = s.status === "completed" || s.status === "stopped";
    const nameColor = isMoving ? T.focus : isSelected ? T.ink : quiet ? T.dim : T.ink;
    return (
      <box key={line.key} height={1} flexShrink={0} backgroundColor={bg} {...mouseProps}>
        <text wrapMode="none" height={1} bg={bg} fg={T.ink}>
          <span fg={railColor}>{`${rail} `}</span>
          <span>{l.indent}</span>
          <span fg={isMoving ? T.focus : st.color}>{l.glyph}</span>
          <span> </span>
          <span fg={nameColor}>{isSelected ? <b>{l.name}</b> : l.name}</span>
          <span fg={T.dim}>{l.suffix}</span>
          <span fg={T.muted}>{l.activity}</span>
          <span>{l.gap}</span>
          <span fg={tag.tone === "warn" ? T.warn : T.muted}>{l.right}</span>
          <span> </span>
        </text>
      </box>
    );
  };

  const filterActive = props.filterQuery.trim().length > 0;
  return (
    <box
      flexDirection="column"
      width={leftWidth}
      height={height}
      flexShrink={0}
      backgroundColor={T.pane}
      {...(edge ? { border: ["right"] as const, borderColor: T.border } : {})}
    >
      <SidebarHeader
        width={leftWidth - edge}
        focused={focused}
        filterMode={props.filterMode}
        filterQuery={props.filterQuery}
        onFilterChange={props.onFilterChange}
        filterInputFocused={props.filterInputFocused}
        filterInputRef={props.filterInputRef}
        agentCount={agentCount}
        meta={meta}
      />
      <Rule color={focused ? T.focus : T.border} />
      {rows.length === 0 ? (
        <box flexDirection="column" paddingLeft={2} paddingRight={1} paddingTop={1} height={listHeight} flexShrink={0}>
          <text fg={T.dim} wrapMode="none" height={1}>
            {truncateToWidth(
              filterActive ? `No agents match “${props.filterQuery.trim()}”` : "No agents yet",
              Math.max(4, leftWidth - 4),
            )}
          </text>
          {filterActive ? (
            <text fg={T.muted} wrapMode="none" height={1}>
              {truncateToWidth("Clear the filter to see everyone.", Math.max(4, leftWidth - 4))}
            </text>
          ) : null}
        </box>
      ) : (
        <box flexDirection="row" height={listHeight} flexShrink={0}>
          <box flexDirection="column" width={rowWidth} height={listHeight}>
            {win.lines.map(renderLine)}
          </box>
          {hasScrollbar ? (
            <Scrollbar total={win.total} visible={listHeight} offset={win.start} height={listHeight} />
          ) : null}
        </box>
      )}
    </box>
  );
});
