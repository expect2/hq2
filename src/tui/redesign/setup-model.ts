import type { AgentSession, DaemonSnapshot, Team } from "../../shared/protocol.js";

/**
 * Setting things up from what is on screen: pure helpers for creating a team with its agents, adding an agent to a
 * team, removing a thread's guest by keyboard and choosing a team's point person.
 */

/**
 * Puts a team the daemon just created (and its agents) into the snapshot, so the list shows the team with its agents
 * at once, before the daemon's next snapshot arrives. Anything already there is kept as it is.
 */
export function mergeCreatedTeam(
  snapshot: DaemonSnapshot,
  created: { team: Team; sessions: readonly AgentSession[] },
): DaemonSnapshot {
  const hasTeam = snapshot.teams.some((t) => t.id === created.team.id);
  const known = new Set(snapshot.sessions.map((s) => s.id));
  const newSessions = created.sessions.filter((s) => !known.has(s.id));
  if (hasTeam && newSessions.length === 0) return snapshot;
  return {
    ...snapshot,
    teams: hasTeam ? snapshot.teams : [...snapshot.teams, created.team],
    sessions: newSessions.length > 0 ? [...snapshot.sessions, ...newSessions] : snapshot.sessions,
  };
}

/** Puts an agent the daemon just added to a team into the snapshot (kept as it is when already there). */
export function mergeAddedSession(snapshot: DaemonSnapshot, session: AgentSession): DaemonSnapshot {
  if (snapshot.sessions.some((s) => s.id === session.id)) return snapshot;
  return { ...snapshot, sessions: [...snapshot.sessions, session] };
}

/** "guest from #red · local" (or "guest, no team · local" for an agent without a team). */
export function guestFromLabel(homeLabel: string): string {
  if (homeLabel.startsWith("standalone")) return `guest, no team${homeLabel.slice("standalone".length)}`;
  return `guest from ${homeLabel}`;
}

/** The guest strip's hint, in words. */
export function guestStripHint(opts: {
  count: number;
  expanded: boolean;
  reading: boolean;
  pendingRemovalName?: string | null;
}): string {
  if (opts.pendingRemovalName) return `x again to remove ${opts.pendingRemovalName}`;
  if (opts.count === 1) return opts.reading ? "x removes" : "Esc, then x removes";
  if (opts.expanded) return opts.reading ? "p hides them · ↑↓ choose · x remove" : "Esc, then p hides them";
  return opts.reading ? "p shows the guests" : "Esc, then p shows the guests";
}
