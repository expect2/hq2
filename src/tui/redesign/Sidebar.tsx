import { memo } from "react";
import type { AgentSession, DaemonSnapshot, Team } from "../../shared/protocol.js";
import type { GroupChat } from "../../shared/workspace.js";
import { statusGlyph, T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import { Hq2CompactBadge } from "../wordmark.js";
import type { WorkspaceNavTarget } from "./model.js";
import { nativeScrollbarOptions } from "./native-list.js";

export type SidebarItem =
  | { kind: "activity"; label: string; awaiting: number; unread: number }
  | { kind: "assistant"; label: string; awaiting: number }
  | { kind: "team"; team: Team; awaiting: number; unread: number; typing?: boolean }
  | { kind: "group"; group: GroupChat; awaiting: number; unread: number; typing?: boolean }
  | { kind: "standalone"; session: AgentSession; awaiting: number }
  | { kind: "settings"; label: string };

export interface SidebarProps {
  width: number;
  height: number;
  focused: boolean;
  items: readonly SidebarItem[];
  selectedIndex: number;
  activeTarget: WorkspaceNavTarget;
  snapshot: DaemonSnapshot;
  onSelect: (item: SidebarItem, index: number) => void;
}

function isTargetMatch(item: SidebarItem, target: WorkspaceNavTarget): boolean {
  const base = target.kind === "session" ? target.returnTo : target;
  if (item.kind === "activity" && base.kind === "activity") return true;
  if (item.kind === "assistant" && base.kind === "assistant") return true;
  if (item.kind === "team" && base.kind === "team" && item.team.id === base.teamId) return true;
  if (item.kind === "group" && base.kind === "group" && item.group.id === base.groupId) return true;
  if (item.kind === "standalone" && base.kind === "standalone" && item.session.id === base.sessionId) {
    return true;
  }
  return false;
}

/**
 * Fixed-order left sidebar (spec §3.1):
 * Activity -> hq2 -> TEAMS -> GROUPS (only when present) -> STANDALONE -> Settings + machine status.
 * Never reorders under the user; zero blue/tinted backgrounds.
 */
export const Sidebar = memo(function Sidebar({
  width,
  height,
  focused,
  items,
  selectedIndex,
  activeTarget,
  snapshot,
  onSelect,
}: SidebarProps) {
  const innerW = Math.max(12, width - 2);
  const teams = items.filter((i) => i.kind === "team");
  const groups = items.filter((i) => i.kind === "group");
  const standalone = items.filter((i) => i.kind === "standalone");
  const activityItem = items.find((i) => i.kind === "activity");
  const assistantItem = items.find((i) => i.kind === "assistant");
  const settingsItem = items.find((i) => i.kind === "settings");

  const liveAgents = snapshot.sessions.filter(
    (s) => s.kind !== "assistant" && s.desiredState === "running" && s.status !== "stopped",
  ).length;
  const connectedHosts = snapshot.hosts.filter((h) => h.status === "connected").length;
  const hostCount = Math.max(1, connectedHosts);
  const fullMachineLine = `${hostCount} ${hostCount === 1 ? "machine" : "machines"} · ${liveAgents} live`;
  const compactMachineLine = `${hostCount} ${hostCount === 1 ? "host" : "hosts"} · ${liveAgents} live`;
  const machineLine = fullMachineLine.length + 2 <= innerW ? fullMachineLine : compactMachineLine;

  const renderRow = (item: SidebarItem) => {
    const idx = items.indexOf(item);
    const isActive = isTargetMatch(item, activeTarget);
    const isCursor = focused && idx === selectedIndex;
    const bg = isCursor || isActive ? T.selection : T.pane;
    const marker = isCursor ? "▸" : isActive ? "▎" : " ";
    const markerColor = isCursor || isActive ? T.focus : T.faint;

    let leftText = "";
    let leftColor = isActive || isCursor ? T.ink : T.dim;
    let leftBold = isActive || isCursor;
    let dotText = "";
    let dotColor = T.muted;
    let rightBadge = "";
    let rightColor = T.muted;

    if (item.kind === "activity") {
      leftText = "Activity";
      // Show one clean badge: awaiting count takes priority over unread count (review 469 #7)
      if (item.awaiting > 0) {
        rightBadge = `▲${item.awaiting}`;
        rightColor = T.warn;
      } else if (item.unread > 0) {
        rightBadge = String(item.unread);
      }
    } else if (item.kind === "assistant") {
      leftText = "hq2";
      if (item.awaiting > 0) {
        rightBadge = `▲${item.awaiting}`;
        rightColor = T.warn;
      }
    } else if (item.kind === "team") {
      leftText = `#${item.team.name}`;
      if (item.unread > 0 || item.awaiting > 0) {
        leftColor = T.ink;
        leftBold = true;
      }
      if (item.awaiting > 0) {
        rightBadge = `▲${item.awaiting}`;
        rightColor = T.warn;
      } else if (item.unread > 0) {
        rightBadge = String(item.unread);
      } else if (item.typing) {
        rightBadge = "●";
        rightColor = T.working;
      }
    } else if (item.kind === "group") {
      leftText = item.group.name;
      if (item.unread > 0 || item.awaiting > 0) {
        leftColor = T.ink;
        leftBold = true;
      }
      if (item.awaiting > 0) {
        rightBadge = `▲${item.awaiting}`;
        rightColor = T.warn;
      } else if (item.unread > 0) {
        rightBadge = String(item.unread);
      } else if (item.typing) {
        rightBadge = "●";
        rightColor = T.working;
      }
    } else if (item.kind === "standalone") {
      const g = statusGlyph(item.session.status);
      dotText = item.awaiting > 0 ? "▲ " : `${g.glyph} `;
      dotColor = item.awaiting > 0 ? T.warn : g.color;
      // Match the conversation header name cleanly (review 469 #7)
      leftText = item.session.name;
      if (item.awaiting > 0) {
        rightBadge = `▲${item.awaiting}`;
        rightColor = T.warn;
      }
    } else if (item.kind === "settings") {
      leftText = "Settings";
      leftColor = isCursor ? T.ink : T.muted;
    }

    const badgeW = rightBadge ? rightBadge.length + 1 : 0;
    const availW = Math.max(4, innerW - 2 - dotText.length - badgeW);
    const labelStr = truncateToWidth(leftText, availW);

    return (
      <box
        key={`sb-${idx}-${item.kind}`}
        height={1}
        width={width}
        backgroundColor={bg}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="row"
        justifyContent="space-between"
        onMouseDown={() => onSelect(item, idx)}
      >
        <text>
          <span fg={markerColor}>{marker} </span>
          {dotText ? <span fg={dotColor}>{dotText}</span> : null}
          <span fg={leftColor}>{leftBold ? <b>{labelStr}</b> : labelStr}</span>
        </text>
        {rightBadge ? <text fg={rightColor}>{rightBadge}</text> : null}
      </box>
    );
  };

  return (
    <box
      flexDirection="column"
      width={width}
      height={height}
      backgroundColor={T.pane}
      justifyContent="space-between"
    >
      {/* Retrofuture hq2 compact badge (`hq` + inverted `2` + 4-colour trail) + optional PREVIEW */}
      <box
        height={2}
        flexShrink={0}
        paddingLeft={2}
        paddingTop={1}
        flexDirection="row"
        backgroundColor={T.pane}
      >
        <Hq2CompactBadge ground={T.pane} />
        {snapshot.previewMode ? <text fg={T.warn}>  PREVIEW</text> : null}
      </box>

      <scrollbox
        focused={focused}
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        width={width}
        backgroundColor={T.pane}
        viewportCulling={true}
        verticalScrollbarOptions={nativeScrollbarOptions(T.pane)}
      >
        <box flexDirection="column">
          {activityItem ? renderRow(activityItem) : null}
          {assistantItem ? renderRow(assistantItem) : null}

          {teams.length > 0 ? (
            <>
              <box height={1} marginTop={1} paddingLeft={2}>
                <text fg={T.muted}>TEAMS</text>
              </box>
              {teams.map((t) => renderRow(t))}
            </>
          ) : null}

          {groups.length > 0 ? (
            <>
              <box height={1} marginTop={1} paddingLeft={2}>
                <text fg={T.muted}>GROUPS</text>
              </box>
              {groups.map((g) => renderRow(g))}
            </>
          ) : null}

          {standalone.length > 0 ? (
            <>
              <box height={1} marginTop={1} paddingLeft={2}>
                <text fg={T.muted}>STANDALONE</text>
              </box>
              {standalone.map((s) => renderRow(s))}
            </>
          ) : null}
        </box>
      </scrollbox>

      {/* Quiet bottom utility block */}
      <box flexDirection="column" flexShrink={0} backgroundColor={T.pane}>
        {settingsItem ? renderRow(settingsItem) : null}
        <box height={1} paddingLeft={2} paddingRight={1}>
          <text>
            <span fg={liveAgents > 0 ? T.working : T.faint}>● </span>
            <span fg={T.muted}>{truncateToWidth(machineLine, Math.max(8, innerW - 3))}</span>
          </text>
        </box>
      </box>
    </box>
  );
});
