import type { AgentSession, MentionSuggestionsScope } from "./protocol.js";
import { parseAgentMentions } from "./workspace.js";

export const DEFAULT_MENTION_SUGGESTIONS_ENABLED = false;
export const DEFAULT_MENTION_SUGGESTIONS_THRESHOLD = 0.9;
export const DEFAULT_MENTION_SUGGESTIONS_SCOPE: MentionSuggestionsScope = "all_and_peers";
export const MIN_MENTION_SUGGEST_DRAFT_CHARS = 15;

/**
 * Returns true when a persistent team member is currently active and eligible to be
 * targeted by a mention suggestion (excludes assistant, ephemeral helpers, stopped,
 * crashed, or errored sessions; keeps running idle/working/waiting sessions).
 */
export function isEligibleMentionMember(session: AgentSession): boolean {
  if (session.kind === "assistant" || session.kind === "work") return false;
  if (session.desiredState !== "running") return false;
  if (
    session.status === "stopped" ||
    session.status === "crashed" ||
    session.status === "error"
  ) {
    return false;
  }
  return true;
}

/**
 * Computes a deterministic fingerprint of the active eligible team roster and current
 * point person so both daemon and TUI can immediately drop stale suggestions when an
 * agent stops, starts, is renamed, or the default point person changes.
 */
export function computeEligibleMentionRosterKey(
  members: readonly AgentSession[],
  pointPersonId?: string,
): string {
  const eligible = members
    .filter(isEligibleMentionMember)
    .map((s) => `${s.id}:${s.name}:${s.boardProfile ?? ""}`)
    .sort();
  return `${pointPersonId ?? ""}|${eligible.join(",")}`;
}

/**
 * Returns true when the draft already contains an explicit `@mention` (including
 * partial leading/whitespace-preceded `@` while typing, without matching email addresses).
 */
export function draftHasExplicitMention(draft: string): boolean {
  const parsed = parseAgentMentions(draft);
  if (parsed.bare.size > 0 || parsed.profiles.size > 0 || parsed.qualified.size > 0) {
    return true;
  }
  return /(?:^|\s)@[a-zA-Z0-9_/-]*/.test(draft);
}

/**
 * Cheap pre-check shared by TUI debounce and daemon RPC before invoking Jev.
 */
export function isMentionSuggestDraftEligible(draft: string): boolean {
  const trimmed = draft.trim();
  if (trimmed.length < MIN_MENTION_SUGGEST_DRAFT_CHARS) return false;
  if (trimmed.startsWith("/")) return false;
  if (draftHasExplicitMention(draft)) return false;
  return true;
}
