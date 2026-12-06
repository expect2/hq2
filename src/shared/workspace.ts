import type { AgentSession, BoardMessage, EffortLevel, Team } from "./protocol.js";

/** Known model family identifiers used for configurable point-person ranking. */
export type ModelFamily = "claude" | "gemini" | "astra" | "other";

export type PointPersonPrimaryOrder = "family-first" | "size-first";

export interface PointPersonRankingConfig {
  /** Whether model family or model size/thinking comes first (default: `"family-first"`). */
  primaryOrder: PointPersonPrimaryOrder;
  /** Ordered model families from highest priority to lowest (default: `["claude", "gemini", "astra"]`). */
  familyOrder: ModelFamily[];
  /** Substrings treated as smaller/faster models within a family (case-insensitive). */
  smallModelPatterns: string[];
}

export const DEFAULT_POINT_PERSON_RANKING: Readonly<PointPersonRankingConfig> = {
  primaryOrder: "family-first",
  familyOrder: ["claude", "gemini", "astra"],
  smallModelPatterns: ["haiku", "flash-lite", "flash", "mini", "nano", "small", "fast"],
};

export interface GroupChat {
  id: string;
  name: string;
  /** Board channel (e.g. `hq-group/<id>`) when Board is configured; unique per group instance. */
  boardChannel: string;
  /** Direct member session IDs. */
  memberSessionIds: string[];
  /** Teams whose agents are included in this group. */
  memberTeamIds: string[];
  /** True when the hq2 assistant is explicitly a participant in this group. */
  includesAssistant?: boolean;
  /** Explicit point-person override (`session:<id>` or `"assistant"`). */
  pointPersonId?: string;
  createdAt: string;
}

export interface SavedPaneSlot {
  sessionId: string;
  host: string;
}

export interface SavedPaneLayout {
  conversationId: string;
  /** Raw tmux `#{window_layout}` string captured on detach/save. */
  tmuxLayout: string;
  /** Ordered list of agent sessions mapped to tmux panes. */
  panes: SavedPaneSlot[];
  updatedAt: string;
}

export interface LocalConversationMessage extends BoardMessage {
  /** True for local-only standalone/group messages never synced to Vercel Board. */
  localOnly: true;
  /** Optional explicit author session id. */
  sessionId?: string;
}

export interface LocalConversationStore {
  conversationId: string;
  messages: LocalConversationMessage[];
  updatedAt: string;
}

/**
 * Additive sidecar persisted at `<hq2Home>/workspace.json`.
 * Kept completely separate from `state.json` so alternating between legacy `hq2`
 * and the redesigned `hq2` never loses groups, layouts, point-person settings,
 * removed thread guests, or local standalone conversations.
 */
export interface WorkspaceState {
  version: 1;
  groups: GroupChat[];
  /** Board channels of removed groups so late messages never revive them or enter Activity. */
  removedGroupChannels: string[];
  /** Manual point-person overrides per conversation ID (`team:<id>` or `group:<id>`). */
  pointPersonByConversation: Record<string, string>;
  /** User-configurable ranking for choosing the default point person. */
  pointPersonRanking: PointPersonRankingConfig;
  /** Saved tmux pane arrangements per team/group conversation ID. */
  paneLayouts: Record<string, SavedPaneLayout>;
  /** Profiles explicitly removed as guests from a thread (`threadId -> lowercase profile[]`). */
  removedThreadGuests: Record<string, string[]>;
  /** Local standalone/no-Board conversations (never silently published if Board is connected later). */
  localConversations: Record<string, LocalConversationStore>;
  /** Per-reader read IDs for Activity "For you" items (never settles awaiting requests). */
  activityReadIds: string[];
  /** Last open conversation ID (`team:<id>`, `group:<id>`, `standalone:<id>`, `assistant`, `activity`). */
  lastConversationId?: string;
}

export function createEmptyWorkspaceState(): WorkspaceState {
  return {
    version: 1,
    groups: [],
    removedGroupChannels: [],
    pointPersonByConversation: {},
    pointPersonRanking: {
      primaryOrder: DEFAULT_POINT_PERSON_RANKING.primaryOrder,
      familyOrder: [...DEFAULT_POINT_PERSON_RANKING.familyOrder],
      smallModelPatterns: [...DEFAULT_POINT_PERSON_RANKING.smallModelPatterns],
    },
    paneLayouts: {},
    removedThreadGuests: {},
    localConversations: {},
    activityReadIds: [],
  };
}

/** Model tier table: 0 = small/fast, 1 = mid/standard, 2 = frontier/large, 3 = unknown (never treated as small). */
export interface ClassifiedModel {
  family: ModelFamily;
  known: boolean;
  /** 0 = small, 1 = standard, 2 = large, 3 = unknown. */
  sizeTier: 0 | 1 | 2 | 3;
  /** 0 = low/none, 1 = medium, 2 = high, 3 = xhigh/max, 2 = default when unspecified. */
  effortTier: number;
}

const KNOWN_FAMILY_RULES: Array<{ family: ModelFamily; patterns: RegExp[] }> = [
  {
    family: "claude",
    patterns: [/\bclaude\b/i, /\bhaiku\b/i, /\bsonnet\b/i, /\bopus\b/i, /\bfable\b/i],
  },
  {
    family: "gemini",
    patterns: [/\bgemini\b/i, /\bneon\b/i, /\bflash\b/i],
  },
  {
    family: "astra",
    patterns: [/\bastra\b/i, /\bgpt\b/i, /\bcodex\b/i, /\bo[134](?:-|\b)/i],
  },
];

const MID_MODEL_PATTERNS = [/\bsonnet\b/i, /\bpro\b/i, /\bgpt-4o\b/i, /\bgpt-5(?:\.\d)?\b/i, /\bgpt-6(?:\.\d)?\b/i];
const LARGE_MODEL_PATTERNS = [/\bopus\b/i, /\bfable\b/i, /\bneon\b/i, /\bastra\b/i, /\bultra\b/i, /\bo1\b/i, /\bo3\b/i];

const EFFORT_RANK: Record<EffortLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
};

/**
 * Classifies an agent's effective model (detected model, falling back to configured model)
 * and configured thinking effort. Deliberately ignores which CLI binary hosts the session
 * (spec §3.5: "which CLI hosts it does not decide its family; one whose model is not in the
 * table ranks last, and is never treated as small").
 */
export function classifyAgentModel(
  session: Pick<AgentSession, "model" | "settings">,
  ranking: PointPersonRankingConfig = DEFAULT_POINT_PERSON_RANKING,
): ClassifiedModel {
  const rawModel = (session.model?.trim() || session.settings?.model?.trim() || "").toLowerCase();
  const effort = session.settings?.effort;
  const effortTier = effort ? (EFFORT_RANK[effort] ?? 2) : 1;

  if (!rawModel) {
    return { family: "other", known: false, sizeTier: 3, effortTier };
  }

  let family: ModelFamily = "other";
  let known = false;
  for (const rule of KNOWN_FAMILY_RULES) {
    if (rule.patterns.some((re) => re.test(rawModel))) {
      family = rule.family;
      known = true;
      break;
    }
  }

  if (!known) {
    return { family: "other", known: false, sizeTier: 3, effortTier };
  }

  const smallPatterns = ranking.smallModelPatterns.map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (smallPatterns.some((p) => rawModel.includes(p))) {
    return { family, known: true, sizeTier: 0, effortTier };
  }
  if (LARGE_MODEL_PATTERNS.some((re) => re.test(rawModel))) {
    return { family, known: true, sizeTier: 2, effortTier };
  }
  if (MID_MODEL_PATTERNS.some((re) => re.test(rawModel))) {
    return { family, known: true, sizeTier: 1, effortTier };
  }

  // Known family, unrecognized variant -> treat as standard/large rather than small
  return { family, known: true, sizeTier: 2, effortTier };
}

function familyRankIndex(family: ModelFamily, order: ModelFamily[]): number {
  const idx = order.indexOf(family);
  return idx >= 0 ? idx : order.length + 1;
}

/**
 * Compares two candidate sessions for point-person priority (negative = `a` ranks higher).
 * Preserves deterministic member order (`indexA - indexB`) on ties.
 */
export function comparePointPersonCandidates(
  a: { session: AgentSession; index: number },
  b: { session: AgentSession; index: number },
  ranking: PointPersonRankingConfig = DEFAULT_POINT_PERSON_RANKING,
): number {
  const ca = classifyAgentModel(a.session, ranking);
  const cb = classifyAgentModel(b.session, ranking);

  // Unknown models always rank last regardless of primaryOrder.
  if (ca.known !== cb.known) {
    return ca.known ? -1 : 1;
  }

  const famA = familyRankIndex(ca.family, ranking.familyOrder);
  const famB = familyRankIndex(cb.family, ranking.familyOrder);

  if (ranking.primaryOrder === "family-first") {
    if (famA !== famB) return famA - famB;
    if (ca.sizeTier !== cb.sizeTier) return ca.sizeTier - cb.sizeTier;
    if (ca.effortTier !== cb.effortTier) return ca.effortTier - cb.effortTier;
  } else {
    if (ca.sizeTier !== cb.sizeTier) return ca.sizeTier - cb.sizeTier;
    if (ca.effortTier !== cb.effortTier) return ca.effortTier - cb.effortTier;
    if (famA !== famB) return famA - famB;
  }

  return a.index - b.index;
}

/**
 * Resolves the active members of a GroupChat (deduplicated even when a session is added
 * both directly and via its team).
 */
export function resolveGroupMemberSessions(
  group: GroupChat,
  allSessions: readonly AgentSession[],
  assistantSession?: AgentSession,
): AgentSession[] {
  const teamIdSet = new Set(group.memberTeamIds);
  const sessionIdSet = new Set(group.memberSessionIds);
  const seen = new Set<string>();
  const result: AgentSession[] = [];

  for (const s of allSessions) {
    if (s.kind === "assistant") continue;
    if (sessionIdSet.has(s.id) || (s.teamId && teamIdSet.has(s.teamId))) {
      if (!seen.has(s.id)) {
        seen.add(s.id);
        result.push(s);
      }
    }
  }
  if (group.includesAssistant && assistantSession && !seen.has(assistantSession.id)) {
    seen.add(assistantSession.id);
    result.push(assistantSession);
  }
  return result;
}

/**
 * Resolves the active point person for a conversation (team or group).
 * - Only participants of that conversation are eligible (`hq2` only if explicitly a participant).
 * - Respects explicit manual override if that member is still an active participant.
 * - Falls back cleanly via configurable model ranking if override is absent, stopped, or removed.
 */
export function resolveConversationPointPerson(options: {
  conversationId: string;
  participants: readonly AgentSession[];
  overrideSessionId?: string;
  ranking?: PointPersonRankingConfig;
}): AgentSession | undefined {
  const active = options.participants.filter(
    (s) => s.desiredState === "running" && s.status !== "stopped",
  );
  const pool = active.length > 0 ? active : [...options.participants];
  if (pool.length === 0) return undefined;

  if (options.overrideSessionId) {
    const manual = pool.find((s) => s.id === options.overrideSessionId);
    if (manual) return manual;
  }

  const ranking = options.ranking ?? DEFAULT_POINT_PERSON_RANKING;
  const ranked = pool
    .map((session, index) => ({ session, index }))
    .sort((a, b) => comparePointPersonCandidates(a, b, ranking));

  return ranked[0]?.session;
}

/** Helper to normalize a conversation ID for a team, group, standalone agent, or assistant. */
export function teamConversationId(teamId: string): string {
  return `team:${teamId}`;
}

export function groupConversationId(groupId: string): string {
  return `group:${groupId}`;
}

export function standaloneConversationId(sessionId: string): string {
  return `standalone:${sessionId}`;
}

export function resolveConversationChannel(
  conversationId: string,
  teams: readonly Team[],
  groups: readonly GroupChat[],
): string | undefined {
  if (conversationId.startsWith("team:")) {
    const id = conversationId.slice(5);
    return teams.find((t) => t.id === id)?.boardChannel;
  }
  if (conversationId.startsWith("group:")) {
    const id = conversationId.slice(6);
    return groups.find((g) => g.id === id)?.boardChannel;
  }
  return undefined;
}
