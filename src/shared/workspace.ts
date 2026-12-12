import { describeSessionChoices } from "./session-target.js";
import type {
  AgentSession,
  BoardMessage,
  EffortLevel,
  HarnessQuotaState,
  HostRuntimeState,
  Team,
} from "./protocol.js";
import { isQuotaExhaustedForSession, isQuotaProbingForSession } from "./quota.js";

/** Known model family identifiers used for configurable point-person ranking. */
export type ModelFamily = "claude" | "gemini" | "astra" | "other";

export type PointPersonPrimaryOrder = "family-first" | "size-first";

export type PointPersonCriterion = "family" | "size" | "effort";

export interface PointPersonRankingConfig {
  /** Legacy 2-way alias kept synchronized with `criteriaOrder[0]`. */
  primaryOrder: PointPersonPrimaryOrder;
  /** Full 3-criteria priority order (default: `["family", "size", "effort"]`). */
  criteriaOrder: PointPersonCriterion[];
  /** Ordered model families from highest priority to lowest (default: `["claude", "gemini", "astra"]`). */
  familyOrder: ModelFamily[];
  /** Token patterns treated as smaller/faster models within a family (matched on token boundaries). */
  smallModelPatterns: string[];
}

export const DEFAULT_POINT_PERSON_RANKING: Readonly<PointPersonRankingConfig> = {
  primaryOrder: "family-first",
  criteriaOrder: ["family", "size", "effort"],
  familyOrder: ["claude", "gemini", "astra"],
  // Omit "fast" so a large model run in a fast mode is never misranked as small (review 483 #3)
  smallModelPatterns: ["haiku", "flash-lite", "flash", "mini", "nano", "small"],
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
  /** Ordered list of agent sessions mapped to tmux panes (captured from live pane options at close). */
  panes: SavedPaneSlot[];
  updatedAt: string;
}

export interface LocalConversationMessage extends BoardMessage {
  /** True for local-only standalone/group/team messages never synced to Vercel Board. */
  localOnly: true;
  /** Optional explicit author session id. */
  sessionId?: string;
  /** Optional caller-supplied idempotency key so retries never append duplicate local messages (R14). */
  idempotencyKey?: string;
  /**
   * Write-ahead role-delivery intent persisted atomically inside `workspace.json` alongside the
   * local message so a crash between `workspace.json` and `state.json` still recovers delivery
   * under the exact `msg.id` (A50@6).
   */
  roleDelivery?: {
    conversationId: string;
    channel: string;
  };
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
  /** Board thread IDs for open decisions/questions already answered & settled by the human. */
  settledDecisionIds: string[];
  /** Persisted map of decision/question threadId -> asking agent profile so replies route to the asker across restarts (review 476 #2). */
  decisionThreadAuthors?: Record<string, string>;
  /** Persisted map of conversationId (`team:<id>`) -> standing coordination thread ID for stray agent-to-agent sends. */
  standingThreadByConv?: Record<string, string>;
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
      criteriaOrder: [...DEFAULT_POINT_PERSON_RANKING.criteriaOrder],
      familyOrder: [...DEFAULT_POINT_PERSON_RANKING.familyOrder],
      smallModelPatterns: [...DEFAULT_POINT_PERSON_RANKING.smallModelPatterns],
    },
    paneLayouts: {},
    removedThreadGuests: {},
    localConversations: {},
    activityReadIds: [],
    settledDecisionIds: [],
    decisionThreadAuthors: {},
    standingThreadByConv: {},
  };
}

export function normalizeCriteriaOrder(
  ranking?: Partial<PointPersonRankingConfig>,
): PointPersonCriterion[] {
  if (Array.isArray(ranking?.criteriaOrder) && ranking.criteriaOrder.length > 0) {
    const valid = ranking.criteriaOrder.filter(
      (c): c is PointPersonCriterion => c === "family" || c === "size" || c === "effort",
    );
    const dedup = [...new Set(valid)];
    for (const fallback of DEFAULT_POINT_PERSON_RANKING.criteriaOrder) {
      if (!dedup.includes(fallback)) dedup.push(fallback);
    }
    // If caller overrode legacy `primaryOrder: "size-first"` while spreading the default `criteriaOrder`,
    // honor the explicit `primaryOrder` override.
    if (
      ranking.primaryOrder === "size-first" &&
      dedup[0] === "family" &&
      dedup[1] === "size" &&
      dedup[2] === "effort"
    ) {
      return ["size", "effort", "family"];
    }
    return dedup;
  }
  if (ranking?.primaryOrder === "size-first") {
    return ["size", "effort", "family"];
  }
  return ["family", "size", "effort"];
}

/** Model tier table: 0 = small/fast, 1 = mid/standard, 2 = frontier/large, 3 = unknown (never treated as small). */
export interface ClassifiedModel {
  family: ModelFamily;
  known: boolean;
  /** 0 = small, 1 = standard, 2 = large, 3 = unknown. */
  sizeTier: 0 | 1 | 2 | 3;
  /** 0 = low, 1 = medium, 2 = high, 3 = xhigh, 4 = max, 5 = unset/unknown (never outranks explicit levels). */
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

const MID_MODEL_PATTERNS = [
  /\bsonnet\b/i,
  /\bpro\b/i,
  /\bgpt-4o\b/i,
  /\bgpt-5(?:\.\d)?\b/i,
  /\bgpt-6(?:\.\d)?\b/i,
  /\bcodex\b/i,
];
const LARGE_MODEL_PATTERNS = [
  /\bopus\b/i,
  /\bfable\b/i,
  /\bneon\b/i,
  /\bastra\b/i,
  /\bultra\b/i,
  /\bo1\b/i,
  /\bo3\b/i,
  /\bo4\b/i,
];

const EFFORT_RANK: Record<EffortLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesTokenPattern(rawModel: string, pattern: string): boolean {
  const clean = pattern.trim().toLowerCase();
  if (!clean) return false;
  // Token-boundary match so "mini" NEVER matches inside "gemini"!
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(clean)}(?:$|[^a-z0-9])`, "i");
  return re.test(rawModel);
}

/**
 * Classifies an agent's effective model (detected model, falling back to configured model)
 * and configured thinking effort.
 * - Deliberately ignores which CLI binary hosts the session.
 * - Uses token-boundary matching so "mini" never matches inside "gemini".
 * - Requires BOTH a known family AND a recognized model tier in the table; unrecognized
 *   variants like "claude-undocumented-preview" return `known: false` and rank last (never small).
 * - Unspecified thinking effort returns `effortTier: 5` (never outranking explicit effort levels).
 */
export function classifyAgentModel(
  session: Pick<AgentSession, "model" | "settings">,
  ranking: PointPersonRankingConfig = DEFAULT_POINT_PERSON_RANKING,
): ClassifiedModel {
  const rawModel = (session.model?.trim() || session.settings?.model?.trim() || "").toLowerCase();
  const effort = session.settings?.effort;
  const effortTier = effort !== undefined ? (EFFORT_RANK[effort] ?? 5) : 5;

  if (!rawModel) {
    return { family: "other", known: false, sizeTier: 3, effortTier };
  }

  let family: ModelFamily = "other";
  let matchedFamily = false;
  for (const rule of KNOWN_FAMILY_RULES) {
    if (rule.patterns.some((re) => re.test(rawModel))) {
      family = rule.family;
      matchedFamily = true;
      break;
    }
  }

  if (!matchedFamily) {
    return { family: "other", known: false, sizeTier: 3, effortTier };
  }

  const smallPatterns = ranking.smallModelPatterns.map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (smallPatterns.some((p) => matchesTokenPattern(rawModel, p))) {
    return { family, known: true, sizeTier: 0, effortTier };
  }
  if (LARGE_MODEL_PATTERNS.some((re) => re.test(rawModel))) {
    return { family, known: true, sizeTier: 2, effortTier };
  }
  if (MID_MODEL_PATTERNS.some((re) => re.test(rawModel))) {
    return { family, known: true, sizeTier: 1, effortTier };
  }

  // Known family prefix, but model variant is NOT in the table (e.g. "claude-undocumented-preview")
  // -> must rank last as unknown and never beat a known model!
  return { family, known: false, sizeTier: 3, effortTier };
}

function familyRankIndex(family: ModelFamily, order: ModelFamily[]): number {
  const idx = order.indexOf(family);
  return idx >= 0 ? idx : order.length + 1;
}

/**
 * Compares two candidate sessions for point-person priority (negative = `a` ranks higher).
 * Applies the configured 3-criteria order (`criteriaOrder`, default `["family", "size", "effort"]`)
 * and preserves deterministic member order (`indexA - indexB`) on ties.
 */
export function comparePointPersonCandidates(
  a: { session: AgentSession; index: number },
  b: { session: AgentSession; index: number },
  ranking: PointPersonRankingConfig = DEFAULT_POINT_PERSON_RANKING,
): number {
  const ca = classifyAgentModel(a.session, ranking);
  const cb = classifyAgentModel(b.session, ranking);

  // Unknown models always rank last regardless of criteriaOrder.
  if (ca.known !== cb.known) {
    return ca.known ? -1 : 1;
  }

  const famA = familyRankIndex(ca.family, ranking.familyOrder);
  const famB = familyRankIndex(cb.family, ranking.familyOrder);
  const order = normalizeCriteriaOrder(ranking);

  for (const criterion of order) {
    if (criterion === "family" && famA !== famB) return famA - famB;
    if (criterion === "size" && ca.sizeTier !== cb.sizeTier) return ca.sizeTier - cb.sizeTier;
    if (criterion === "effort" && ca.effortTier !== cb.effortTier) {
      return ca.effortTier - cb.effortTier;
    }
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
    if (s.kind === "assistant" || s.kind === "work") continue;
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

export type PointPersonUnavailableReason = "quota_limited" | "crashed" | "disconnected";

export interface PointPersonAvailabilityOptions {
  harnessQuotas?: Record<string, HarnessQuotaState>;
  probingQuotaKeys?: ReadonlySet<string> | readonly string[];
  disconnectedHosts?: ReadonlySet<string>;
}

export interface ResolvedPointPerson {
  /** Session that should answer role-addressed messages right now (`undefined` if none eligible/running). */
  effective: AgentSession | undefined;
  /** Designated point person from manual override or ranking (may be temporarily unavailable). */
  designated: AgentSession | undefined;
  /** True when `effective` is a temporary cover because `designated` is unavailable. */
  isFallback: boolean;
  /** Why `designated` is currently unavailable (set when `isFallback` or `waitingForPointPerson`). */
  fallbackReason?: PointPersonUnavailableReason;
  /** True when at least one participant is running, yet every running participant is currently unavailable. */
  waitingForPointPerson: boolean;
  /** True when the conversation has participants, and every participant is explicitly stopped. */
  allStopped?: boolean;
}

/**
 * Returns the set of remote host aliases whose runtime state is NOT `"connected"`.
 */
export function collectDisconnectedHosts(
  hosts?: readonly Pick<HostRuntimeState, "alias" | "status">[],
): Set<string> {
  const disconnected = new Set<string>();
  if (!hosts) return disconnected;
  for (const h of hosts) {
    if (h.alias && h.alias !== "local" && h.status !== "connected") {
      disconnected.add(h.alias);
    }
  }
  return disconnected;
}

/**
 * Determines whether a running participant is temporarily unavailable to accept new
 * role-addressed point-person work (disconnected remote host, crashed, quota-exhausted,
 * or awaiting confirmation of a post-reset recovery probe).
 *
 * Quota `warning` and ordinary `working` / `waiting_for_input` statuses stay ELIGIBLE.
 */
export function isSessionUnavailableForPointPerson(
  session: AgentSession,
  opts?: PointPersonAvailabilityOptions,
): { unavailable: boolean; reason?: PointPersonUnavailableReason } {
  if (session.host !== "local" && opts?.disconnectedHosts?.has(session.host)) {
    return { unavailable: true, reason: "disconnected" };
  }
  if (session.status === "crashed" || session.status === "error") {
    return { unavailable: true, reason: "crashed" };
  }
  if (session.status === "quota_limited") {
    return { unavailable: true, reason: "quota_limited" };
  }
  if (isQuotaExhaustedForSession(opts?.harnessQuotas, session)) {
    return { unavailable: true, reason: "quota_limited" };
  }
  if (isQuotaProbingForSession(opts?.probingQuotaKeys, session)) {
    return { unavailable: true, reason: "quota_limited" };
  }
  return { unavailable: false };
}

/**
 * Resolves the designated and effective (possibly covering) point person for a team or group.
 * - Uses manual override when present among running participants, else the configured ranking comparator.
 * - Automatically fails over to the next available participant by the same ranking when the
 *   designated point person is quota-exhausted, probing post-reset recovery, crashed, or on a
 *   disconnected remote host.
 * - Reports `waitingForPointPerson: true` when at least one member is running but all running
 *   members are unavailable.
 */
export function resolveConversationPointPersonDetails(options: {
  conversationId: string;
  participants: readonly AgentSession[];
  overrideSessionId?: string;
  ranking?: PointPersonRankingConfig;
  harnessQuotas?: Record<string, HarnessQuotaState>;
  probingQuotaKeys?: ReadonlySet<string> | readonly string[];
  disconnectedHosts?: ReadonlySet<string>;
}): ResolvedPointPerson {
  const ranking = options.ranking ?? DEFAULT_POINT_PERSON_RANKING;
  const indexedParticipants = options.participants.map((session, index) => ({ session, index }));
  const running = indexedParticipants.filter(
    ({ session }) => session.desiredState === "running" && session.status !== "stopped",
  );

  if (running.length === 0) {
    if (indexedParticipants.length === 0) {
      return {
        effective: undefined,
        designated: undefined,
        isFallback: false,
        waitingForPointPerson: false,
      };
    }
    const manualStopped = options.overrideSessionId
      ? indexedParticipants.find(({ session }) => session.id === options.overrideSessionId)?.session
      : undefined;
    const designated =
      manualStopped ??
      [...indexedParticipants].sort((a, b) => comparePointPersonCandidates(a, b, ranking))[0]?.session;
    return {
      effective: undefined,
      designated,
      isFallback: false,
      waitingForPointPerson: false,
      allStopped: true,
    };
  }

  const manualRunning = options.overrideSessionId
    ? running.find(({ session }) => session.id === options.overrideSessionId)?.session
    : undefined;
  const rankedRunning = [...running].sort((a, b) => comparePointPersonCandidates(a, b, ranking));
  const designated = manualRunning ?? rankedRunning[0]?.session;

  const availOpts: PointPersonAvailabilityOptions = {
    harnessQuotas: options.harnessQuotas,
    probingQuotaKeys: options.probingQuotaKeys,
    disconnectedHosts: options.disconnectedHosts,
  };
  const designatedAvail = designated
    ? isSessionUnavailableForPointPerson(designated, availOpts)
    : { unavailable: false };

  if (designated && !designatedAvail.unavailable) {
    return {
      effective: designated,
      designated,
      isFallback: false,
      waitingForPointPerson: false,
    };
  }

  const available = running.filter(
    ({ session }) => !isSessionUnavailableForPointPerson(session, availOpts).unavailable,
  );
  if (available.length > 0) {
    const rankedAvailable = [...available].sort((a, b) =>
      comparePointPersonCandidates(a, b, ranking),
    );
    return {
      effective: rankedAvailable[0]!.session,
      designated,
      isFallback: true,
      fallbackReason: designatedAvail.reason,
      waitingForPointPerson: false,
    };
  }

  return {
    effective: undefined,
    designated,
    isFallback: false,
    fallbackReason: designatedAvail.reason,
    waitingForPointPerson: true,
  };
}

/**
 * Resolves the active point person for a conversation (team or group).
 * - Only participants of that conversation are eligible (`hq2` only if explicitly a participant).
 * - Respects explicit manual override if that member is still an active participant.
 * - Fails over automatically to the highest-ranked available member when unavailable.
 * - Falls back cleanly to the designated stopped participant when zero members are running (legacy callers).
 */
export function resolveConversationPointPerson(options: {
  conversationId: string;
  participants: readonly AgentSession[];
  overrideSessionId?: string;
  ranking?: PointPersonRankingConfig;
  harnessQuotas?: Record<string, HarnessQuotaState>;
  probingQuotaKeys?: ReadonlySet<string> | readonly string[];
  disconnectedHosts?: ReadonlySet<string>;
}): AgentSession | undefined {
  const details = resolveConversationPointPersonDetails(options);
  if (details.effective) return details.effective;
  if (details.waitingForPointPerson) return undefined;
  return details.designated;
}

/**
 * Extracts normalized mentions from text without polluting qualified `@hq2/<profile>`
 * mentions with a spurious bare `"hq2"` token.
 */
/**
 * Strips Markdown fenced code blocks (``` / ~~~), blockquote lines (leading `>`),
 * and CommonMark inline code spans (matching equal-length backtick delimiters)
 * so that quoted or code-formatted `@mentions` never trigger wakeups or audience changes.
 */
export function stripQuotedAndCodeMentions(text: string): string {
  const lines = text.split(/\r?\n/);
  const filteredLines: string[] = [];

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    if (activeFenceChar !== null) {
      const closeMatch =
        activeFenceChar === "`"
          ? /^[ \t]*(`{3,})[ \t]*$/.exec(line)
          : /^[ \t]*(~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1]!.length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      filteredLines.push("");
      continue;
    }

    // Markdown blockquote line (optional leading whitespace + `>`, including nested `>>` / `> >`).
    if (/^[ \t]*>/.test(line)) {
      filteredLines.push("");
      continue;
    }

    // Backtick fenced code block opening (CommonMark: info string cannot contain backticks).
    const btFence = /^[ \t]*(`{3,})([^`]*)$/.exec(line);
    if (btFence) {
      activeFenceChar = "`";
      activeFenceLen = btFence[1]!.length;
      filteredLines.push("");
      continue;
    }

    // Tilde fenced code block opening.
    const tildeFence = /^[ \t]*(~{3,})/.exec(line);
    if (tildeFence) {
      activeFenceChar = "~";
      activeFenceLen = tildeFence[1]!.length;
      filteredLines.push("");
      continue;
    }

    filteredLines.push(line);
  }

  // Strip CommonMark inline code spans within each contiguous non-blank paragraph so
  // multi-line inline spans work while stray unclosed backticks never swallow later paragraphs.
  const outLines: string[] = [];
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const stripped = stripInlineCodeSpans(paragraph.join("\n"));
    outLines.push(...stripped.split("\n"));
    paragraph = [];
  };

  for (const line of filteredLines) {
    if (line.trim() === "") {
      flushParagraph();
      outLines.push("");
    } else {
      paragraph.push(line);
    }
  }
  flushParagraph();

  return outLines.join("\n");
}

function stripInlineCodeSpans(text: string): string {
  let out = "";
  let i = 0;

  while (i < text.length) {
    // Outside code spans, backslash escapes `\` and `` ` `` per CommonMark.
    if (text[i] === "\\" && i + 1 < text.length && (text[i + 1] === "\\" || text[i + 1] === "`")) {
      out += text[i]! + text[i + 1]!;
      i += 2;
      continue;
    }

    if (text[i] !== "`") {
      out += text[i]!;
      i += 1;
      continue;
    }

    let runEnd = i;
    while (runEnd < text.length && text[runEnd] === "`") {
      runEnd += 1;
    }
    const delimLen = runEnd - i;

    // CommonMark 6.1: closing backtick run must have exact length `delimLen`
    // (backslashes inside code spans are literal, not escapes).
    let closeStart = -1;
    let j = runEnd;
    while (j < text.length) {
      if (text[j] === "`") {
        let k = j;
        while (k < text.length && text[k] === "`") {
          k += 1;
        }
        if (k - j === delimLen) {
          closeStart = j;
          break;
        }
        j = k;
      } else {
        j += 1;
      }
    }

    if (closeStart !== -1) {
      out += " ";
      i = closeStart + delimLen;
    } else {
      // Unclosed backtick run: preserve literally so subsequent real mentions remain intact.
      out += text.slice(i, runEnd);
      i = runEnd;
    }
  }

  return out;
}

export function parseAgentMentions(text: string) {
  const cleaned = stripQuotedAndCodeMentions(text);
  const bare = new Set<string>();
  const profiles = new Set<string>();
  const qualified = new Set<string>();
  for (const match of cleaned.matchAll(/@\[[^\]\s]+\+([a-zA-Z0-9][a-zA-Z0-9_-]*)\]/g)) {
    profiles.add(match[1]!.toLowerCase());
  }
  // Parse each ordinary mention once. A qualified profile cannot also be a bare callsign.
  for (const match of cleaned.matchAll(/(?:^|[\s([{"'`])@([a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_-]*|[a-zA-Z0-9][a-zA-Z0-9_-]*)/g)) {
    const value = match[1]!.toLowerCase();
    const slash = value.indexOf("/");
    if (slash < 0) {
      bare.add(value);
    } else {
      qualified.add(value);
      if (!value.startsWith("team/")) profiles.add(value.slice(slash + 1));
    }
  }
  return { bare, profiles, qualified };
}

export function extractNormalizedMentions(text: string): Set<string> {
  const { bare, profiles, qualified } = parseAgentMentions(text);
  return new Set([...bare, ...profiles, ...qualified]);
}

export function ambiguousAgentMention(
  mentions: ReturnType<typeof parseAgentMentions>,
  members: readonly AgentSession[],
  sessions: readonly AgentSession[],
): string | undefined {
  for (const token of new Set([...mentions.profiles, ...mentions.bare])) {
    let matches = sessions.filter(s => s.boardProfile?.toLowerCase() === token);
    if (mentions.bare.has(token) && token !== "all") {
      const namedMembers = members.filter(s => s.name.toLowerCase() === token);
      matches = [...new Set([...namedMembers, ...matches])];
      if (matches.length === 0) matches = sessions.filter(s => s.name.toLowerCase() === token);
    }
    if (new Set(matches.map(s => s.id)).size > 1) {
      return "Ambiguous agent @" + token + ". Choose " + describeSessionChoices(matches) + ".";
    }
  }
  return undefined;
}

export interface HumanMessageRecipientInput {
  text: string;
  /** Conversation kind & identity (`team`, `group`, `standalone`, `other`). */
  conversationKind: "team" | "group" | "standalone" | "other";
  conversationId?: string;
  /** True when replying inside an existing thread rather than posting a new root. */
  isThreadReply?: boolean;
  /** All known sessions across the workspace (running AND stopped, optionally including assistant). */
  allSessions: readonly AgentSession[];
  /** All teams (used to resolve `@<team>` mentions and home labels). */
  teams: readonly Team[];
  /** Current members of this conversation (team members, group members, or `[soloSession]`). */
  participants: readonly AgentSession[];
  /** Manual point-person override for this conversation, if any. */
  pointPersonOverrideId?: string;
  /** Configurable point-person ranking. */
  pointPersonRanking?: PointPersonRankingConfig;
  /** Lowercase profiles explicitly removed as guests from this thread. */
  removedGuestProfiles?: ReadonlySet<string>;
  /** Lowercase profiles that participated in this thread (for non-team/group threads). */
  threadParticipantProfiles?: ReadonlySet<string>;
  /** Lowercase profile of the agent that authored an open decision/question root, if applicable. */
  decisionAuthorProfile?: string;
  /** Shared per-(host, harness[, bucket]) quota states for point-person failover. */
  harnessQuotas?: Record<string, HarnessQuotaState>;
  /** Quota bucket keys currently undergoing a post-reset recovery probe. */
  probingQuotaKeys?: ReadonlySet<string> | readonly string[];
  /** Remote host aliases that are currently disconnected/offline. */
  disconnectedHosts?: ReadonlySet<string>;
}

export interface HumanMessageRecipientResult {
  ambiguity?: string;
  /** Routing mode that produced this exclusive recipient set. */
  mode:
    | "all"
    | "mention"
    | "decision_author"
    | "point_person"
    | "waiting_point_person"
    | "thread_participants"
    | "none";
  /** Running sessions that WILL receive this message (deduplicated). */
  recipients: AgentSession[];
  /** True when all running members of a team/group are temporarily unavailable and the message is held. */
  waitingForPointPerson?: boolean;
  /** True when all members of a team/group are explicitly stopped and the message is saved/held until one starts. */
  allStopped?: boolean;
  /** Detailed point-person resolution when routing a team/group role-addressed message. */
  pointPerson?: ResolvedPointPerson;
  /** Explicitly addressed sessions that are currently stopped/unavailable (never redirected!). */
  stoppedTargets: AgentSession[];
  /** Running recipients that are busy/blocked/attached so the message will queue/hold. */
  queuedTargets: AgentSession[];
  /** Running outside-conversation sessions invited as thread guests by an explicit mention. */
  guestInvites: Array<{ session: AgentSession; homeLabel: string }>;
  /** Previously removed thread guests being explicitly re-invited by this message. */
  reinvitedGuestProfiles: string[];
}

export function isSessionBusyOrHeld(session: AgentSession): boolean {
  return (
    session.status === "working" ||
    session.status === "waiting_for_input" ||
    session.attachedClients > 0
  );
}

/**
 * Single authoritative recipient resolution function used by BOTH `BoardRouter.evaluateWakeups`
 * (daemon delivery) AND `resolveComposerAudience` (live TUI composer preview).
 *
 * Guarantees the UI label and daemon delivery NEVER disagree:
 * - Qualified `@hq2/<profile>` never wakes the `hq2` assistant.
 * - Addressing a stopped agent never silently falls back to the point person.
 * - `@all` addresses every currently running conversation member once.
 * - Unmentioned replies to an open agent decision go to the asking agent, not the point person.
 * - Unmentioned replies in non-team/group threads wake active non-removed thread participants.
 * - Unmentioned posts/replies in team/group conversations wake ONLY the point person.
 */
export function resolveHumanMessageRecipients(
  input: HumanMessageRecipientInput,
): HumanMessageRecipientResult {
  const mentions = parseAgentMentions(input.text);
  const ambiguity = ambiguousAgentMention(mentions, input.participants, input.allSessions);
  if (ambiguity) {
    return { mode: "none", ambiguity, recipients: [], stoppedTargets: [], queuedTargets: [], guestInvites: [], reinvitedGuestProfiles: [] };
  }
  const memberIds = new Set(input.participants.map((p) => p.id));
  const teamsById = new Map(input.teams.map((t) => [t.id, t]));
  const removed = input.removedGuestProfiles ?? new Set<string>();

  const recipientsMap = new Map<string, AgentSession>();
  const stoppedMap = new Map<string, AgentSession>();
  const guestInvites: Array<{ session: AgentSession; homeLabel: string }> = [];
  const reinvitedGuestProfiles: string[] = [];

  const isRunning = (s: AgentSession) => s.desiredState === "running" && s.status !== "stopped";

  const hasAll = mentions.bare.has("all") && (input.conversationKind === "team" || input.conversationKind === "group");
  if (hasAll) {
    for (const member of input.participants) {
      if (isRunning(member)) {
        recipientsMap.set(member.id, member);
      }
    }
  }

  // Match explicit mentions against ALL sessions (running + stopped) so stopped targets are never redirected!
  let matchedExplicitIntent = hasAll;
  for (const s of input.allSessions) {
    if (s.kind === "work") continue;
    const profileLower = s.boardProfile?.toLowerCase();
    const nameLower = s.name.toLowerCase();
    const team = s.teamId ? teamsById.get(s.teamId) : undefined;
    const teamNameLower = team?.name.toLowerCase();
    const isMember = memberIds.has(s.id);

    const teamMention = Boolean(
      teamNameLower &&
        s.kind !== "assistant" &&
        (mentions.bare.has(teamNameLower) || mentions.qualified.has(`team/${teamNameLower}`)),
    );
    const assistantMention = s.kind === "assistant" && mentions.bare.has("hq2");
    const profileMention = profileLower !== undefined && (mentions.profiles.has(profileLower) || mentions.bare.has(profileLower));
    const memberBareMention = isMember && mentions.bare.has(nameLower);

    if (!profileMention && !teamMention && !assistantMention && !memberBareMention) continue;
    matchedExplicitIntent = true;

    if (!isRunning(s)) {
      // Only mark stopped on direct profile/name/assistant mention (not broad @team where others run)
      if (profileMention || assistantMention || memberBareMention) {
        stoppedMap.set(s.id, s);
      }
      continue;
    }

    if (profileLower && removed.has(profileLower) && !reinvitedGuestProfiles.includes(profileLower)) {
      reinvitedGuestProfiles.push(profileLower);
    }

    if (!recipientsMap.has(s.id)) {
      recipientsMap.set(s.id, s);
      if (!isMember && (input.conversationKind === "team" || input.conversationKind === "group")) {
        const homeLabel =
          s.kind === "assistant"
            ? "hq2 assistant"
            : team
              ? `#${team.name} · ${s.host}`
              : `standalone · ${s.host}`;
        guestInvites.push({ session: s, homeLabel });
      }
    }
  }

  if (matchedExplicitIntent) {
    const recipients = [...recipientsMap.values()];
    return {
      mode: hasAll && guestInvites.length === 0 ? "all" : "mention",
      recipients,
      stoppedTargets: [...stoppedMap.values()],
      queuedTargets: recipients.filter(isSessionBusyOrHeld),
      guestInvites,
      reinvitedGuestProfiles,
    };
  }

  // No explicit mention:
  // 1. Replying to an open agent decision/question -> wake the asking agent!
  if (input.isThreadReply && input.decisionAuthorProfile) {
    const targetProf = input.decisionAuthorProfile.toLowerCase();
    const authorSession = input.allSessions.find(
      (s) => s.boardProfile?.toLowerCase() === targetProf,
    );
    if (authorSession) {
      if (isRunning(authorSession)) {
        return {
          mode: "decision_author",
          recipients: [authorSession],
          stoppedTargets: [],
          queuedTargets: isSessionBusyOrHeld(authorSession) ? [authorSession] : [],
          guestInvites: [],
          reinvitedGuestProfiles: [],
        };
      }
      return {
        mode: "decision_author",
        recipients: [],
        stoppedTargets: [authorSession],
        queuedTargets: [],
        guestInvites: [],
        reinvitedGuestProfiles: [],
      };
    }
  }

  // 2. Standalone conversation -> wake that standalone agent directly
  if (input.conversationKind === "standalone") {
    const solo = input.participants[0];
    if (!solo) {
      return {
        mode: "none",
        recipients: [],
        stoppedTargets: [],
        queuedTargets: [],
        guestInvites: [],
        reinvitedGuestProfiles: [],
      };
    }
    if (!isRunning(solo)) {
      return {
        mode: "point_person",
        recipients: [],
        stoppedTargets: [solo],
        queuedTargets: [],
        guestInvites: [],
        reinvitedGuestProfiles: [],
      };
    }
    return {
      mode: "point_person",
      recipients: [solo],
      stoppedTargets: [],
      queuedTargets: isSessionBusyOrHeld(solo) ? [solo] : [],
      guestInvites: [],
      reinvitedGuestProfiles: [],
    };
  }

  // 3. Team or Group conversation -> wake ONLY the conversation's effective point person (or hold if all unavailable)
  if (input.conversationKind === "team" || input.conversationKind === "group") {
    const details = resolveConversationPointPersonDetails({
      conversationId: input.conversationId ?? "",
      participants: input.participants,
      overrideSessionId: input.pointPersonOverrideId,
      ranking: input.pointPersonRanking,
      harnessQuotas: input.harnessQuotas,
      probingQuotaKeys: input.probingQuotaKeys,
      disconnectedHosts: input.disconnectedHosts,
    });
    if (details.effective && isRunning(details.effective)) {
      return {
        mode: "point_person",
        recipients: [details.effective],
        stoppedTargets: [],
        queuedTargets: isSessionBusyOrHeld(details.effective) ? [details.effective] : [],
        guestInvites: [],
        reinvitedGuestProfiles: [],
        pointPerson: details,
      };
    }
    if (details.waitingForPointPerson) {
      return {
        mode: "waiting_point_person",
        recipients: [],
        waitingForPointPerson: true,
        stoppedTargets: [],
        queuedTargets: [],
        guestInvites: [],
        reinvitedGuestProfiles: [],
        pointPerson: details,
      };
    }
    if (details.allStopped) {
      return {
        mode: "waiting_point_person",
        recipients: [],
        waitingForPointPerson: true,
        allStopped: true,
        stoppedTargets: details.designated ? [details.designated] : [],
        queuedTargets: [],
        guestInvites: [],
        reinvitedGuestProfiles: [],
        pointPerson: details,
      };
    }
    return {
      mode: "none",
      recipients: [],
      stoppedTargets: details.designated ? [details.designated] : [],
      queuedTargets: [],
      guestInvites: [],
      reinvitedGuestProfiles: [],
      pointPerson: details,
    };
  }

  // 4. Thread outside a team/group channel (e.g. #decisions, standalone Board thread) -> wake active non-removed participants
  if (input.isThreadReply && input.threadParticipantProfiles && input.threadParticipantProfiles.size > 0) {
    const recs: AgentSession[] = [];
    for (const s of input.allSessions) {
      if (!isRunning(s) || !s.boardProfile) continue;
      const prof = s.boardProfile.toLowerCase();
      if (input.threadParticipantProfiles.has(prof) && !removed.has(prof)) {
        recs.push(s);
      }
    }
    return {
      mode: recs.length > 0 ? "thread_participants" : "none",
      recipients: recs,
      stoppedTargets: [],
      queuedTargets: recs.filter(isSessionBusyOrHeld),
      guestInvites: [],
      reinvitedGuestProfiles: [],
    };
  }

  return {
    mode: "none",
    recipients: [],
    stoppedTargets: [],
    queuedTargets: [],
    guestInvites: [],
    reinvitedGuestProfiles: [],
  };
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
