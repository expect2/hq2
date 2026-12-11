import {
  isExternalSyncActor,
  type AgentSession,
  type BoardMessage,
  type BoardThread,
  type BoardThreadSummary,
  type WorkStatus,
} from "../../shared/protocol.js";
import { normalizeChannel } from "../../daemon/board-router.js";
import { latestReplyAuthorName, resolveDisplayAuthorName, stripInlineMarkdown, threadStarterName } from "./model.js";

/**
 * Navigation model for the "threads first" workspace (UX rework, steps 1 and 2).
 *
 * A Board channel holds three different things as top-level posts, and only one of them is something the human
 * reads as a conversation:
 *
 * - a **thread**: a post from the human, or from an agent and addressed to the room (kickoffs, reports, decisions,
 *   artifact cards). These are listed, newest activity first.
 * - an **agent message**: the Board copy of `hq2 send` between agents. `sendMessageToSession` writes those as
 *   `@hq2/<profile>: <text>` (or `@<name>: <text>`) under the sender's profile, with no label. On real channels they
 *   outnumber threads 30 to 1, which buried the threads.
 * - a **notice**: a bracketed status line posted by hq2 itself, e.g. `[quota warning] ...`.
 *
 * Agent messages and notices are folded into one line under the threads.
 */
export type PostClass = "thread" | "agent-message" | "notice";

const AGENT_MESSAGE_PREFIX = /^@((?:hq2\/)?[A-Za-z0-9_.-]+):\s+/;
const NOTICE_PREFIX = /^\[[a-z][a-z0-9 _-]{1,40}\]\s/i;

export interface ClassifyOptions {
  /** Handles that mean "the human" (`you`, the Board user). A post that starts by addressing one is a thread. */
  humanHandles?: readonly string[];
  /** Threads the human has written in from this client. They stay threads whatever their shape. */
  joinedThreadIds?: ReadonlySet<string> | ReadonlyMap<string, unknown>;
}

function isHumanHandle(raw: string, humanHandles: readonly string[] | undefined): boolean {
  const cleaned = raw.replace(/^hq2\//i, "").toLowerCase();
  if (cleaned === "you" || cleaned === "human") return true;
  return (humanHandles ?? []).some((h) => h.trim().replace(/^@/, "").toLowerCase() === cleaned);
}

/** Splits the Board copy of an agent-to-agent send into its recipient and its text. */
export function parseAgentMessage(text: string): { to: string; body: string } | null {
  const trimmed = text.trimStart();
  const m = AGENT_MESSAGE_PREFIX.exec(trimmed);
  if (!m) return null;
  return { to: m[1]!, body: trimmed.slice(m[0].length) };
}

/** True when the thread's first post is written to the human by handle (`@you: ...`, `@hq2/<board user>: ...`). */
export function addressesHuman(th: BoardThreadSummary, humanHandles?: readonly string[]): boolean {
  const parsed = parseAgentMessage(th.rootText ?? th.title);
  return parsed !== null && isHumanHandle(parsed.to, humanHandles);
}

export function classifyPost(th: BoardThreadSummary, opts: ClassifyOptions = {}): PostClass {
  if (th.isHuman) return "thread";
  if (opts.joinedThreadIds?.has(th.id)) return "thread";
  const labels = th.labels ?? {};
  // Anything carrying a label was published on purpose: artifacts, decisions, review requests.
  if (Object.keys(labels).length > 0) return "thread";
  const rootText = th.rootText ?? th.title;
  const parsed = parseAgentMessage(rootText);
  if (parsed) {
    return isHumanHandle(parsed.to, opts.humanHandles) ? "thread" : "agent-message";
  }
  if (th.replyCount === 0 && NOTICE_PREFIX.test(rootText.trimStart())) return "notice";
  return "thread";
}

/**
 * One list out of the board-wide listing and the per-channel listings. The board-wide listing holds only the
 * newest posts of the whole board, so a busy channel pushes other channels' threads out of it; the per-channel
 * listings bring them back. When both know a thread, the fresher entry wins.
 */
export function mergeThreadLists(
  global: readonly BoardThreadSummary[],
  perChannel: Readonly<Record<string, readonly BoardThreadSummary[]>>,
): BoardThreadSummary[] {
  const lists = Object.values(perChannel);
  if (lists.length === 0) return global as BoardThreadSummary[];
  const byId = new Map<string, BoardThreadSummary>();
  const take = (th: BoardThreadSummary) => {
    const prev = byId.get(th.id);
    if (
      !prev ||
      th.updatedAt.localeCompare(prev.updatedAt) > 0 ||
      (th.updatedAt === prev.updatedAt && th.replyCount > prev.replyCount)
    ) {
      byId.set(th.id, th);
    }
  };
  for (const th of global) take(th);
  for (const list of lists) for (const th of list) take(th);
  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// ---------------------------------------------------------------------------------------------------------------
// Read state: what the human has seen, kept on this machine only.
// ---------------------------------------------------------------------------------------------------------------

export interface ThreadReadMark {
  /** Number of replies the human had seen when they last looked. */
  seen: number;
  /** When they last looked. */
  at: string;
  /** Reply that was at the top of the view when they left while scrolled up. */
  anchorId?: string;
  /** Rows of that reply that were already above the top of the view. */
  anchorOffset?: number;
  /** True when the human has sent a message in this thread from this client. */
  joined?: boolean;
}

export interface ReadState {
  version: 1;
  /** Posts created before this moment and never opened count as already seen. */
  baselineAt: string;
  threads: Record<string, ThreadReadMark>;
  /** The thread last open in each conversation, so opening a team returns to it. */
  lastThreadByConv: Record<string, string>;
}

export function emptyReadState(nowIso: string): ReadState {
  return { version: 1, baselineAt: nowIso, threads: {}, lastThreadByConv: {} };
}

export function parseReadState(raw: unknown, nowIso: string): ReadState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyReadState(nowIso);
  const obj = raw as Record<string, unknown>;
  const out = emptyReadState(typeof obj.baselineAt === "string" && obj.baselineAt ? obj.baselineAt : nowIso);
  if (obj.threads && typeof obj.threads === "object" && !Array.isArray(obj.threads)) {
    for (const [id, value] of Object.entries(obj.threads as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const v = value as Record<string, unknown>;
      if (typeof v.seen !== "number" || !Number.isFinite(v.seen)) continue;
      out.threads[id] = {
        seen: Math.max(0, Math.floor(v.seen)),
        at: typeof v.at === "string" ? v.at : out.baselineAt,
        ...(typeof v.anchorId === "string" && v.anchorId ? { anchorId: v.anchorId } : {}),
        ...(typeof v.anchorOffset === "number" && v.anchorOffset > 0
          ? { anchorOffset: Math.floor(v.anchorOffset) }
          : {}),
        ...(v.joined === true ? { joined: true } : {}),
      };
    }
  }
  // Older files may hold "myAccountIds" (ids this client once learned). They are ignored and not written back:
  // who wrote a message is decided by the sign-in's account id only.
  if (obj.lastThreadByConv && typeof obj.lastThreadByConv === "object" && !Array.isArray(obj.lastThreadByConv)) {
    for (const [conv, id] of Object.entries(obj.lastThreadByConv as Record<string, unknown>)) {
      // "" is kept: it records that the human left this conversation on its list of threads.
      if (typeof id === "string") out.lastThreadByConv[conv] = id;
    }
  }
  return out;
}

/**
 * Replies (and, for a thread the human never saw, the first post) that arrived since the human last looked.
 * A thread that existed before this client started keeping track counts as seen until something is added to it.
 */
export function newCountForThread(th: BoardThreadSummary, rs: ReadState): number {
  const mark = rs.threads[th.id];
  if (mark) return Math.max(0, th.replyCount - mark.seen);
  const baseline = Date.parse(rs.baselineAt);
  const created = Date.parse(th.createdAt);
  if (Number.isFinite(created) && Number.isFinite(baseline) && created > baseline) {
    return th.isHuman ? th.replyCount : th.replyCount + 1;
  }
  const updated = Date.parse(th.updatedAt);
  // Older than the baseline and never opened: we cannot count what was added, only say that something was.
  return Number.isFinite(updated) && Number.isFinite(baseline) && updated > baseline ? 1 : 0;
}

/** True when `newCountForThread` is a real count, false when it only knows that something was added. */
export function isNewCountExact(th: BoardThreadSummary, rs: ReadState): boolean {
  if (rs.threads[th.id]) return true;
  const baseline = Date.parse(rs.baselineAt);
  const created = Date.parse(th.createdAt);
  return Number.isFinite(created) && Number.isFinite(baseline) && created > baseline;
}

/**
 * Records every listed thread that has not changed since tracking started as seen at its current size, so that
 * later counts are exact. Returns the same object when there is nothing to record.
 */
export function seedReadMarks(
  rs: ReadState,
  threads: readonly BoardThreadSummary[],
  opts: ClassifyOptions = {},
): ReadState {
  const baseline = Date.parse(rs.baselineAt);
  if (!Number.isFinite(baseline)) return rs;
  let next: Record<string, ThreadReadMark> | null = null;
  for (const th of threads) {
    if (rs.threads[th.id]) continue;
    // Agent messages and notices are never counted as new, so they need no mark (there are hundreds of them).
    if (classifyPost(th, opts) !== "thread") continue;
    const updated = Date.parse(th.updatedAt);
    if (!Number.isFinite(updated) || updated > baseline) continue;
    next ??= { ...rs.threads };
    next[th.id] = { seen: th.replyCount, at: rs.baselineAt };
  }
  return next ? { ...rs, threads: next } : rs;
}

export function markThreadSeen(
  rs: ReadState,
  threadId: string,
  seen: number,
  nowIso: string,
  extra: { anchorId?: string | null; anchorOffset?: number; joined?: boolean } = {},
): ReadState {
  const prev = rs.threads[threadId];
  const next: ThreadReadMark = {
    seen: Math.max(0, Math.floor(seen)),
    at: nowIso,
    ...(extra.anchorId ? { anchorId: extra.anchorId } : {}),
    ...(extra.anchorId && extra.anchorOffset && extra.anchorOffset > 0
      ? { anchorOffset: Math.floor(extra.anchorOffset) }
      : {}),
    ...(extra.joined || prev?.joined ? { joined: true } : {}),
  };
  if (
    prev &&
    prev.seen === next.seen &&
    (prev.anchorId ?? null) === (next.anchorId ?? null) &&
    (prev.anchorOffset ?? 0) === (next.anchorOffset ?? 0) &&
    Boolean(prev.joined) === Boolean(next.joined)
  ) {
    return rs;
  }
  return { ...rs, threads: { ...rs.threads, [threadId]: next } };
}

/** `null` records that the human left the conversation on its list of threads (stored as ""). */
export function rememberThreadForConversation(rs: ReadState, convId: string, threadId: string | null): ReadState {
  const value = threadId ?? "";
  if (rs.lastThreadByConv[convId] === value) return rs;
  if (value === "" && rs.lastThreadByConv[convId] === undefined) return rs;
  return { ...rs, lastThreadByConv: { ...rs.lastThreadByConv, [convId]: value } };
}

/**
 * What to write when another hq2 screen may have saved since this one loaded: per thread the mark that was made
 * last. For "where was I" only the conversations this screen moved in since its last save are applied
 * (`myNavChanges`); without that list every entry of this screen is applied. Nothing either screen recorded is
 * dropped, and a screen never undoes another screen's move in a conversation it did not touch.
 */
export function mergeReadStates(
  onDisk: ReadState,
  mine: ReadState,
  myNavChanges?: ReadonlySet<string>,
): ReadState {
  const threads: Record<string, ThreadReadMark> = { ...onDisk.threads };
  for (const [id, mark] of Object.entries(mine.threads)) {
    const other = threads[id];
    if (!other || mark.at.localeCompare(other.at) >= 0) {
      threads[id] = other?.joined && !mark.joined ? { ...mark, joined: true } : mark;
    } else if (mark.joined && !other.joined) {
      threads[id] = { ...other, joined: true };
    }
  }
  return {
    version: 1,
    baselineAt: onDisk.baselineAt.localeCompare(mine.baselineAt) <= 0 ? onDisk.baselineAt : mine.baselineAt,
    threads,
    lastThreadByConv: myNavChanges
      ? {
          ...onDisk.lastThreadByConv,
          ...Object.fromEntries(
            Object.entries(mine.lastThreadByConv).filter(([conv]) => myNavChanges.has(conv)),
          ),
        }
      : { ...onDisk.lastThreadByConv, ...mine.lastThreadByConv },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The team page.
// ---------------------------------------------------------------------------------------------------------------

export interface TeamThreadWorkSummary {
  workId: string;
  ownerName: string;
  title: string;
  state: WorkStatus;
  asksYou: boolean;
  model?: string;
  effort?: string;
}

export interface TeamThreadRow {
  kind: "thread";
  id: string;
  title: string;
  replyCount: number;
  newCount: number;
  /** False when `newCount` only means "something was added" (an old thread this client never opened). */
  newExact: boolean;
  /** Author of the first post, as shown. */
  startedBy: string;
  /** Author of the latest reply (when `replyCount > 0` and known), for `name: text` previews. */
  latestAuthor?: string;
  /** Latest text in the thread, one line. */
  latestText: string;
  /** When the thread was started (used for ascending Slack-style sort & day breaks). */
  createdAt: string;
  updatedAt: string;
  /** Set when the thread is an open decision or question for the human. */
  asksYou: boolean;
  artifactRef?: string;
  /** Active ephemeral works bound to this thread. */
  works?: TeamThreadWorkSummary[];
}

export interface TeamAgentMessageRow {
  kind: "agent-message";
  id: string;
  from: string;
  to: string;
  text: string;
  replyCount: number;
  createdAt: string;
  isNotice: boolean;
}

export interface TeamFoldRow {
  kind: "fold";
  id: "fold";
  agentMessages: number;
  notices: number;
  expanded: boolean;
}

/** An agent (or ephemeral work) of this team waiting for the human's permission or answer. Listed above the threads. */
export interface TeamRequestRow {
  kind: "request";
  id: string;
  sessionId: string;
  interactionId?: string;
  agentName: string;
  requestKind: "permission" | "question";
  text: string;
  requestedAt: string;
}

export type TeamPageRow = TeamThreadRow | TeamFoldRow | TeamAgentMessageRow;
/** Everything the highlight can rest on, top to bottom. */
export type TeamPageItem = TeamRequestRow | TeamPageRow;

export interface TeamPage {
  rows: TeamPageRow[];
  threadCount: number;
  /** New replies across the threads (agent messages and notices never count). */
  newTotal: number;
}

function oneLine(text: string, max = 400): string {
  return stripInlineMarkdown(text).slice(0, max);
}

export function buildTeamPage(options: {
  threads: readonly BoardThreadSummary[];
  channel: string;
  readState: ReadState;
  sessions: readonly AgentSession[];
  humanHandles?: readonly string[];
  /** The signed-in human's Board account id (none while unknown): who "started by you" is. */
  myAccountIds?: readonly string[];
  settledIds?: ReadonlySet<string>;
  foldExpanded?: boolean;
}): TeamPage {
  const chan = normalizeChannel(options.channel);
  const joined = new Set(
    Object.entries(options.readState.threads)
      .filter(([, mark]) => mark.joined)
      .map(([id]) => id),
  );
  const classify: ClassifyOptions = { humanHandles: options.humanHandles, joinedThreadIds: joined };

  const worksByThread = new Map<string, TeamThreadWorkSummary[]>();
  for (const s of options.sessions) {
    if (s.kind !== "work" || !s.work || s.work.state === "done" || !s.work.threadId) continue;
    const list = worksByThread.get(s.work.threadId) ?? [];
    list.push({
      workId: s.work.workId,
      ownerName: s.work.ownerName,
      title: s.work.title,
      state: s.work.state,
      asksYou: Boolean(s.pendingInteraction || (s.pendingInteractions && s.pendingInteractions.length > 0) || s.status === "waiting_for_input"),
      ...(s.model ?? s.settings.model ? { model: s.model ?? s.settings.model } : {}),
      ...(s.settings.effort ? { effort: s.settings.effort } : {}),
    });
    worksByThread.set(s.work.threadId, list);
  }

  const threadRows: TeamThreadRow[] = [];
  const otherRows: TeamAgentMessageRow[] = [];
  for (const th of options.threads) {
    if (normalizeChannel(th.channel) !== chan) continue;
    const cls = classifyPost(th, classify);
    if (cls === "thread") {
      const labels = th.labels ?? {};
      const asksYou =
        labels.status === "open" &&
        (labels.request === "decision" || labels.request === "question") &&
        !options.settledIds?.has(th.id);
      const boundWorks = worksByThread.get(th.id);
      const latestAuthor =
        th.replyCount > 0 ? latestReplyAuthorName(th, options.sessions, options.myAccountIds) : undefined;
      threadRows.push({
        kind: "thread",
        id: th.id,
        title: oneLine(th.title, 200) || "(no text)",
        replyCount: th.replyCount,
        newCount: newCountForThread(th, options.readState),
        newExact: isNewCountExact(th, options.readState),
        startedBy: threadStarterName(th, options.sessions, options.myAccountIds),
        ...(latestAuthor ? { latestAuthor } : {}),
        latestText: th.replyCount > 0 ? oneLine(th.preview) : "",
        createdAt: th.createdAt,
        updatedAt: th.updatedAt,
        asksYou,
        ...(labels.artifact ? { artifactRef: labels.artifact } : {}),
        ...(boundWorks && boundWorks.length > 0 ? { works: boundWorks } : {}),
      });
    } else {
      const rootText = th.rootText ?? th.title;
      const parsed = parseAgentMessage(rootText);
      otherRows.push({
        kind: "agent-message",
        id: th.id,
        from: resolveDisplayAuthorName(th.authorLabel, options.sessions),
        to: parsed ? resolveDisplayAuthorName(parsed.to, options.sessions) : "",
        text: oneLine(parsed ? parsed.body : rootText),
        replyCount: th.replyCount,
        createdAt: th.updatedAt,
        isNotice: cls === "notice",
      });
    }
  }

  // Slack-style order: oldest-started at the top, latest-started at the bottom right above the composer.
  threadRows.sort((a, b) => {
    const aMs = Date.parse(a.createdAt);
    const bMs = Date.parse(b.createdAt);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
    const cmp = a.createdAt.localeCompare(b.createdAt);
    if (cmp !== 0) return cmp;
    return a.id.localeCompare(b.id);
  });
  otherRows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  // Folded agent messages & notices sit above the threads so the latest-started thread stays right above the box.
  const rows: TeamPageRow[] = [];
  if (otherRows.length > 0) {
    const notices = otherRows.filter((r) => r.isNotice).length;
    rows.push({
      kind: "fold",
      id: "fold",
      agentMessages: otherRows.length - notices,
      notices,
      expanded: Boolean(options.foldExpanded),
    });
    if (options.foldExpanded) rows.push(...otherRows);
  }
  rows.push(...threadRows);
  return {
    rows,
    threadCount: threadRows.length,
    newTotal: threadRows.reduce((acc, r) => acc + r.newCount, 0),
  };
}

/** New replies in a channel's threads, for the count next to a team in the list. */
export function channelNewCount(
  threads: readonly BoardThreadSummary[],
  channel: string,
  readState: ReadState,
  humanHandles?: readonly string[],
): number {
  return buildTeamPage({ threads, channel, readState, sessions: [], humanHandles }).newTotal;
}

/** The wording of the folded line, e.g. "113 single posts between agents and 1 notice from hq2". */
export function foldLabel(row: TeamFoldRow): string {
  const parts: string[] = [];
  if (row.agentMessages > 0) {
    parts.push(`${row.agentMessages} single ${row.agentMessages === 1 ? "post" : "posts"} between agents`);
  }
  if (row.notices > 0) {
    parts.push(`${row.notices} ${row.notices === 1 ? "notice" : "notices"} from hq2`);
  }
  return parts.join(" and ");
}

/**
 * Which thread opening a conversation should land in: the one last read there if it still exists, else the only
 * thread when there is exactly one, else none (the list of threads is shown).
 */
export function resolveLandingThread(page: TeamPage, lastThreadId: string | undefined): string | null {
  const threads = page.rows.filter((r): r is TeamThreadRow => r.kind === "thread");
  if (lastThreadId && threads.some((t) => t.id === lastThreadId)) return lastThreadId;
  if (threads.length === 1) return threads[0]!.id;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Agent states, in words.
// ---------------------------------------------------------------------------------------------------------------

export type AgentStateTone = "working" | "warn" | "danger" | "muted";

export function agentStateWord(
  session: Pick<AgentSession, "status" | "desiredState" | "pendingInteraction">,
  opts: { typing?: boolean; asksYou?: boolean } = {},
): { word: string; tone: AgentStateTone } {
  const status: string = session.status;
  if (session.pendingInteraction) return { word: session.pendingInteraction.kind, tone: "warn" };
  if (status === "waiting_for_input" || status === "needs_permission") return { word: "waiting", tone: "warn" };
  if (opts.asksYou) {
    return { word: "asks you", tone: "warn" };
  }
  if (session.desiredState !== "running" || status === "stopped") return { word: "stopped", tone: "muted" };
  if (status === "error") return { word: "error", tone: "danger" };
  if (status === "crashed") return { word: "crashed", tone: "danger" };
  if (status === "quota_limited") return { word: "out of quota", tone: "warn" };
  if (opts.typing) return { word: "typing…", tone: "working" };
  if (status === "working") return { word: "working…", tone: "working" };
  if (status === "starting") return { word: "starting…", tone: "working" };
  return { word: "idle", tone: "muted" };
}

/** "8 hours ago", "3 days ago", "just now": relative times in words for list rows. */
export function formatAgo(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} ${min === 1 ? "minute" : "minutes"} ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} ${hr === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hr / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

// ---------------------------------------------------------------------------------------------------------------
// Conversation clock times, day breaks, and speaker turn grouping (A30).
// ---------------------------------------------------------------------------------------------------------------

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Maximum elapsed time between two consecutive messages from the same speaker to group under one turn header. */
export const SPEAKER_TURN_GROUP_MS = 5 * 60_000;

function startOfLocalDayMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Local calendar day key (`YYYY-MM-DD`) for day-break comparison, or null when invalid. */
export function calendarDayKey(iso: string | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Label for a centered day-break divider:
 * - Today -> "Today"
 * - Yesterday -> "Yesterday"
 * - Earlier -> "Mon 7 Dec"
 */
export function formatDayBreakLabel(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffDays = Math.round((startOfLocalDayMs(nowMs) - startOfLocalDayMs(ms)) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  const d = new Date(ms);
  return `${DAY_NAMES[d.getDay()]} ${d.getDate()} ${MONTH_NAMES[d.getMonth()]}`;
}

/**
 * Clock timestamp for message headers and thread meta lines:
 * - Same local day: `09:05` (24-hour zero-padded)
 * - Earlier this week (1..6 days ago): `Mon 09:05`
 * - Older: `7 Dec 09:05`
 */
export function formatMessageClockTime(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const diffDays = Math.round((startOfLocalDayMs(nowMs) - startOfLocalDayMs(ms)) / 86_400_000);
  if (diffDays === 0) return hm;
  if (diffDays >= 1 && diffDays <= 6) return `${DAY_NAMES[d.getDay()]} ${hm}`;
  return `${d.getDate()} ${MONTH_NAMES[d.getMonth()]} ${hm}`;
}

/**
 * Stable identity key for deciding whether two consecutive messages belong to the same speaker turn:
 * - `isMe` -> `"me"`
 * - `by?.profile` present -> `"profile:" + by.profile.trim().toLowerCase()` (keeps distinct agents sharing one display name apart)
 * - `!by?.profile && by?.handle` present -> `"handle:" + by.handle.trim()` (exact case-sensitive human handle)
 * - `!by?.profile && !by?.handle && authorSession` -> `"session:" + authorSession.id`
 * - Otherwise (unresolved / authorless / name-only without handle) -> `null` (never collapsed into one turn).
 */
export function speakerTurnKey(opts: {
  isMe: boolean;
  by?: BoardMessage["by"];
  authorSession?: Pick<AgentSession, "id"> | null;
}): string | null {
  if (opts.isMe) return "me";
  if (isExternalSyncActor(opts.by)) {
    const extKey =
      opts.by?.actor?.trim() ||
      opts.by?.id?.trim() ||
      opts.by?.profile?.trim() ||
      opts.by?.handle?.trim();
    return extKey ? `external:${extKey.toLowerCase()}` : null;
  }
  const profile = opts.by?.profile?.trim();
  if (profile) return `profile:${profile.toLowerCase()}`;
  const handle = opts.by?.handle?.trim();
  if (handle) return `handle:${handle}`;
  if (opts.authorSession) return `session:${opts.authorSession.id}`;
  return null;
}

/**
 * True when `cur` continues `prev`'s speaker turn: same non-null speaker identity, same calendar day,
 * within 5 minutes (`<= 5 * 60_000` ms), and not separated by a boundary (day break, marker, hidden gap,
 * artifact, request, pending change).
 */
export function canGroupSpeakerTurn(
  prev: { speakerKey: string | null; createdAt: string; pending?: boolean; breaksAfter?: boolean },
  cur: { speakerKey: string | null; createdAt: string; pending?: boolean; breaksBefore?: boolean },
): boolean {
  if (prev.breaksAfter || cur.breaksBefore) return false;
  if (prev.pending || cur.pending) return false;
  if (!prev.speakerKey || !cur.speakerKey) return false;
  if (prev.speakerKey !== cur.speakerKey) return false;
  const prevDay = calendarDayKey(prev.createdAt);
  const curDay = calendarDayKey(cur.createdAt);
  if (!prevDay || !curDay || prevDay !== curDay) return false;
  const prevMs = Date.parse(prev.createdAt);
  const curMs = Date.parse(cur.createdAt);
  if (!Number.isFinite(prevMs) || !Number.isFinite(curMs)) return false;
  const delta = curMs - prevMs;
  return delta >= 0 && delta <= SPEAKER_TURN_GROUP_MS;
}

// ---------------------------------------------------------------------------------------------------------------
// "Only mine" in a thread: the replies by the human or addressed to him.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Names that mean the human, from the Board user's handles: each handle itself and the part before its first
 * digit or separator ("sam-lopez" and "sam2" also give "sam"). Lower case, without "@" or "hq2/".
 */
export function humanNamesFromHandles(handles: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of handles) {
    const h = raw.trim().replace(/^@/, "").replace(/^hq2\//i, "").toLowerCase();
    if (!h) continue;
    out.add(h);
    const head = /^[a-z]+/.exec(h)?.[0];
    if (head && head.length >= 2) out.add(head);
  }
  return [...out];
}

/** A reply written by the human: external synced person, no agent profile, or a profile that stands for the human. */
export function isReplyByHuman(msg: BoardMessage): boolean {
  if (isExternalSyncActor(msg.by)) return true;
  if (!msg.by?.profile) return true;
  return resolveDisplayAuthorName(msg.by.profile, []) === "you";
}

/** The text without fenced code blocks and inline code spans, where names are not addressed to anyone. */
function withoutCode(text: string): string {
  return text
    .replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, " ")
    .replace(/(`+)[\s\S]*?\1/g, " ");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The text without code (see `withoutCode`) and without `>` quote lines: what the writer says in their own words. */
function ownWords(text: string): string {
  return withoutCode(text)
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
}

/**
 * The signed-in Board account ("me"):
 * - `handles`: the user names it can be mentioned by (lower case, without "@" or "hq2/");
 * - `names`: the names it can be addressed by at the start of a reply ("Sam," for "sam-lopez");
 * - `ids`: the exact strings a message's `handle` must equal to be written by me (`isWrittenByMe`).
 * The Board account id (`boardAuth.vercelUserId`) is only among `ids`: it is never a name anyone is addressed by.
 */
export interface BoardMe {
  handles: string[];
  names: string[];
  ids: string[];
}

/** `handles`: the sign-in's user names (`humanHandles`, which may also hold account ids); `accountId`: one id or a list of ids (e.g. Board id + paired external actor ids). */
export function boardMe(handles: readonly string[], accountId?: string | readonly string[]): BoardMe {
  const rawIds =
    typeof accountId === "string"
      ? [accountId]
      : Array.isArray(accountId)
        ? [...accountId]
        : [];
  const ids = [...new Set(rawIds.map((v) => v.trim()).filter(Boolean))];
  const idSet = new Set(ids);
  const userNames = handles.map((h) => h.trim()).filter((h) => h && !idSet.has(h));
  const clean = [...new Set(userNames.map((h) => h.replace(/^@/, "").replace(/^hq2\//i, "").toLowerCase()).filter(Boolean))];
  return { handles: clean, names: humanNamesFromHandles(clean), ids };
}

/**
 * The one rule for "written by the signed-in human", used by every screen (author labels, "only mine", NEW FOR YOU):
 * - an agent's message (it has a profile) is not mine, unless the profile stands for the human ("you");
 * - a message with no handle/id is mine only when it is known to come from this client's own message box: those are
 *   created with the author name "you" (local conversations, messages still being sent). A hosted message that
 *   merely lacks author data, or carries only someone's display name, is not mine;
 * - otherwise `by.id` or `by.handle` must equal one of `myAccountIds` (the Board account id the sign-in reports,
 *   plus any operator-configured paired external actor IDs such as `slack:U...`), exactly and case-sensitively.
 *   Nothing is guessed: while no account ids are known, no hosted human message is mine.
 */
export function isWrittenByMe(by: BoardMessage["by"], myAccountIds: readonly string[]): boolean {
  const external = isExternalSyncActor(by);
  if (by?.profile && !external) return resolveDisplayAuthorName(by.profile, []) === "you";
  const candidates = [
    by?.actor?.trim(),
    by?.id?.trim(),
    by?.handle?.trim(),
    ...(external ? [by?.profile?.trim()] : []),
  ].filter((v): v is string => Boolean(v));
  if (candidates.length === 0) return (by?.name ?? "").trim().toLowerCase() === "you";
  const principal = by?.principal?.trim();
  for (const myId of myAccountIds) {
    const trimmed = myId.trim();
    if (!trimmed) continue;
    const sepIdx = trimmed.indexOf("::");
    if (sepIdx > 0) {
      const expectedPrincipal = trimmed.slice(0, sepIdx);
      const expectedActor = trimmed.slice(sepIdx + 2);
      if (
        principal &&
        principal === expectedPrincipal &&
        expectedActor &&
        candidates.some((c) => c === expectedActor)
      ) {
        return true;
      }
      continue;
    }
    if (candidates.some((c) => c === trimmed)) return true;
  }
  return false;
}

/** Written by the signed-in account (`isWrittenByMe`). */
export function isByMe(msg: BoardMessage, me: BoardMe): boolean {
  return isWrittenByMe(msg.by, me.ids);
}

const MENTION = /(^|[^A-Za-z0-9_.\-/@])@((?:hq2\/)?[A-Za-z0-9_.-]*[A-Za-z0-9_])/g;

/** The at-sign mentions in the writer's own words, lower case, without "hq2/". */
function mentionsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of ownWords(text).matchAll(MENTION)) out.push(m[2]!.replace(/^hq2\//i, "").toLowerCase());
  return out;
}

/**
 * True when the text names me: an at-sign mention of exactly one of my handles ("@sam-lopez", "@hq2/sam-lopez";
 * not "@sam", not "@you"), or opening by addressing me by name followed by a comma or colon ("Sam, ..."). Code
 * (inline, fenced with backticks or tildes) and `>` quote lines do not count.
 */
export function textNamesMe(text: string, me: BoardMe): boolean {
  if (me.handles.length === 0) return false;
  if (mentionsIn(text).some((m) => me.handles.includes(m))) return true;
  // Opening by name: "Sam, ..." or "Sam: ...". People are addressed by a short form of their user name
  // ("Sam" for "samlopez"), so the opening word counts when it is one of my names or begins one (3+ letters).
  const opening = /^\s*([A-Za-z][A-Za-z'’-]{2,})\s*[,:]/.exec(ownWords(text))?.[1]?.toLowerCase();
  if (!opening) return false;
  return me.names.some((name) => name === opening || name.startsWith(opening));
}

/** True when the text addresses someone else: it mentions a handle that is not mine and does not name me. */
function addressesSomeoneElse(text: string, me: BoardMe): boolean {
  if (textNamesMe(text, me)) return false;
  return mentionsIn(text).some((m) => !me.handles.includes(m));
}

/**
 * Why a reply is "mine":
 * - `by-me`: written by the signed-in account.
 * - `names-me`: names me (see `textNamesMe`).
 * - `answers-me`: its parent is a reply of mine. The Board's flat threads give every reply the thread's first post
 *   as parent (`re` / `board reply <thread>`), so a parent equal to the first post carries no information and is
 *   not a parent link; only a parent that is another reply is.
 * - `after-mine`: the fallback for a reply with no parent link: it comes right after a message of mine (a reply,
 *   or the first post when I wrote it), is written by an agent, and does not address someone else (it mentions no
 *   handle, or mentions mine). This is how "a direct answer to my first post" is counted: only the reply right
 *   after it, never every reply of a thread I started.
 */
export type MineReason = "by-me" | "names-me" | "answers-me" | "after-mine";

/** For each reply in order: whether it is mine, and why (null: not mine). */
export function repliesForMe(
  thread: BoardThread,
  me: BoardMe,
): Array<{ id: string; reason: MineReason | null }> {
  const { root, replies } = thread;
  const byId = new Map<string, BoardMessage>(replies.map((r) => [r.id, r]));
  const out: Array<{ id: string; reason: MineReason | null }> = [];
  for (let i = 0; i < replies.length; i++) {
    const r = replies[i]!;
    let reason: MineReason | null = null;
    const parent =
      r.parentId && r.parentId !== root.id && r.parentId !== r.threadId && r.parentId !== r.id
        ? r.parentId
        : undefined;
    if (isByMe(r, me)) reason = "by-me";
    else if (textNamesMe(r.text, me)) reason = "names-me";
    else if (parent) {
      const p = byId.get(parent);
      if (p && isByMe(p, me)) reason = "answers-me";
    } else if (!isReplyByHuman(r)) {
      const prev = i === 0 ? root : replies[i - 1]!;
      if (isByMe(prev, me) && !addressesSomeoneElse(r.text, me)) reason = "after-mine";
    }
    out.push({ id: r.id, reason });
  }
  return out;
}

/** Ids of the replies that are mine (see `repliesForMe`). */
export function mineReplyIds(thread: BoardThread, me: BoardMe): Set<string> {
  return new Set(repliesForMe(thread, me).filter((x) => x.reason !== null).map((x) => x.id));
}

/**
 * How many of a thread's unread replies are for me (mine, and not written by me), for NEW FOR YOU. `thread` may
 * hold only the newest replies (`truncated`, `totalReplies`); indexes are counted from the end. Unread: from the
 * read mark on; with no mark, a thread that appeared after tracking began is unread from its first reply (and its
 * first post counts too when an agent wrote it to me), an older one from the replies written after tracking began.
 */
export function countRepliesForMe(
  thread: BoardThread,
  summary: BoardThreadSummary,
  rs: ReadState,
  me: BoardMe,
): { forMe: number } {
  const total = Math.max(thread.totalReplies ?? thread.replies.length, thread.replies.length);
  const offset = total - thread.replies.length;
  const mark = rs.threads[summary.id];
  const baseline = Date.parse(rs.baselineAt);
  const created = Date.parse(summary.createdAt);
  const appearedLater = Number.isFinite(created) && Number.isFinite(baseline) && created > baseline;
  const isUnread = (index: number, reply: BoardMessage): boolean => {
    if (mark) return index >= mark.seen;
    if (appearedLater) return true;
    const at = Date.parse(reply.createdAt);
    return Number.isFinite(at) && Number.isFinite(baseline) && at > baseline;
  };
  let forMe = 0;
  if (!mark && appearedLater && !summary.isHuman && textNamesMe(thread.root.text, me)) forMe += 1;
  repliesForMe(thread, me).forEach((x, i) => {
    if (!x.reason || x.reason === "by-me") return;
    if (isUnread(offset + i, thread.replies[i]!)) forMe += 1;
  });
  return { forMe };
}

/**
 * How far the short view ("only mine") has been read when its end is on screen: up to and including the last reply
 * drawn in it (the read mark counts the first N replies). Hidden replies after it stay unread.
 */
export function mineReadThrough(replies: readonly BoardMessage[], shown: ReadonlySet<string>): number {
  let n = 0;
  replies.forEach((r, i) => {
    if (shown.has(r.id)) n = i + 1;
  });
  return n;
}

export interface MineThreadView {
  /** Replies left out between the first post and the first shown reply. */
  hiddenBefore: number;
  /** The shown replies in order, each with its index in the whole thread and the replies left out after it. */
  shown: Array<{ reply: BoardMessage; index: number; hiddenAfter: number }>;
  total: number;
}

export function buildMineThreadView(replies: readonly BoardMessage[], selected: ReadonlySet<string>): MineThreadView {
  const shown: MineThreadView["shown"] = [];
  let hiddenBefore = 0;
  replies.forEach((reply, index) => {
    if (selected.has(reply.id)) {
      shown.push({ reply, index, hiddenAfter: 0 });
    } else if (shown.length === 0) {
      hiddenBefore += 1;
    } else {
      shown[shown.length - 1]!.hiddenAfter += 1;
    }
  });
  return { hiddenBefore, shown, total: replies.length };
}

/** "… 3 replies not for you, not shown" */
export function hiddenRepliesLabel(n: number): string {
  return `… ${n} ${n === 1 ? "reply" : "replies"} not for you, not shown`;
}

/**
 * Which reply to put at the top after switching views. Switching to "only mine": the reply itself when shown,
 * else the nearest shown one after it (null: none after it, go to the end). Switching back: the same reply.
 */
export function mineToggleAnchor(
  replies: readonly BoardMessage[],
  selected: ReadonlySet<string>,
  top: { id: string; offset: number } | null,
  turningOn: boolean,
): { id: string; offset: number } | "end" | null {
  if (!top) return null;
  if (!turningOn) return top;
  const idx = replies.findIndex((r) => r.id === top.id);
  if (idx < 0) return top; // the first post, always shown
  if (selected.has(top.id)) return top;
  for (let i = idx + 1; i < replies.length; i++) {
    if (selected.has(replies[i]!.id)) return { id: replies[i]!.id, offset: 0 };
  }
  return "end";
}
