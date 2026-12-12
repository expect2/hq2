import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, useEffect, useRef, type ReactNode } from "react";
import type {
  AgentSession,
  DaemonSnapshot,
  PendingInteraction,
  PendingWorkCleanupRequest,
  Team,
} from "../../shared/protocol.js";
import type { GroupChat } from "../../shared/workspace.js";
import { T } from "../tokens.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { Hq2CompactBadge } from "../wordmark.js";
import type { WorkspaceNavTarget } from "./model.js";
import type { AgentStateTone } from "./nav-model.js";
import { nativeScrollbarOptions } from "./native-list.js";

export interface SidebarAgentState {
  word: string;
  tone: AgentStateTone;
}

export type SidebarItem =
  | { kind: "activity"; label: string; awaiting: number; unread: number }
  | { kind: "assistant"; label: string; awaiting: number; typing?: boolean }
  | { kind: "team"; team: Team; awaiting: number; unread: number; typing?: boolean }
  /** A member of the team listed just above it. */
  | { kind: "agent"; session: AgentSession; teamId: string; awaiting: number; requests?: PendingInteraction[]; state: SidebarAgentState }
  /** Collapsible "Helpers (N)" heading under a team's persistent members. */
  | { kind: "team-helpers-header"; teamId: string; count: number; collapsed: boolean; awaiting: number }
  /** An active (or pending-cleanup) team helper nested under its team's Helpers (N) heading. */
  | {
      kind: "helper";
      session: AgentSession;
      teamId: string;
      title: string;
      awaiting: number;
      requests?: PendingInteraction[];
      cleanupRequest?: PendingWorkCleanupRequest;
      state: SidebarAgentState;
    }
  | { kind: "group"; group: GroupChat; awaiting: number; unread: number; typing?: boolean }
  | { kind: "standalone"; session: AgentSession; awaiting: number; requests?: PendingInteraction[]; activeWorks?: number; state?: SidebarAgentState }
  | { kind: "settings"; label: string };

export interface SidebarProps {
  width: number;
  height: number;
  focused: boolean;
  items: readonly SidebarItem[];
  selectedIndex: number;
  activeTarget: WorkspaceNavTarget;
  snapshot: DaemonSnapshot;
  onReviewPermission?: (sessionId: string, interaction: PendingInteraction) => void;
  onReviewWorkCleanup?: (request: PendingWorkCleanupRequest) => void;
  onSelect: (item: SidebarItem, index: number) => void;
}

/** True for the one row that stands for what the right side is showing. */
export function sidebarItemMatchesTarget(item: SidebarItem, target: WorkspaceNavTarget): boolean {
  if (target.kind === "session") {
    // An agent's or helper's own view lights its own row, not its team's.
    if (item.kind === "agent" || item.kind === "standalone" || item.kind === "helper") {
      return item.session.id === target.sessionId;
    }
    return false;
  }
  if (item.kind === "activity") return target.kind === "activity";
  if (item.kind === "assistant") return target.kind === "assistant";
  if (item.kind === "team") return target.kind === "team" && item.team.id === target.teamId;
  if (item.kind === "group") return target.kind === "group" && item.group.id === target.groupId;
  if (item.kind === "standalone") return target.kind === "standalone" && item.session.id === target.sessionId;
  return false;
}

function toneColor(tone: AgentStateTone): string {
  if (tone === "working") return T.working;
  if (tone === "warn") return T.warn;
  if (tone === "danger") return T.danger;
  return T.muted;
}

/**
 * The list on the left: Activity, the hq2 assistant, every team with its agents under it, groups, agents without
 * a team, Settings. The order is fixed and never changes under the user. Every row says its state in words on the
 * right ("12 new", "asks you", "working…"); the row the right side is showing is lit, and so is the cursor row.
 */
export const Sidebar = memo(function Sidebar({
  width,
  height,
  focused,
  items,
  selectedIndex,
  activeTarget,
  snapshot,
  onReviewPermission,
  onReviewWorkCleanup,
  onSelect,
}: SidebarProps) {
  const innerW = Math.max(12, width - 2);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);

  // Keep the cursor row on screen when the list is taller than the terminal.
  useEffect(() => {
    if (!focused) return;
    const sb = scrollRef.current;
    if (!sb || sb.isDestroyed) return;
    sb.scrollChildIntoView(`sb-row-${selectedIndex}`, { align: "nearest", inset: 1 });
  }, [focused, selectedIndex, items.length]);

  const liveAgents = snapshot.sessions.filter(
    (s) =>
      s.kind !== "assistant" &&
      s.kind !== "work" &&
      s.desiredState === "running" &&
      s.status !== "stopped" &&
      s.status !== "error" &&
      s.status !== "crashed",
  ).length;
  const connectedHosts = snapshot.hosts.filter((h) => h.status === "connected").length;
  const hostCount = Math.max(1, connectedHosts);
  const fullMachineLine = `${hostCount} ${hostCount === 1 ? "machine" : "machines"} · ${liveAgents} live`;
  const compactMachineLine = `${hostCount} ${hostCount === 1 ? "host" : "hosts"} · ${liveAgents} live`;
  const machineLine = fullMachineLine.length + 2 <= innerW ? fullMachineLine : compactMachineLine;

  const renderRow = (item: SidebarItem, idx: number) => {
    const isActive = sidebarItemMatchesTarget(item, activeTarget);
    const isCursor = focused && idx === selectedIndex;
    const bg = isCursor || isActive ? T.selection : T.pane;
    const marker = isCursor ? "▸" : isActive ? "▎" : " ";
    const markerColor = isCursor || isActive ? T.focus : T.faint;

    let indent = "";
    let prefixGlyph = "";
    let prefixColor = T.muted;
    let leftText = "";
    let leftColor = isActive || isCursor ? T.ink : T.dim;
    let leftBold = isActive || isCursor;
    let rightText = "";
    let rightColor = T.muted;

    const needsYou = (n: number) => `${n} ${n === 1 ? "needs" : "need"} you`;

    if (item.kind === "activity") {
      leftText = "Activity";
      if (item.awaiting > 0) {
        rightText = needsYou(item.awaiting);
        rightColor = T.warn;
      } else if (item.unread > 0) {
        rightText = `${item.unread} new for you`;
        rightColor = T.ink;
      }
    } else if (item.kind === "assistant") {
      leftText = "hq2 assistant";
      if (item.awaiting > 0) {
        rightText = "asks you";
        rightColor = T.warn;
      } else if (item.typing) {
        rightText = "typing…";
        rightColor = T.working;
      }
    } else if (item.kind === "team" || item.kind === "group") {
      leftText = item.kind === "team" ? `#${item.team.name}` : item.group.name;
      if (item.unread > 0 || item.awaiting > 0) {
        leftColor = T.ink;
        leftBold = true;
      }
      if (item.awaiting > 0) {
        // Short words so the team's name keeps its room: "asks you", or "3 ask you" for several requests.
        rightText = item.awaiting === 1 ? "asks you" : `${item.awaiting} ask you`;
        rightColor = T.warn;
      } else if (item.unread > 0) {
        rightText = `${item.unread} new`;
        rightColor = T.ink;
      } else if (item.typing) {
        rightText = "typing…";
        rightColor = T.working;
      }
    } else if (item.kind === "agent") {
      indent = "  ";
      leftText = item.session.name;
      const state = item.state;
      rightText = state.word;
      rightColor = toneColor(state.tone);
      if (state.tone === "warn") {
        leftColor = T.ink;
        leftBold = true;
      }
    } else if (item.kind === "team-helpers-header") {
      const hasCollapsedAlert = item.collapsed && item.awaiting > 0;
      const tightAlert = hasCollapsedAlert && innerW < 30;
      indent = tightAlert ? "" : "  ";
      prefixGlyph = item.collapsed ? (tightAlert ? "›" : "› ") : "▾ ";
      prefixColor = isCursor ? T.focus : T.muted;
      leftText = `Helpers (${item.count})`;
      leftColor = isCursor || hasCollapsedAlert ? T.ink : T.muted;
      leftBold = isCursor || hasCollapsedAlert;
      if (hasCollapsedAlert) {
        rightText = needsYou(item.awaiting);
        rightColor = T.warn;
      }
    } else if (item.kind === "helper") {
      indent = "    ";
      prefixGlyph = "◇ ";
      prefixColor = T.muted;
      leftText = item.title;
      const helperNeedsYou = Boolean(
        (item.requests && item.requests.length > 0) ||
          item.cleanupRequest ||
          item.awaiting > 0 ||
          item.state.tone === "warn",
      );
      rightText = helperNeedsYou ? "needs you" : item.state.word;
      rightColor = helperNeedsYou ? T.warn : toneColor(item.state.tone);
      if (helperNeedsYou) {
        leftColor = T.ink;
        leftBold = true;
      }
    } else if (item.kind === "standalone") {
      indent = "  ";
      leftText = item.session.name;
      const state = item.state;
      const worksCount = item.activeWorks ?? 0;
      const worksSuffix = worksCount > 0 ? ` · ${worksCount} ${worksCount === 1 ? "helper" : "helpers"}` : "";
      if (state) {
        const baseWord = worksSuffix ? state.word.replace(/…$/, "") : state.word;
        rightText = `${baseWord}${worksSuffix}`;
        rightColor =
          state.tone === "muted" && worksCount > 0 ? T.working : toneColor(state.tone);
        if (state.tone === "warn") {
          leftColor = T.ink;
          leftBold = true;
        }
      } else if (worksCount > 0) {
        rightText = `${worksCount} ${worksCount === 1 ? "helper" : "helpers"}`;
        rightColor = T.working;
      }
    } else if (item.kind === "settings") {
      leftText = "Settings";
      leftColor = isCursor ? T.ink : T.muted;
    }

    const requestOwner =
      item.kind === "agent" || item.kind === "standalone" ? item : undefined;
    const helperPrimaryRequest = item.kind === "helper" ? item.requests?.[0] : undefined;
    const helperCleanupRequest = item.kind === "helper" ? item.cleanupRequest : undefined;
    const requests = requestOwner?.requests ?? [];
    const badges = requests.map((request, index) => requests.length === 1 ? request.kind : `${request.kind} ${index + 1}`);
    const rightW = badges.length ? Math.max(...badges.map(displayWidth)) + 1 : rightText ? displayWidth(rightText) + 1 : 0;
    const availW = Math.max(4, innerW - 2 - indent.length - displayWidth(prefixGlyph) - rightW);
    const labelStr = truncateToWidth(leftText, availW);

    return (
      <box
        key={`sb-${idx}-${item.kind}`}
        id={`sb-row-${idx}`}
        height={Math.max(1, requests.length)}
        width={width}
        backgroundColor={bg}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="row"
        justifyContent="space-between"
        onMouseDown={() => onSelect(item, idx)}
      >
        <text wrapMode="none">
          <span fg={markerColor}>{marker} </span>
          {indent}
          {prefixGlyph ? <span fg={prefixColor}>{prefixGlyph}</span> : null}
          <span fg={leftColor}>{leftBold ? <b>{labelStr}</b> : labelStr}</span>
        </text>
        {requestOwner && requests.length ? (
          <box flexDirection="column" alignItems="flex-end">
            {requests.map((request, index) => (
              <text key={request.id} fg={T.warn} wrapMode="none" onMouseDown={(event) => {
                event.stopPropagation();
                onReviewPermission?.(requestOwner.session.id, request);
              }}>{badges[index]}</text>
            ))}
          </box>
        ) : rightText ? (
          <text
            wrapMode="none"
            fg={rightColor}
            onMouseDown={
              item.kind === "helper" && (helperPrimaryRequest || helperCleanupRequest)
                ? (event) => {
                    event.stopPropagation();
                    if (helperPrimaryRequest) {
                      onReviewPermission?.(item.session.id, helperPrimaryRequest);
                    } else if (helperCleanupRequest) {
                      onReviewWorkCleanup?.(helperCleanupRequest);
                    }
                  }
                : undefined
            }
          >
            {rightText}
          </text>
        ) : null}
      </box>
    );
  };

  const sectionLabel = (key: string, label: string) => (
    <box key={key} height={1} marginTop={1} paddingLeft={2}>
      <text fg={T.muted} wrapMode="none">
        {truncateToWidth(label, innerW)}
      </text>
    </box>
  );

  // Rows in the given order, with a heading where a new kind of row starts.
  const body: ReactNode[] = [];
  let settingsIdx = -1;
  let seenTeams = false;
  let seenGroups = false;
  let seenSolo = false;
  items.forEach((item, idx) => {
    if (item.kind === "settings") {
      settingsIdx = idx;
      return;
    }
    if (
      (item.kind === "team" ||
        item.kind === "agent" ||
        item.kind === "team-helpers-header" ||
        item.kind === "helper") &&
      !seenTeams
    ) {
      seenTeams = true;
      body.push(sectionLabel("h-teams", "TEAMS"));
    } else if (item.kind === "group" && !seenGroups) {
      seenGroups = true;
      body.push(sectionLabel("h-groups", "GROUPS"));
    } else if (item.kind === "standalone" && !seenSolo) {
      seenSolo = true;
      body.push(sectionLabel("h-solo", "AGENTS WITHOUT A TEAM"));
    }
    body.push(renderRow(item, idx));
  });
  const settingsItem = settingsIdx >= 0 ? items[settingsIdx] : undefined;

  return (
    <box
      flexDirection="column"
      width={width}
      height={height}
      backgroundColor={T.pane}
      justifyContent="space-between"
    >
      {/* hq2 compact badge (`hq` + inverted `2` + 4-colour trail) + optional PREVIEW */}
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
        ref={scrollRef}
        focused={focused}
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        width={width}
        backgroundColor={T.pane}
        viewportCulling={true}
        verticalScrollbarOptions={nativeScrollbarOptions(T.pane)}
      >
        <box flexDirection="column">{body}</box>
      </scrollbox>

      {/* Quiet bottom utility block */}
      <box flexDirection="column" flexShrink={0} backgroundColor={T.pane}>
        {settingsItem ? renderRow(settingsItem, settingsIdx) : null}
        <box height={1} paddingLeft={2} paddingRight={1}>
          <text wrapMode="none">
            <span fg={liveAgents > 0 ? T.working : T.faint}>● </span>
            <span fg={T.muted}>{truncateToWidth(machineLine, Math.max(8, innerW - 3))}</span>
          </text>
        </box>
      </box>
    </box>
  );
});
