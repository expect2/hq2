import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  JevConfig,
  MentionSuggestionResult,
  MentionSuggestionsConfig,
  MentionSuggestionsScope,
  Team,
} from "../shared/protocol.js";
import { resolveJevApiKey } from "../shared/jev.js";
import {
  computeEligibleMentionRosterKey,
  DEFAULT_MENTION_SUGGESTIONS_SCOPE,
  DEFAULT_MENTION_SUGGESTIONS_THRESHOLD,
  isEligibleMentionMember,
  isMentionSuggestDraftEligible,
} from "../shared/mention-suggest.js";
import { ambiguousAgentMention, parseAgentMentions } from "../shared/workspace.js";

export const DEFAULT_JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_MODEL = "jev-1.14.0";
export const JEV_TIMEOUT_MS = 2_000;

export const HYBRID_ROOT_MAX_CHARS = 1_200;
export const HYBRID_RECENT_FULL_TURNS = 12;
export const HYBRID_FULL_TURN_MAX_CHARS = 2_200;
export const HYBRID_OLDER_MAX_TURNS = 120;
export const HYBRID_OLDER_TURN_MAX_CHARS = 340;
export const HYBRID_TOTAL_HISTORY_BUDGET = 42_000;
export const CODE_BLOCK_COMPACT_THRESHOLD = 260;

export type MentionFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface AliasedSeat {
  alias: string;
  session: AgentSession;
  isDefaultLead: boolean;
}

export interface RedactionContext {
  activeSeats: AliasedSeat[];
  /** Dynamic identifiers (team names, member names/profiles, paired humans, etc.) mapped to safe placeholders. */
  replacements: Array<{ literal: string; replacement: string; isMentionOnly?: boolean }>;
  /** Sensitive literals that must NEVER appear in the serialized outgoing Jev payload. */
  forbiddenLiterals: string[];
  /** Raw secret tokens (e.g. API key) that must NEVER appear verbatim anywhere. */
  forbiddenSecrets: string[];
}

export interface CleanCheckResult {
  clean: boolean;
  reason?: string;
}

export interface MentionSuggestEngineInput {
  config?: MentionSuggestionsConfig;
  jevConfig?: JevConfig;
  env?: NodeJS.ProcessEnv;
  team: Team;
  allTeams: readonly Team[];
  allSessions: readonly AgentSession[];
  teamMembers: readonly AgentSession[];
  /** Live getter invoked again after the Jev response returns to verify the predicted seat is still active. */
  getLiveTeamMembers?: () => readonly AgentSession[];
  /** Active/recent ephemeral helper sessions for this team. */
  teamHelpers?: readonly AgentSession[];
  /** Recent thread summaries in the team channel (for teammate recent-threads context). */
  recentThreads?: readonly BoardThreadSummary[];
  /** Current thread's messages (root + replies), if replying in an existing thread. */
  threadMessages?: readonly BoardMessage[];
  /** Current effective point person (default lead) session ID for this team. */
  pointPersonId?: string;
  /** Live getter for point person ID after Jev returns. */
  getLivePointPersonId?: () => string | undefined;
  /** Paired human handles/actor IDs and signed-in Board user for generic redaction. */
  pairedHumanHandles?: readonly string[];
  pairedHumanActorIds?: readonly string[];
  humanUsernames?: readonly string[];
  draft: string;
  nowMs?: number;
  timeoutMs?: number;
  fetchImpl?: MentionFetchLike;
}

const ROUTING_LINE_RE =
  /@Agent-[A-Z]\b|\b(?:question|decision|review|assign|assigned|waiting|handoff|blocker|blocked|approve|approval)\b|\?/i;

const FORBIDDEN_PATH_RE = /(?:\/private\/tmp\/|\/tmp\/|\/Users\/|\/home\/|~\/)/;
const FORBIDDEN_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const FORBIDDEN_IPV4_RE =
  /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/;
const FORBIDDEN_SECRET_RE =
  /(?:\bsk-[A-Za-z0-9_-]{3,}|\bghp_[A-Za-z0-9_]+|\bxox[baprs]-[A-Za-z0-9-]+|\bBearer\b|\bAKIA[0-9A-Z]+|PRIVATE KEY|\bvcp_[A-Za-z0-9_-]+)/i;
const FORBIDDEN_HQ2_MENTION_RE = /@hq2\/[A-Za-z0-9._/-]+/i;
const FORBIDDEN_MSG_ID_RE = /\bmsg_[A-Za-z0-9_-]+/;
const FORBIDDEN_MODEL_RE =
  /\b(?:claude|codex|gemini|antigravity|agy|opus|sonnet|haiku)(?:[-_][a-z0-9._-]+)*\b|\bgpt-[a-z0-9._-]+/i;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildLiteralBoundaryRegex(literal: string): RegExp {
  const escaped = escapeRegex(literal);
  const startsWord = /^[A-Za-z0-9_]/.test(literal);
  const endsWord = /[A-Za-z0-9_]$/.test(literal);
  const prefix = startsWord ? "(?<![A-Za-z0-9_])" : "";
  const suffix = endsWord ? "(?![A-Za-z0-9_])" : "";
  return new RegExp(`${prefix}${escaped}${suffix}`, "gi");
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Compacts fenced code blocks longer than 260 chars to `[code]` and markdown tables to `[table]`.
 */
export function compactMarkdownForHistory(raw: string): string {
  // 1. Compact large fenced code blocks (>260 chars)
  const withCompactCode = raw.replace(/(```|~~~)[\s\S]*?\1/g, (block) =>
    block.length > CODE_BLOCK_COMPACT_THRESHOLD ? "[code]" : block,
  );

  // 2. Compact markdown tables (consecutive pipe rows containing a separator line like | --- | --- |)
  const lines = withCompactCode.split("\n");
  const out: string[] = [];
  const isPipeRow = (line: string) => line.includes("|") && /^\s*\|?.+\|.+\|?\s*$/.test(line);
  const isTableSep = (line: string) =>
    /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

  let i = 0;
  while (i < lines.length) {
    if (isPipeRow(lines[i]!) && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      let j = i + 2;
      while (j < lines.length && isPipeRow(lines[j]!) && lines[j]!.trim().length > 0) {
        j += 1;
      }
      out.push("[table]");
      i = j;
      continue;
    }
    out.push(lines[i]!);
    i += 1;
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Smart-trims an older history turn to <=340 chars: keeps head, routing lines
 * (mentions, questions, decisions, reviews, assignments, waiting), and tail.
 */
export function smartTrimOlderTurn(raw: string, maxChars = HYBRID_OLDER_TURN_MAX_CHARS): string {
  const compacted = compactMarkdownForHistory(raw);
  if (compacted.length <= maxChars) return compacted;

  const lines = compacted
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return "";
  if (lines.length === 1) return truncateText(lines[0]!, maxChars);

  const head = truncateText(lines[0]!, Math.min(110, Math.floor(maxChars * 0.35)));
  const tailRaw = lines[lines.length - 1]!;
  const tail =
    tailRaw === lines[0]
      ? ""
      : truncateText(tailRaw, Math.min(100, Math.floor(maxChars * 0.32)));

  const routing: string[] = [];
  const seen = new Set<string>([head, tail]);
  for (let idx = 1; idx < lines.length - 1; idx += 1) {
    const line = lines[idx]!;
    if (ROUTING_LINE_RE.test(line)) {
      const clipped = truncateText(line, 120);
      if (!seen.has(clipped)) {
        seen.add(clipped);
        routing.push(clipped);
      }
    }
  }

  const parts: string[] = [head];
  let used = head.length;
  const tailReserve = tail ? tail.length + 3 : 0; // " | " + tail

  for (const r of routing) {
    const sep = " | ";
    if (used + sep.length + r.length + tailReserve <= maxChars) {
      parts.push(r);
      used += sep.length + r.length;
    } else {
      const remaining = maxChars - used - sep.length - tailReserve;
      if (remaining >= 24) {
        parts.push(truncateText(r, remaining));
        used += sep.length + remaining;
      }
      break;
    }
  }

  if (tail && used + 3 + tail.length <= maxChars) {
    parts.push(tail);
  }

  return truncateText(parts.join(" | "), maxChars);
}

/**
 * Dynamically maps the team's active eligible persistent members to `Agent-A..Z`
 * with zero hardcoding, tracking which seat is the current point person (default lead).
 */
export function buildAliasedRoster(
  teamMembers: readonly AgentSession[],
  pointPersonId?: string,
): AliasedSeat[] {
  const eligible = teamMembers
    .filter(isEligibleMentionMember)
    .slice()
    .sort((a, b) => {
      if (a.id === pointPersonId && b.id !== pointPersonId) return -1;
      if (b.id === pointPersonId && a.id !== pointPersonId) return 1;
      const cmpCreated = (a.createdAt || "").localeCompare(b.createdAt || "");
      if (cmpCreated !== 0) return cmpCreated;
      return a.id.localeCompare(b.id);
    })
    .slice(0, 26);

  return eligible.map((session, idx) => ({
    alias: `Agent-${String.fromCharCode(65 + idx)}`,
    session,
    isDefaultLead: Boolean(pointPersonId && session.id === pointPersonId),
  }));
}

/**
 * Builds the dynamic redaction map and fail-closed verification list from live daemon state.
 */
export function buildRedactionContext(params: {
  activeSeats: AliasedSeat[];
  currentTeam: Team;
  allTeams: readonly Team[];
  allSessions: readonly AgentSession[];
  threadMessages?: readonly BoardMessage[];
  pairedHumanHandles?: readonly string[];
  pairedHumanActorIds?: readonly string[];
  humanUsernames?: readonly string[];
  apiKey?: string;
}): RedactionContext {
  const replacements: Array<{ literal: string; replacement: string; isMentionOnly?: boolean }> = [];
  const forbiddenSet = new Set<string>();
  const forbiddenSecrets: string[] = [];

  if (params.apiKey && params.apiKey.trim().length > 0) {
    forbiddenSecrets.push(params.apiKey.trim());
  }

  const addForbidden = (raw?: string | null) => {
    const clean = raw?.trim();
    if (!clean || clean.length < 2) return;
    if (/^Agent-[A-Z]$/i.test(clean) || clean.toUpperCase() === "ALL") return;
    forbiddenSet.add(clean);
  };

  const seatBySessionId = new Map<string, AliasedSeat>();
  for (const seat of params.activeSeats) {
    seatBySessionId.set(seat.session.id, seat);
    const name = seat.session.name.trim();
    const profile = seat.session.boardProfile?.trim();
    if (profile) {
      replacements.push({ literal: `@hq2/${profile}`, replacement: `@${seat.alias}`, isMentionOnly: true });
      replacements.push({ literal: `@${profile}`, replacement: `@${seat.alias}`, isMentionOnly: true });
      replacements.push({ literal: profile, replacement: seat.alias });
      addForbidden(profile);
    }
    if (name) {
      replacements.push({ literal: `@hq2/${name}`, replacement: `@${seat.alias}`, isMentionOnly: true });
      replacements.push({ literal: `@${name}`, replacement: `@${seat.alias}`, isMentionOnly: true });
      replacements.push({ literal: name, replacement: seat.alias });
      addForbidden(name);
    }
    if (seat.session.id) {
      replacements.push({ literal: seat.session.id, replacement: seat.alias });
      addForbidden(seat.session.id);
    }
  }

  // Inactive / other sessions (including assistants, stopped teammates, external sessions, helpers)
  let inactivePeerIdx = 1;
  let helperIdx = 1;
  for (const s of params.allSessions) {
    if (seatBySessionId.has(s.id)) continue;
    const tag =
      s.kind === "work"
        ? `Helper-${helperIdx++}`
        : s.kind === "assistant"
          ? "Assistant"
          : `Peer-${inactivePeerIdx++}`;
    const name = s.name?.trim();
    const profile = s.boardProfile?.trim();
    if (profile) {
      replacements.push({ literal: `@hq2/${profile}`, replacement: `@${tag}`, isMentionOnly: true });
      replacements.push({ literal: `@${profile}`, replacement: `@${tag}`, isMentionOnly: true });
      replacements.push({ literal: profile, replacement: tag });
      addForbidden(profile);
    }
    if (name && name.toLowerCase() !== "hq2") {
      replacements.push({ literal: `@hq2/${name}`, replacement: `@${tag}`, isMentionOnly: true });
      replacements.push({ literal: `@${name}`, replacement: `@${tag}`, isMentionOnly: true });
      replacements.push({ literal: name, replacement: tag });
      addForbidden(name);
    }
    if (s.work?.workId) {
      replacements.push({ literal: s.work.workId, replacement: tag });
      addForbidden(s.work.workId);
    }
    if (s.id) {
      replacements.push({ literal: s.id, replacement: tag });
      addForbidden(s.id);
    }
  }

  // All live team names & board channels
  for (const team of params.allTeams) {
    const label = team.id === params.currentTeam.id ? "Workspace" : "OtherWorkspace";
    const tName = team.name?.trim();
    if (tName) {
      replacements.push({ literal: `#${tName}`, replacement: `#${label}`, isMentionOnly: true });
      replacements.push({ literal: `@${tName}`, replacement: `@${label}`, isMentionOnly: true });
      replacements.push({ literal: tName, replacement: label });
      addForbidden(tName);
    }
    const ch = team.boardChannel?.trim().replace(/^#/, "");
    if (ch) {
      replacements.push({ literal: `#${ch}`, replacement: `#${label}`, isMentionOnly: true });
      replacements.push({ literal: ch, replacement: label });
      addForbidden(ch);
      const tail = ch.replace(/^hq\//i, "");
      if (tail && tail !== ch) {
        replacements.push({ literal: tail, replacement: label });
        addForbidden(tail);
      }
    }
  }

  // Paired human names / handles / actor IDs & Board user handles
  const humanTokens = new Set<string>();
  for (const h of params.pairedHumanHandles ?? []) {
    const clean = h.trim().replace(/^@/, "");
    if (clean) humanTokens.add(clean);
  }
  for (const a of params.pairedHumanActorIds ?? []) {
    const clean = a.trim();
    if (clean) humanTokens.add(clean);
  }
  for (const u of params.humanUsernames ?? []) {
    const clean = u.trim().replace(/^@/, "");
    if (clean) humanTokens.add(clean);
  }
  for (const msg of params.threadMessages ?? []) {
    const by = msg.by;
    if (!by) continue;
    for (const candidate of [by.name, by.handle, by.profile, by.email, by.actor, by.id]) {
      const clean = candidate?.trim();
      if (!clean) continue;
      // Skip if already mapped as a known session
      const alreadySession = params.allSessions.some(
        (s) =>
          s.name.toLowerCase() === clean.toLowerCase() ||
          s.boardProfile?.toLowerCase() === clean.toLowerCase() ||
          s.id.toLowerCase() === clean.toLowerCase(),
      );
      if (!alreadySession && clean.toLowerCase() !== "human" && clean.toLowerCase() !== "you") {
        humanTokens.add(clean.replace(/^@/, ""));
      }
    }
  }
  for (const token of humanTokens) {
    if (token.length < 2) continue;
    replacements.push({ literal: `@${token}`, replacement: "@Human", isMentionOnly: true });
    replacements.push({ literal: token, replacement: "Human" });
    addForbidden(token);
  }

  // Sort longest-first so qualified profiles (`hq2-team-agent`) replace before bare substrings (`agent`)
  replacements.sort((a, b) => b.literal.length - a.literal.length);

  return {
    activeSeats: params.activeSeats,
    replacements,
    forbiddenLiterals: [...forbiddenSet].sort((a, b) => b.length - a.length),
    forbiddenSecrets,
  };
}

/**
 * Scrubs all sensitive patterns and live workspace identifiers from text destined for Jev.
 */
export function redactTextForJev(raw: string, ctx: RedactionContext): string {
  if (!raw) return "";
  let out = raw;

  // 1. Replace raw secrets first (API key if somehow present + private keys + known secret formats)
  for (const secret of ctx.forbiddenSecrets) {
    if (secret.length >= 4) {
      out = out.split(secret).join("[secret]");
    }
  }
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
    "[secret]",
  );
  out = out.replace(/PRIVATE KEY/gi, "[secret]");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "[secret]");
  out = out.replace(/\bBearer\b/gi, "[auth]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{3,}/gi, "[secret]");
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]+/gi, "[secret]");
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]+/gi, "[secret]");
  out = out.replace(/\bAKIA[0-9A-Z]+/gi, "[secret]");
  out = out.replace(/\bvcp_[A-Za-z0-9_-]+/gi, "[secret]");

  // 2. Replace explicit @mention forms of known active seats / peers / teams BEFORE generic @hq2 scrubbing
  for (const item of ctx.replacements) {
    if (!item.isMentionOnly) continue;
    out = out.replace(buildLiteralBoundaryRegex(item.literal), item.replacement);
  }

  // 3. Scrub emails, filesystem paths, IPs, remaining @hq2/... mentions, msg_... IDs
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
  out = out.replace(/\/private\/tmp(?:\/[^\s"'`<>)}\]]*)?/g, "[path]");
  out = out.replace(/\/tmp(?:\/[^\s"'`<>)}\]]*)?/g, "[path]");
  out = out.replace(/\/Users(?:\/[^\s"'`<>)}\]]*)?/g, "[path]");
  out = out.replace(/\/home(?:\/[^\s"'`<>)}\]]*)?/g, "[path]");
  out = out.replace(/~\/[^\s"'`<>)}\]]*/g, "[path]");
  out = out.replace(new RegExp(FORBIDDEN_IPV4_RE.source, "g"), "[ip]");
  out = out.replace(/@hq2\/[A-Za-z0-9._/-]+/gi, "[mention]");
  out = out.replace(/\bmsg_[A-Za-z0-9_-]+/g, "[msg-id]");

  // 4. Scrub model names (global + case-insensitive)
  out = out.replace(new RegExp(FORBIDDEN_MODEL_RE.source, "gi"), "[model]");

  // 5. Replace all remaining dynamic live names (team names, member names/profiles, human names/handles)
  for (const item of ctx.replacements) {
    if (item.isMentionOnly) continue;
    out = out.replace(buildLiteralBoundaryRegex(item.literal), item.replacement);
  }

  return out;
}

/**
 * Fail-closed guard executed on the exact serialized JSON payload right before sending to Jev.
 * If ANY sensitive pattern or live workspace/member/human identifier remains, aborts cleanly.
 */
export function assertCleanForJev(
  serializedPayload: string,
  ctx: RedactionContext,
): CleanCheckResult {
  for (const secret of ctx.forbiddenSecrets) {
    if (secret.length >= 4 && serializedPayload.includes(secret)) {
      return { clean: false, reason: "api_key_leaked" };
    }
  }
  if (FORBIDDEN_PATH_RE.test(serializedPayload)) {
    return { clean: false, reason: "path_leaked" };
  }
  if (FORBIDDEN_EMAIL_RE.test(serializedPayload)) {
    return { clean: false, reason: "email_leaked" };
  }
  if (FORBIDDEN_IPV4_RE.test(serializedPayload)) {
    return { clean: false, reason: "ip_leaked" };
  }
  if (FORBIDDEN_SECRET_RE.test(serializedPayload)) {
    return { clean: false, reason: "secret_leaked" };
  }
  if (FORBIDDEN_HQ2_MENTION_RE.test(serializedPayload)) {
    return { clean: false, reason: "hq2_mention_leaked" };
  }
  if (FORBIDDEN_MSG_ID_RE.test(serializedPayload)) {
    return { clean: false, reason: "msg_id_leaked" };
  }
  if (FORBIDDEN_MODEL_RE.test(serializedPayload)) {
    return { clean: false, reason: "model_name_leaked" };
  }

  for (const literal of ctx.forbiddenLiterals) {
    if (buildLiteralBoundaryRegex(literal).test(serializedPayload)) {
      return { clean: false, reason: `dynamic_identifier_leaked:${literal.length}` };
    }
  }

  return { clean: true };
}

function resolveAliasedAuthor(msg: BoardMessage, ctx: RedactionContext): string {
  const by = msg.by;
  if (!by) return "Human";
  const candidates = [by.profile, by.name, by.handle, by.id]
    .map((v) => v?.trim().replace(/^@?(?:hq2\/)?/i, "").toLowerCase())
    .filter((v): v is string => Boolean(v));

  for (const c of candidates) {
    for (const seat of ctx.activeSeats) {
      if (
        seat.session.name.toLowerCase() === c ||
        seat.session.boardProfile?.toLowerCase() === c ||
        seat.session.id.toLowerCase() === c
      ) {
        return seat.alias;
      }
    }
  }
  if (by.profile && by.profile.trim().length > 0 && !by.external) {
    const redacted = redactTextForJev(by.profile, ctx).trim();
    return redacted || "Peer";
  }
  return "Human";
}

/**
 * Builds the Hybrid History Window strictly before `nowMs`:
 * - Root up to 1,200 chars
 * - Last 12 prior turns in full (compact fenced code >260 chars to [code] & tables to [table], cap 2,200 chars each)
 * - Up to 120 older turns smart-trimmed (<=340 chars each)
 * - Total history budget: 42,000 chars.
 */
export function buildHybridHistoryWindow(
  messages: readonly BoardMessage[],
  ctx: RedactionContext,
  nowMs = Date.now(),
): string {
  if (!messages || messages.length === 0) return "";

  // Strictly before now
  const eligible = messages
    .map((msg, idx) => ({ msg, idx, ts: Date.parse(msg.createdAt) }))
    .filter((entry) => !Number.isFinite(entry.ts) || entry.ts < nowMs)
    .sort((a, b) => {
      if (Number.isFinite(a.ts) && Number.isFinite(b.ts) && a.ts !== b.ts) {
        return a.ts - b.ts;
      }
      return a.idx - b.idx;
    })
    .map((entry) => entry.msg);

  if (eligible.length === 0) return "";

  const root = eligible[0]!;
  const rootAuthor = resolveAliasedAuthor(root, ctx);
  const rootBody = truncateText(
    compactMarkdownForHistory(redactTextForJev(root.text, ctx)),
    HYBRID_ROOT_MAX_CHARS,
  );
  const rootBlock = `[ROOT] ${rootAuthor}: ${rootBody}`;

  const priorTurns = eligible.slice(1);
  if (priorTurns.length === 0) {
    return truncateText(rootBlock, HYBRID_TOTAL_HISTORY_BUDGET);
  }

  const splitIdx = Math.max(0, priorTurns.length - HYBRID_RECENT_FULL_TURNS);
  const recentRaw = priorTurns.slice(splitIdx);
  const olderRaw = priorTurns.slice(0, splitIdx).slice(-HYBRID_OLDER_MAX_TURNS);

  const recentBlocks = recentRaw.map((m, i) => {
    const author = resolveAliasedAuthor(m, ctx);
    const body = truncateText(
      compactMarkdownForHistory(redactTextForJev(m.text, ctx)),
      HYBRID_FULL_TURN_MAX_CHARS,
    );
    const turnNum = splitIdx + i + 1;
    return `[T${turnNum}] ${author}: ${body}`;
  });

  const olderBlocks = olderRaw.map((m, i) => {
    const author = resolveAliasedAuthor(m, ctx);
    const body = smartTrimOlderTurn(redactTextForJev(m.text, ctx), HYBRID_OLDER_TURN_MAX_CHARS);
    const turnNum = Math.max(0, splitIdx - olderRaw.length) + i + 1;
    return `[T${turnNum}] ${author}: ${body}`;
  });

  // Fit within 42,000-char total budget: prioritize root + last 12 full turns, then most-recent older turns
  const recentSection = recentBlocks.join("\n");
  const baseLength = rootBlock.length + (recentSection ? 1 + recentSection.length : 0);

  if (baseLength >= HYBRID_TOTAL_HISTORY_BUDGET) {
    const combined = recentSection ? `${rootBlock}\n${recentSection}` : rootBlock;
    return truncateText(combined, HYBRID_TOTAL_HISTORY_BUDGET);
  }

  let remaining = HYBRID_TOTAL_HISTORY_BUDGET - baseLength;
  const keptOlderReversed: string[] = [];
  for (let i = olderBlocks.length - 1; i >= 0; i -= 1) {
    const block = olderBlocks[i]!;
    const cost = block.length + 1; // leading "\n"
    if (cost <= remaining) {
      keptOlderReversed.push(block);
      remaining -= cost;
    } else {
      break;
    }
  }
  keptOlderReversed.reverse();

  const sections: string[] = [rootBlock];
  if (keptOlderReversed.length > 0) {
    sections.push(keptOlderReversed.join("\n"));
  }
  if (recentSection) {
    sections.push(recentSection);
  }
  return sections.join("\n");
}

function summarizeStatusForJev(status: AgentSession["status"]): string {
  switch (status) {
    case "working":
      return "working";
    case "waiting_for_input":
      return "waiting_for_input";
    case "quota_limited":
      return "quota_limited";
    case "completed":
      return "idle";
    default:
      return "inactive";
  }
}

function buildTeammateRosterSummary(
  seats: readonly AliasedSeat[],
  ctx: RedactionContext,
  teamHelpers: readonly AgentSession[],
  recentThreads: readonly BoardThreadSummary[],
): { rosterBlock: string; criteria: Record<string, string> } {
  const lines: string[] = [];
  const criteria: Record<string, string> = {};

  for (const seat of seats) {
    const s = seat.session;
    const status = summarizeStatusForJev(s.status);
    const role = s.role ? truncateText(redactTextForJev(s.role, ctx), 80) : "";

    // Active/recent helpers owned by this teammate
    const ownedHelpers = teamHelpers
      .filter((h) => h.kind === "work" && h.work && h.work.ownerSessionId === s.id)
      .sort((a, b) => (b.lastActivityAt || "").localeCompare(a.lastActivityAt || ""))
      .slice(0, 4)
      .map((h) => {
        const title = truncateText(
          redactTextForJev(h.work?.title || h.work?.brief || "helper task", ctx),
          70,
        );
        return `${title} (${h.work?.state ?? "running"})`;
      });

    // Recent threads driven by this teammate (authored root/latest reply, or activeBoardThreadId)
    const nameLower = s.name.toLowerCase();
    const profileLower = s.boardProfile?.toLowerCase();
    const activeIds = new Set<string>([
      ...(s.activeBoardThreadId ? [s.activeBoardThreadId] : []),
      ...(s.activeBoardThreadIds ?? []),
    ]);
    const drivenThreads = recentThreads
      .filter((th) => {
        if (activeIds.has(th.id)) return true;
        const rootAuthor = (th.authorBy?.profile || th.authorLabel || "")
          .replace(/^@?(?:hq2\/)?/i, "")
          .toLowerCase();
        const latestAuthor = (th.latestAuthorBy?.profile || th.latestAuthorLabel || "")
          .replace(/^@?(?:hq2\/)?/i, "")
          .toLowerCase();
        return (
          rootAuthor === nameLower ||
          latestAuthor === nameLower ||
          (profileLower !== undefined && (rootAuthor === profileLower || latestAuthor === profileLower))
        );
      })
      .slice(0, 4)
      .map((th) => truncateText(redactTextForJev(th.title || th.preview || "thread", ctx), 70));

    const parts: string[] = [
      seat.isDefaultLead ? `${seat.alias} (default lead)` : seat.alias,
      `status: ${status}`,
    ];
    if (role) parts.push(`role: ${role}`);
    if (ownedHelpers.length > 0) parts.push(`helpers: ${ownedHelpers.join("; ")}`);
    if (drivenThreads.length > 0) parts.push(`recent threads: ${drivenThreads.join("; ")}`);

    lines.push(`- ${parts.join(" | ")}`);

    const critParts: string[] = [
      seat.isDefaultLead
        ? "Default point person (receives unmentioned messages automatically)"
        : "Active teammate",
      `status ${status}`,
    ];
    if (role) critParts.push(`role ${role}`);
    if (ownedHelpers.length > 0) critParts.push(`helpers: ${ownedHelpers.join(", ")}`);
    if (drivenThreads.length > 0) critParts.push(`recent threads: ${drivenThreads.join(", ")}`);
    criteria[seat.alias] = critParts.join("; ");
  }

  criteria.ALL =
    "All active seats should weigh in or act together (group-wide question, group decision, status check, or multi-seat broadcast)";

  return { rosterBlock: lines.join("\n"), criteria };
}

function resolvePeerInsertText(
  member: AgentSession,
  teamMembers: readonly AgentSession[],
  allSessions: readonly AgentSession[],
): string {
  const bareOk = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(member.name);
  if (bareOk) {
    const parsed = parseAgentMentions(`@${member.name}`);
    const amb = ambiguousAgentMention(parsed, teamMembers, allSessions);
    if (!amb) {
      return `@${member.name} `;
    }
  }
  if (member.boardProfile && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(member.boardProfile)) {
    return `@hq2/${member.boardProfile} `;
  }
  return `@${member.name} `;
}

function parseJevChoiceResponse(payload: unknown): { choice: string; confidence: number } | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  const answers = (obj.answers ?? obj.results) as Record<string, unknown> | undefined;
  if (!answers || typeof answers !== "object") return null;

  const entry = (answers.recipient ?? Object.values(answers)[0]) as
    | Record<string, unknown>
    | undefined;
  if (!entry || typeof entry !== "object") return null;

  const choice =
    typeof entry.choice === "string"
      ? entry.choice.trim()
      : typeof entry.value === "string"
        ? entry.value.trim()
        : "";
  if (!choice) return null;

  const probs =
    entry.probabilities && typeof entry.probabilities === "object"
      ? (entry.probabilities as Record<string, unknown>)
      : undefined;

  let confidence = NaN;
  if (typeof entry.confidence === "number" && Number.isFinite(entry.confidence)) {
    confidence = entry.confidence;
  } else if (probs && typeof probs[choice] === "number" && Number.isFinite(probs[choice])) {
    confidence = probs[choice] as number;
  }

  if (!Number.isFinite(confidence)) return null;
  return { choice, confidence };
}

/**
 * Generates a single high-confidence keyboard-only mention recommendation using Jev
 * (`jev-1.14.0` via TypeSafe SystemOne). Strictly fail-closed on redaction and fails
 * silently to `null` on any disabled flag, missing key, ineligible draft, timeout, or error.
 */
export async function suggestMentionWithJev(
  input: MentionSuggestEngineInput,
): Promise<MentionSuggestionResult | null> {
  const startedAt = Date.now();
  try {
    const env = input.env ?? process.env;
    const enabled = Boolean(input.config?.enabled);
    if (!enabled) return null;

    const apiKey = resolveJevApiKey({
      env,
      config: input.jevConfig ? { jev: input.jevConfig } : undefined,
    });
    if (!apiKey) return null;

    if (!isMentionSuggestDraftEligible(input.draft)) return null;

    const thresholdRaw = input.config?.threshold;
    const threshold =
      typeof thresholdRaw === "number" && Number.isFinite(thresholdRaw)
        ? Math.max(0, Math.min(1, thresholdRaw))
        : DEFAULT_MENTION_SUGGESTIONS_THRESHOLD;

    const scope: MentionSuggestionsScope =
      input.config?.scope === "all_only" ? "all_only" : DEFAULT_MENTION_SUGGESTIONS_SCOPE;

    const activeSeats = buildAliasedRoster(input.teamMembers, input.pointPersonId);
    if (activeSeats.length < 2) return null;

    const initialRosterKey = computeEligibleMentionRosterKey(
      input.teamMembers,
      input.pointPersonId,
    );

    const redactionCtx = buildRedactionContext({
      activeSeats,
      currentTeam: input.team,
      allTeams: input.allTeams,
      allSessions: input.allSessions,
      threadMessages: input.threadMessages,
      pairedHumanHandles: input.pairedHumanHandles,
      pairedHumanActorIds: input.pairedHumanActorIds,
      humanUsernames: input.humanUsernames,
      apiKey,
    });

    const nowMs = input.nowMs ?? Date.now();
    const historyWindow = buildHybridHistoryWindow(input.threadMessages ?? [], redactionCtx, nowMs);
    const { rosterBlock, criteria } = buildTeammateRosterSummary(
      activeSeats,
      redactionCtx,
      input.teamHelpers ?? [],
      input.recentThreads ?? [],
    );

    const defaultSeat = activeSeats.find((s) => s.isDefaultLead);
    const redactedDraft = redactTextForJev(input.draft.trim(), redactionCtx);

    const stateSections: string[] = [
      "ROSTER (active seats):",
      rosterBlock,
    ];
    if (historyWindow) {
      stateSections.push("", "THREAD HISTORY (strictly before now):", historyWindow);
    }
    stateSections.push(
      "",
      defaultSeat
        ? `HUMAN UNSENT DRAFT (no @mention yet; routes to ${defaultSeat.alias} by default):`
        : "HUMAN UNSENT DRAFT (no @mention yet):",
      redactedDraft,
    );

    const requestBody = {
      model: JEV_MODEL,
      state: stateSections.join("\n"),
      questions: {
        recipient: {
          type: "choice",
          instructions:
            "Which active seat should handle the human's unsent draft message, or should it go to ALL active seats? Choose a specific seat if the draft clearly addresses that seat's area, helper, or active thread; choose ALL if every active seat should respond or act together; choose the default lead seat if no explicit mention override is needed.",
          criteria,
        },
      },
    };

    const serializedBody = JSON.stringify(requestBody);

    // Fail-closed redaction verification BEFORE any network request leaves the process
    const cleanCheck = assertCleanForJev(serializedBody, redactionCtx);
    if (!cleanCheck.clean) {
      return null;
    }

    const endpoint = env.HQ2_JEV_ENDPOINT?.trim() || DEFAULT_JEV_ENDPOINT;
    const fetchFn: MentionFetchLike | undefined =
      input.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : undefined);
    if (!fetchFn) return null;

    const timeoutMs = input.timeoutMs ?? JEV_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let rawJson: unknown;
    try {
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: serializedBody,
        signal: controller.signal,
      });
      if (!response || !response.ok) return null;
      rawJson = await response.json();
    } finally {
      clearTimeout(timer);
    }

    const parsed = parseJevChoiceResponse(rawJson);
    if (!parsed) return null;

    const { choice, confidence } = parsed;
    if (confidence < threshold) return null;

    if (scope === "all_only" && choice !== "ALL") return null;

    // Re-verify live active roster after network round-trip
    const liveTeamMembers = input.getLiveTeamMembers ? input.getLiveTeamMembers() : input.teamMembers;
    const livePointPersonId = input.getLivePointPersonId
      ? input.getLivePointPersonId()
      : input.pointPersonId;
    const liveEligible = liveTeamMembers.filter(isEligibleMentionMember);
    if (liveEligible.length < 2) return null;

    const liveRosterKey = computeEligibleMentionRosterKey(liveTeamMembers, livePointPersonId);
    const latencyMs = Math.max(0, Math.round(Date.now() - startedAt));

    if (choice === "ALL") {
      return {
        kind: "all",
        targetName: "all",
        insertText: "@all ",
        memberCount: liveEligible.length,
        confidence,
        latencyMs,
        eligibleRosterKey: liveRosterKey || initialRosterKey,
      };
    }

    const matchedSeat = activeSeats.find((s) => s.alias === choice);
    if (!matchedSeat) return null;

    // Suppress if predicted seat is already the default lead (either before or live)
    if (matchedSeat.isDefaultLead || matchedSeat.session.id === livePointPersonId) {
      return null;
    }

    // Suppress if predicted seat is no longer active
    const liveMember = liveEligible.find((m) => m.id === matchedSeat.session.id);
    if (!liveMember) return null;

    const insertText = resolvePeerInsertText(liveMember, liveTeamMembers, input.allSessions);
    return {
      kind: "peer",
      targetName: liveMember.name,
      insertText,
      confidence,
      latencyMs,
      eligibleRosterKey: liveRosterKey || initialRosterKey,
    };
  } catch {
    return null;
  }
}
