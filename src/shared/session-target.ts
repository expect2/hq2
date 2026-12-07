import type { AgentSession, Team } from "./protocol.js";

export function describeSessionChoices(matches: readonly AgentSession[]): string {
  return matches.map(session => {
    const profile = session.boardProfile;
    if (profile && matches.filter(s => s.boardProfile?.toLowerCase() === profile.toLowerCase()).length === 1) {
      return "@hq2/" + profile;
    }
    return session.name + " (" + session.id + ")";
  }).sort().join(", ");
}

/** Resolve only against the supplied roster. Ambiguous legacy names never select by insertion order. */
export function findSessionTarget(
  sessions: readonly AgentSession[],
  teams: readonly Team[],
  target: string,
  options?: { caller?: AgentSession; includeTitles?: boolean },
): AgentSession | undefined {
  const caller = options?.caller;
  const clean = target.trim().replace(/^@/, "");
  if (!clean) return undefined;
  const lower = clean.toLowerCase();
  function unique(matches: AgentSession[]): AgentSession | undefined {
    if (matches.length > 1) {
      throw new Error('Ambiguous agent "' + target + '". Choose ' + describeSessionChoices(matches) + '.');
    }
    return matches[0];
  }

  const exact = unique(sessions.filter(s => s.id === clean || s.tmuxSession === clean));
  if (exact) return exact;

  const slash = lower.indexOf("/");
  if (slash >= 0) {
    const prefix = lower.slice(0, slash);
    const name = lower.slice(slash + 1);
    if (prefix === "hq2") {
      const profile = unique(sessions.filter(s => s.boardProfile?.toLowerCase() === name));
      if (profile) return profile;
    }
    const ids = new Set(teams.filter(t => t.name.toLowerCase() === prefix || t.id.toLowerCase() === prefix).map(t => t.id));
    const member = unique(sessions.filter(s => s.teamId && ids.has(s.teamId) && s.name.toLowerCase() === name));
    if (member) return member;
  } else if (caller?.teamId) {
    const peer = unique(sessions.filter(s => s.teamId === caller.teamId && s.id !== caller.id && s.name.toLowerCase() === lower));
    if (peer) return peer;
  }

  return unique(sessions.filter(s => s.boardProfile?.toLowerCase() === lower ||
    s.name.toLowerCase() === lower || (options?.includeTitles && s.title?.trim().toLowerCase() === lower)));
}
