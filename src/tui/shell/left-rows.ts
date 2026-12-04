import type { AgentSession, Team } from "../../shared/protocol.js";
import { compareSessionsForSidebar, getSessionLastMessageMs } from "../tokens.js";
import type { MoveModeState } from "./types.js";

/** Sidebar grouping of an agent row: transient top "Needs you" group, a team, or Standalone. */
export type LeftRowGroup = "needs-you" | "team" | "solo";

/** One row of the Agents sidebar: a team header row or an agent row (indented when inside a team). */
export type LeftRow =
  | {
      kind: "team";
      id: string;
      team: Team;
      /** All members (including ones currently shown in the "Needs you" group). */
      memberCount: number;
      waitingCount: number;
      workingCount: number;
    }
  | {
      kind: "agent";
      id: string;
      session: AgentSession;
      /** Owning team (still set for "Needs you" rows so the UI can show `team/name`). */
      team?: Team;
      indented: boolean;
      group: LeftRowGroup;
    };

/** Inputs for {@link buildLeftRows}. */
export interface BuildLeftRowsInput {
  teams: Team[];
  sessions: AgentSession[];
  filterQuery: string;
  moveMode: MoveModeState | null;
  /**
   * Session ids that need the human, in display order (oldest first). These are pulled out of
   * their team / Standalone position into a top "Needs you" group. Defaults to sessions with
   * `status === "waiting_for_input"`, oldest `lastActivityAt` first.
   */
  needsYouSessionIds?: readonly string[];
  /** Sessions that must be shown even when they do not match `filterQuery` (e.g. a `Ctrl+]` jump target). */
  revealSessionIds?: ReadonlySet<string>;
}

/**
 * Build unified left pane rows: transient "Needs you" group, then Team header rows + sorted
 * members, then sorted Standalone agents.
 *
 * Teams are ordered: any waiting member first, then any working member, then most recent
 * message, then name. Members and solo sessions use `compareSessionsForSidebar`. While in move
 * mode, the moving agent is shown under its *target* team (or as solo) and never regrouped.
 */
export function buildLeftRows({
  teams,
  sessions,
  filterQuery,
  moveMode,
  needsYouSessionIds,
  revealSessionIds,
}: BuildLeftRowsInput): LeftRow[] {
  const q = filterQuery.trim().toLowerCase();
  const matchesFilter = (s: AgentSession, teamName?: string) => {
    if (!q) return true;
    if (revealSessionIds?.has(s.id)) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      (s.title?.toLowerCase().includes(q) ?? false) ||
      s.harness.toLowerCase().includes(q) ||
      (s.model?.toLowerCase().includes(q) ?? false) ||
      (s.settings.model?.toLowerCase().includes(q) ?? false) ||
      s.host.toLowerCase().includes(q) ||
      (s.branch?.toLowerCase().includes(q) ?? false) ||
      (teamName?.toLowerCase().includes(q) ?? false)
    );
  };

  const effectiveTeamId = (s: AgentSession): string | undefined =>
    moveMode && moveMode.sessionId === s.id
      ? (moveMode.targetTeamId ?? undefined)
      : s.teamId;

  const sessionById = new Map(sessions.map((s) => [s.id, s] as const));
  const needsYouOrder: string[] = needsYouSessionIds
    ? [...new Set(needsYouSessionIds)].filter((id) => sessionById.has(id))
    : sessions
        .filter((s) => s.status === "waiting_for_input")
        .sort((a, b) => (Date.parse(a.lastActivityAt) || 0) - (Date.parse(b.lastActivityAt) || 0))
        .map((s) => s.id);
  // The agent being moved stays in its (target) team position so move mode keeps working.
  const needsYouIds = new Set(needsYouOrder.filter((id) => !(moveMode && moveMode.sessionId === id)));
  const teamById = new Map(teams.map((t) => [t.id, t] as const));

  const teamBlocks = teams
    .map((team) => {
      const members = sessions
        .filter((s) => effectiveTeamId(s) === team.id)
        .sort(compareSessionsForSidebar);
      const visibleMembers = members.filter((m) => !needsYouIds.has(m.id) && matchesFilter(m, team.name));
      const waitingCount = members.filter((m) => m.status === "waiting_for_input").length;
      const workingCount = members.filter((m) => m.status === "working").length;
      const latestMessageMs =
        members.length > 0
          ? Math.max(...members.map(getSessionLastMessageMs))
          : Date.parse(team.createdAt) || 0;
      return { team, members, visibleMembers, waitingCount, workingCount, latestMessageMs };
    })
    .filter((b) => !q || b.team.name.toLowerCase().includes(q) || b.visibleMembers.length > 0)
    .sort((a, b) => {
      const waitDiff = (b.waitingCount > 0 ? 1 : 0) - (a.waitingCount > 0 ? 1 : 0);
      if (waitDiff !== 0) return waitDiff;
      const workDiff = (b.workingCount > 0 ? 1 : 0) - (a.workingCount > 0 ? 1 : 0);
      if (workDiff !== 0) return workDiff;
      if (b.latestMessageMs !== a.latestMessageMs) return b.latestMessageMs - a.latestMessageMs;
      return a.team.name.localeCompare(b.team.name);
    });

  const rowsOut: LeftRow[] = [];
  for (const id of needsYouOrder) {
    if (!needsYouIds.has(id)) continue;
    const s = sessionById.get(id)!;
    const team = s.teamId ? teamById.get(s.teamId) : undefined;
    if (!matchesFilter(s, team?.name)) continue;
    rowsOut.push({
      kind: "agent",
      id: `agent:${s.id}`,
      session: s,
      ...(team ? { team } : {}),
      indented: false,
      group: "needs-you",
    });
  }

  for (const block of teamBlocks) {
    rowsOut.push({
      kind: "team",
      id: `team:${block.team.id}`,
      team: block.team,
      memberCount: block.members.length,
      waitingCount: block.waitingCount,
      workingCount: block.workingCount,
    });
    for (const m of block.visibleMembers) {
      rowsOut.push({
        kind: "agent",
        id: `agent:${m.id}`,
        session: m,
        team: block.team,
        indented: true,
        group: "team",
      });
    }
  }

  const soloSessions = sessions
    .filter((s) => !effectiveTeamId(s) && !needsYouIds.has(s.id) && matchesFilter(s))
    .sort(compareSessionsForSidebar);
  for (const s of soloSessions) {
    rowsOut.push({
      kind: "agent",
      id: `agent:${s.id}`,
      session: s,
      indented: false,
      group: "solo",
    });
  }

  return rowsOut;
}

/** First visible row index so that `selectedIdx` stays inside a window of `visibleCount` rows. */
export function computeScrollWindow(total: number, selectedIdx: number, visibleCount: number): number {
  if (total <= visibleCount) return 0;
  const maxOffset = Math.max(0, total - visibleCount);
  // Keep selection comfortably inside the viewport
  if (selectedIdx < visibleCount - 1) return 0;
  return Math.min(maxOffset, selectedIdx - visibleCount + 1);
}
