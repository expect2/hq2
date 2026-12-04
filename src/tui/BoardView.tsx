import type { InputRenderable, TextareaRenderable } from "@opentui/core";
import type { MutableRefObject } from "react";
import type {
  AgentSession,
  BoardAuthStatus,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  Team,
} from "../shared/protocol.js";
import { TextAttributes } from "@opentui/core";
import { brailleSpinner } from "./animations.js";
import { parseInlineMarkdown, renderLineText, renderMarkdownLines, type StyledSpan } from "./markdown.js";
import { ComposerTextarea, SingleLineInput } from "./TextInputBox.js";
import { displayWidth, truncateToWidth, wrapStyledSpans, wrapTextLines } from "./text-wrap.js";
import { formatCompactModel, T } from "./tokens.js";
import { ComposerFrame, EmptyState, Rule, Scrollbar } from "./ui/index.js";

export const OPTIMISTIC_ID_PREFIX = "optimistic:";

export interface MentionCandidate {
  kind: "team" | "all" | "agent";
  insert: string;
  label: string;
  detail: string;
  searchText: string;
}

export function extractActiveMentionQuery(
  text: string,
): { startIdx: number; query: string } | null {
  const match = /(?:^|[\s([{"'`])@([a-zA-Z0-9_./-]*)$/.exec(text);
  if (!match) return null;
  const query = match[1] ?? "";
  return {
    startIdx: text.length - query.length - 1,
    query,
  };
}

export function buildMentionCandidates(
  teams: Team[],
  sessions: AgentSession[],
  targetChannel?: string,
): MentionCandidate[] {
  const cleanCh = targetChannel?.trim().replace(/^#/, "");
  const channelTeam = cleanCh
    ? teams.find((t) => t.boardChannel.trim().replace(/^#/, "") === cleanCh)
    : undefined;
  const teamsById = new Map(teams.map((t) => [t.id, t]));
  const runningCountByTeam = new Map<string, number>();
  const totalCountByTeam = new Map<string, number>();
  for (const s of sessions) {
    if (!s.teamId) continue;
    totalCountByTeam.set(s.teamId, (totalCountByTeam.get(s.teamId) ?? 0) + 1);
    if (s.desiredState === "running" && s.status !== "stopped") {
      runningCountByTeam.set(s.teamId, (runningCountByTeam.get(s.teamId) ?? 0) + 1);
    }
  }

  const out: MentionCandidate[] = [];

  // 1. `@all` when inside a team's channel
  if (channelTeam) {
    const cnt = runningCountByTeam.get(channelTeam.id) ?? totalCountByTeam.get(channelTeam.id) ?? 0;
    out.push({
      kind: "all",
      insert: "all",
      label: "@all",
      detail: `team · all ${cnt} in ${channelTeam.name}`,
      searchText: `all everyone team ${channelTeam.name}`,
    });
  }

  // 2. Whole teams (`@<team-name>` — works in ANY channel!)
  const orderedTeams = [...teams].sort((a, b) => {
    if (channelTeam) {
      if (a.id === channelTeam.id) return -1;
      if (b.id === channelTeam.id) return 1;
    }
    return a.name.localeCompare(b.name);
  });
  for (const team of orderedTeams) {
    const cnt = runningCountByTeam.get(team.id) ?? totalCountByTeam.get(team.id) ?? 0;
    out.push({
      kind: "team",
      insert: team.name,
      label: `@${team.name}`,
      detail: `team · ${cnt} agent${cnt === 1 ? "" : "s"}`,
      searchText: `${team.name} team ${team.boardChannel}`.toLowerCase(),
    });
  }

  // 3. Individual agents (channel team members first, then other running, then stopped)
  const orderedSessions = [...sessions]
    .filter((s) => Boolean(s.boardProfile))
    .sort((a, b) => {
      const aInCh = channelTeam && a.teamId === channelTeam.id ? 0 : 1;
      const bInCh = channelTeam && b.teamId === channelTeam.id ? 0 : 1;
      if (aInCh !== bInCh) return aInCh - bInCh;
      const aStop = a.status === "stopped" ? 1 : 0;
      const bStop = b.status === "stopped" ? 1 : 0;
      if (aStop !== bStop) return aStop - bStop;
      return (a.boardProfile ?? a.name).localeCompare(b.boardProfile ?? b.name);
    });

  const seenInserts = new Set(out.map((c) => c.insert.toLowerCase()));
  for (const s of orderedSessions) {
    const profile = s.boardProfile!.trim();
    if (!profile || seenInserts.has(profile.toLowerCase())) continue;
    seenInserts.add(profile.toLowerCase());
    const team = s.teamId ? teamsById.get(s.teamId) : undefined;
    const model = formatCompactModel(s.model ?? s.settings.model, s.harness);
    const roleLabel = team ? `${team.name}/${s.name}` : s.title || s.name;
    const suffix = s.status === "stopped" ? " (stopped)" : "";
    out.push({
      kind: "agent",
      insert: profile,
      label: `@${profile}`,
      detail: `${roleLabel}${model ? ` · ${model}` : ""}${suffix}`,
      searchText: `${profile} ${s.name} ${s.title ?? ""} ${team?.name ?? ""} ${s.harness}`.toLowerCase(),
    });
  }

  return out;
}

export function filterMentionCandidates(
  candidates: MentionCandidate[],
  query: string,
  maxResults = 6,
): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  if (!q) return candidates.slice(0, maxResults);

  const scored: Array<{ c: MentionCandidate; score: number }> = [];
  for (const c of candidates) {
    const ins = c.insert.toLowerCase();
    if (ins === q) {
      scored.push({ c, score: 0 });
    } else if (ins.startsWith(q)) {
      scored.push({ c, score: 1 });
    } else if (c.searchText.split(/[\s/_-]+/).some((w) => w.startsWith(q))) {
      scored.push({ c, score: 2 });
    } else if (c.searchText.includes(q)) {
      scored.push({ c, score: 3 });
    }
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, maxResults).map((x) => x.c);
}

export function applyMentionCompletion(
  text: string,
  startIdx: number,
  candidate: MentionCandidate,
): string {
  return `${text.slice(0, startIdx)}@${candidate.insert} `;
}

/** Rows the mention popup occupies: rounded border (2) + title row (1) + one row per candidate. */
export function mentionPopupRows(candidateCount: number): number {
  return candidateCount > 0 ? candidateCount + 3 : 0;
}

/**
 * Rounded `@mention` popup floating above a composer. Always `candidates.length + 3` rows tall
 * (see `mentionPopupRows`) so callers can reserve space exactly.
 */
export function MentionAutocompletePopup(props: {
  candidates: MentionCandidate[];
  selectedIdx: number;
  maxWidth: number;
  /** Explicit popup width (columns). Omit to stretch across the parent. */
  width?: number;
}) {
  const { candidates, selectedIdx, maxWidth } = props;
  if (candidates.length === 0) return null;
  const clampedIdx = Math.max(0, Math.min(candidates.length - 1, selectedIdx));
  const innerW = Math.max(16, (props.width ?? maxWidth) - 4);
  const countLabel = `${candidates.length}`;

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderStyle="rounded"
      borderColor={T.borderStrong}
      paddingLeft={1}
      paddingRight={1}
      width={props.width}
      flexShrink={0}
    >
      <text wrapMode="none" height={1} fg={T.dim}>
        <b>Tag team or agent</b>
        <span fg={T.muted}>{`  ${countLabel}`}</span>
      </text>
      {candidates.map((c, idx) => {
        const isSel = idx === clampedIdx;
        const bg = isSel ? T.selection : T.elevated;
        const labelText = truncateToWidth(c.label, Math.max(8, Math.floor(innerW * 0.5)));
        const labelW = displayWidth(labelText);
        const detailW = Math.max(0, innerW - 2 - labelW - 2);
        const detail = detailW > 3 ? truncateToWidth(c.detail, detailW) : "";
        const gap = Math.max(1, innerW - 2 - labelW - displayWidth(detail));
        return (
          <box key={`${c.kind}:${c.insert}`} flexDirection="row" backgroundColor={bg} height={1}>
            <text wrapMode="none" height={1} fg={T.ink} bg={bg}>
              <span fg={T.focus}>{isSel ? "▎ " : "  "}</span>
              <span fg={T.focus} attributes={TextAttributes.BOLD}>
                {labelText}
              </span>
              <span fg={T.muted}>{" ".repeat(gap)}</span>
              <span fg={isSel ? T.dim : T.muted}>{detail}</span>
            </text>
          </box>
        );
      })}
    </box>
  );
}

export type BoardFocusPane = "channels" | "messages" | "thread";

export interface BoardChannelItem {
  kind: "all" | "decisions" | "channel";
  key: string;
  label: string;
  count: number;
  highlightWarn?: boolean;
}

export const BOARD_CHANNEL_ALL = "__all__";
export const BOARD_CHANNEL_DECISIONS = "__decisions__";

export function buildChannelItems(
  knownChannels: string[],
  threads: BoardThreadSummary[],
): BoardChannelItem[] {
  const counts = new Map<string, number>();
  let openDecisions = 0;

  for (const ch of knownChannels) {
    const clean = ch.trim().replace(/^#/, "");
    if (clean && !counts.has(clean)) counts.set(clean, 0);
  }

  for (const th of threads) {
    const ch = th.channel.trim().replace(/^#/, "") || "general";
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
    if (th.labels.status === "open") {
      openDecisions += 1;
    }
  }

  const items: BoardChannelItem[] = [
    {
      kind: "all",
      key: BOARD_CHANNEL_ALL,
      label: "All activity",
      count: threads.length,
    },
    {
      kind: "decisions",
      key: BOARD_CHANNEL_DECISIONS,
      label: "Open decisions",
      count: openDecisions,
      highlightWarn: openDecisions > 0,
    },
  ];

  const sortedChannels = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  for (const ch of sortedChannels) {
    items.push({
      kind: "channel",
      key: ch,
      label: ch,
      count: counts.get(ch) ?? 0,
    });
  }

  return items;
}

export function filterThreadsForChannel(
  threads: BoardThreadSummary[],
  channelKey: string,
): BoardThreadSummary[] {
  let list: BoardThreadSummary[];
  if (channelKey === BOARD_CHANNEL_ALL) {
    list = [...threads];
  } else if (channelKey === BOARD_CHANNEL_DECISIONS) {
    list = threads.filter((t) => t.labels.status === "open");
  } else {
    const clean = channelKey.trim().replace(/^#/, "");
    list = threads.filter((t) => t.channel.trim().replace(/^#/, "") === clean);
  }
  // Slack chronological order: oldest at top -> newest anchored at the bottom right above the composer!
  return list.sort((a, b) => {
    const aOpt = a.id.startsWith(OPTIMISTIC_ID_PREFIX) ? 1 : 0;
    const bOpt = b.id.startsWith(OPTIMISTIC_ID_PREFIX) ? 1 : 0;
    if (aOpt !== bOpt) return aOpt - bOpt;
    const aTs = Date.parse(a.createdAt || a.updatedAt) || 0;
    const bTs = Date.parse(b.createdAt || b.updatedAt) || 0;
    if (aTs !== bTs) return aTs - bTs;
    return a.id.localeCompare(b.id);
  });
}

export function resolvePostTargetChannel(
  channelKey: string,
  selectedThread?: BoardThreadSummary,
): string {
  if (channelKey === BOARD_CHANNEL_DECISIONS) return "decisions";
  if (channelKey === BOARD_CHANNEL_ALL) {
    return selectedThread?.channel?.trim().replace(/^#/, "") || "general";
  }
  return channelKey.trim().replace(/^#/, "") || "general";
}

export interface BoardTypingResolution {
  threadTypers: string[];
  channelTypers: string[];
  typingThreadIds: Set<string>;
  typingChannels: Set<string>;
}

function normalizeBoardChannel(raw?: string): string {
  return raw ? raw.trim().replace(/^#/, "") : "";
}

function normalizeBoardIdentity(raw?: string): string {
  return raw ? raw.trim().replace(/^@/, "").replace(/^hq2\//i, "").toLowerCase() : "";
}

function getExplicitActiveThreadId(session: AgentSession): string | undefined {
  if (session.activeBoardThreadId?.trim()) return session.activeBoardThreadId.trim();
  if (session.statusDetail?.startsWith("Wakeup: ")) {
    const id = session.statusDetail.slice("Wakeup: ".length).trim();
    if (id) return id;
  }
  return undefined;
}

export function resolveTypingAgentsForBoard(params: {
  sessions: AgentSession[];
  teams: Team[];
  selectedChannelKey: string;
  visibleThreads: BoardThreadSummary[];
  activeThread: BoardThread | null;
}): BoardTypingResolution {
  const working = params.sessions.filter(
    (s) => s.status === "working" && s.kind !== "assistant",
  );
  const teamsById = new Map(params.teams.map((t) => [t.id, t]));
  const typingThreadIds = new Set<string>();
  const typingChannels = new Set<string>();

  const formatLabel = (s: AgentSession, contextChannel?: string): string => {
    const team = s.teamId ? teamsById.get(s.teamId) : undefined;
    const teamCh = team ? normalizeBoardChannel(team.boardChannel) : "";
    const ctxCh = normalizeBoardChannel(contextChannel);
    if (team && ctxCh && teamCh === ctxCh) return s.name;
    if (team) return `${team.name}/${s.name}`;
    return s.boardProfile?.trim() || s.name;
  };

  for (const s of working) {
    const explicitTid = getExplicitActiveThreadId(s);
    if (explicitTid) typingThreadIds.add(explicitTid);
    const explicitCh = normalizeBoardChannel(s.activeBoardChannel);
    if (explicitCh) {
      typingChannels.add(explicitCh);
    } else {
      const team = s.teamId ? teamsById.get(s.teamId) : undefined;
      const teamCh = team ? normalizeBoardChannel(team.boardChannel) : "";
      if (teamCh) typingChannels.add(teamCh);
    }
  }

  // 1. Thread-scoped typers (for the open Thread Drawer)
  const threadTypersSet = new Set<string>();
  if (params.activeThread) {
    const root = params.activeThread.root;
    const threadId = root.id;
    const threadCh = normalizeBoardChannel(root.channel);
    const allMsgs = [root, ...params.activeThread.replies];
    const participantIds = new Set<string>();
    for (const m of allMsgs) {
      const p = normalizeBoardIdentity(m.by?.profile);
      if (p) participantIds.add(p);
      const h = normalizeBoardIdentity(m.by?.handle);
      if (h) participantIds.add(h);
      const n = normalizeBoardIdentity(m.by?.name);
      if (n) participantIds.add(n);
    }
    const recentMentions = new Set<string>();
    for (const m of allMsgs.slice(-3)) {
      for (const match of m.text.matchAll(/@([a-zA-Z0-9_./-]+)/g)) {
        const token = normalizeBoardIdentity(match[1]);
        if (token) recentMentions.add(token);
      }
    }

    for (const s of working) {
      const explicitTid = getExplicitActiveThreadId(s);
      if (explicitTid) {
        if (explicitTid === threadId) {
          threadTypersSet.add(formatLabel(s, threadCh));
        }
        // Explicitly working on a different thread -> do not falsely attribute here
        continue;
      }

      const explicitCh = normalizeBoardChannel(s.activeBoardChannel);
      if (explicitCh && threadCh && explicitCh !== threadCh) {
        continue;
      }

      const profileId = normalizeBoardIdentity(s.boardProfile);
      const nameId = normalizeBoardIdentity(s.name);
      const team = s.teamId ? teamsById.get(s.teamId) : undefined;
      const teamCh = team ? normalizeBoardChannel(team.boardChannel) : "";
      const teamNameId = normalizeBoardIdentity(team?.name);

      const participated = Boolean(profileId && participantIds.has(profileId));
      const mentioned = Boolean(
        (profileId && recentMentions.has(profileId)) ||
          (teamNameId && recentMentions.has(teamNameId)) ||
          (teamCh &&
            teamCh === threadCh &&
            (recentMentions.has("all") || (nameId && recentMentions.has(nameId)))),
      );
      const ownsChannel = Boolean(threadCh && teamCh === threadCh);

      if (participated || mentioned || ownsChannel) {
        threadTypersSet.add(formatLabel(s, threadCh));
      }
    }
  }

  // 2. Channel-scoped typers (for the Channel Feed)
  const channelTypersSet = new Set<string>();
  const visibleThreadIdSet = new Set(params.visibleThreads.map((t) => t.id));
  const selectedKey = params.selectedChannelKey;

  for (const s of working) {
    const explicitTid = getExplicitActiveThreadId(s);
    const explicitCh = normalizeBoardChannel(s.activeBoardChannel);
    const team = s.teamId ? teamsById.get(s.teamId) : undefined;
    const teamCh = team ? normalizeBoardChannel(team.boardChannel) : "";

    if (selectedKey === BOARD_CHANNEL_ALL) {
      if (explicitCh || explicitTid || teamCh || s.boardProfile) {
        channelTypersSet.add(formatLabel(s));
      }
    } else if (selectedKey === BOARD_CHANNEL_DECISIONS) {
      if (
        explicitCh === "decisions" ||
        (explicitTid ? visibleThreadIdSet.has(explicitTid) : false) ||
        (!explicitCh && !explicitTid && teamCh === "decisions")
      ) {
        channelTypersSet.add(formatLabel(s, "decisions"));
      }
    } else {
      const ch = normalizeBoardChannel(selectedKey);
      if (
        explicitCh === ch ||
        (explicitTid ? visibleThreadIdSet.has(explicitTid) : false) ||
        (!explicitCh && !explicitTid && teamCh === ch)
      ) {
        channelTypersSet.add(formatLabel(s, ch));
      }
    }
  }

  return {
    threadTypers: [...threadTypersSet].sort((a, b) => a.localeCompare(b)),
    channelTypers: [...channelTypersSet].sort((a, b) => a.localeCompare(b)),
    typingThreadIds,
    typingChannels,
  };
}

export function formatTypingIndicator(names: string[], spinnerFrame = 0): string | null {
  const clean = names.map((n) => n.trim()).filter(Boolean);
  if (clean.length === 0) return null;
  const spin = brailleSpinner(spinnerFrame);
  if (clean.length === 1) return `${spin} ${clean[0]} is typing…`;
  if (clean.length === 2) return `${spin} ${clean[0]} and ${clean[1]} are typing…`;
  if (clean.length === 3) {
    return `${spin} ${clean[0]}, ${clean[1]}, and ${clean[2]} are typing…`;
  }
  const rest = clean.length - 2;
  return `${spin} ${clean[0]}, ${clean[1]}, and ${rest} others are typing…`;
}

export function formatRelativeAge(isoDate: string, nowMs = Date.now()): string {
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d`;
  const d = new Date(ts);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()} ${months[d.getMonth()]}`;
}

export function formatTimestamp(isoDate: string): string {
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${d.getDate()} ${months[d.getMonth()]} ${hh}:${mm}`;
}

export { wrapTextLines };

export type ThreadRenderLine =
  | {
      kind: "header";
      key: string;
      author: string;
      isAgent: boolean;
      timestamp: string;
      channel?: string;
      pending?: boolean;
    }
  | { kind: "labels"; key: string; entries: Array<[string, string]> }
  | {
      kind: "body";
      key: string;
      /** Plain-text projection of the row (search / `&` filter / copy). Always present. */
      text: string;
      /** Styled spans (Markdown-rendered). Their concatenated text equals `text`. */
      spans?: StyledSpan[];
      /** Row surface (e.g. `T.codeBg` inside fenced code). */
      bg?: string;
    }
  | { kind: "divider"; key: string; label: string }
  | { kind: "spacer"; key: string };

/**
 * Author label shared by the feed and the thread drawer: agents (Board profiles) carry their
 * `@handle`; humans render bare (`you`, `meir`) — never `@you`.
 */
export function formatAuthor(m: BoardMessage): { author: string; isAgent: boolean } {
  if (m.by?.profile) {
    return { author: `@${m.by.profile.replace(/^@/, "")}`, isAgent: true };
  }
  return { author: humanAuthorLabel(m.by?.handle ?? m.by?.name ?? "you"), isAgent: false };
}

function humanAuthorLabel(label: string): string {
  return label.replace(/^@+/, "") || "you";
}

/**
 * Thread drawer text columns: drawer inner width (`threadWidth`) minus the match-marker gutter (1),
 * a blank right gutter (1) and the scrollbar (1). Content never touches the scrollbar.
 */
export function boardThreadContentWidth(threadWidth: number): number {
  return Math.max(4, Math.floor(threadWidth) - 3);
}

/**
 * Builds the Thread Drawer's flat line model. Message bodies are rendered through the shared
 * Markdown renderer (headings, lists, code fences, tables, inline styles, `@mentions`,
 * `#channels`); every line keeps a plain `text` for less-style search, `&` filtering and copy.
 * One `ThreadRenderLine` = one terminal row.
 *
 * `wrapWidth` is the drawer's text column budget excluding the marker gutter and scrollbar
 * (`threadWidth − 2`); one more column is kept blank as a gutter before the scrollbar, so bodies
 * wrap at `wrapWidth − 1` (= `boardThreadContentWidth(threadWidth)`).
 */
export function buildThreadRenderLines(
  thread: BoardThread,
  wrapWidth: number,
): ThreadRenderLine[] {
  const lines: ThreadRenderLine[] = [];
  const width = Math.max(4, Math.floor(wrapWidth) - 1);
  const appendMessage = (m: BoardMessage, isRoot: boolean) => {
    const { author, isAgent } = formatAuthor(m);
    const pending = m.id.startsWith(OPTIMISTIC_ID_PREFIX);
    lines.push({
      kind: "header",
      key: `hdr:${m.id}`,
      author,
      isAgent,
      timestamp: formatTimestamp(m.createdAt),
      channel: isRoot ? m.channel : undefined,
      pending,
    });
    const labelEntries = Object.entries(m.labels ?? {});
    if (labelEntries.length > 0) {
      lines.push({ kind: "labels", key: `lbl:${m.id}`, entries: labelEntries });
    }
    const rendered = renderMarkdownLines(m.text, width, {
      keyPrefix: `md:${m.id}`,
      highlightMentions: true,
      baseFg: pending ? T.dim : T.ink,
    });
    if (rendered.length === 0) {
      lines.push({ kind: "body", key: `body:${m.id}:0`, text: "", spans: [] });
    }
    rendered.forEach((ml, idx) => {
      const plain = renderLineText(ml);
      const blank = !ml.bg && plain.trim() === "";
      const line: ThreadRenderLine = {
        kind: "body",
        key: `body:${m.id}:${idx}`,
        text: blank ? "" : plain,
        spans: blank ? [] : ml.spans,
      };
      if (ml.bg) line.bg = ml.bg;
      lines.push(line);
    });
  };

  appendMessage(thread.root, true);

  lines.push({ kind: "spacer", key: "sp:after-root" });
  lines.push({
    kind: "divider",
    key: "div:replies",
    label:
      thread.replies.length > 0
        ? `${thread.replies.length} ${thread.replies.length === 1 ? "reply" : "replies"}`
        : "No replies yet",
  });

  if (thread.replies.length > 0) {
    lines.push({ kind: "spacer", key: "sp:before-replies" });
    thread.replies.forEach((rep, idx) => {
      appendMessage(rep, false);
      if (idx < thread.replies.length - 1) {
        lines.push({ kind: "spacer", key: `sp:rep:${rep.id}` });
      }
    });
  }

  return lines;
}

function computeWindow(total: number, selectedIdx: number, visibleCount: number): number {
  if (total <= visibleCount) return 0;
  const maxOffset = Math.max(0, total - visibleCount);
  if (selectedIdx < visibleCount - 1) return 0;
  return Math.min(maxOffset, selectedIdx - visibleCount + 1);
}

export interface BoardLayoutMetrics {
  /** Channels rail width incl. its right hairline (0 = collapsed). */
  channelsWidth: number;
  /** Message feed width (0 = collapsed behind the thread drawer). Composer frame = this − 2. */
  messagesWidth: number;
  /** Thread drawer inner width (drawer − its left hairline). Text wraps at `threadWidth − 2`. */
  threadWidth: number;
  /** Rows available to the feed's message area. */
  maxFeedLines: number;
  /** Rows available to the thread drawer's line viewport (exactly what is rendered). */
  maxThreadLines: number;
}

/** Title row + hairline rule at the top of every Board pane. */
export const BOARD_PANE_HEADER_ROWS = 2;
/** Rounded composer / search frame: 2 border rows + 1 input row (more rows come via `extraInputRows`). */
export const BOARD_INPUT_FRAME_ROWS = 3;
/** Content panes (feed, thread drawer) never get narrower than this; they collapse instead. */
export const BOARD_MIN_PANE_COLS = 36;

/**
 * Text columns inside a Board composer for a pane `paneW` wide: pane padding (2) + frame border (2)
 * + frame padding (2) + the `› ` lead glyph (2). Use it for every composer row estimate.
 */
export function boardComposerTextWidth(paneW: number): number {
  return Math.max(12, Math.floor(paneW) - 8);
}

export interface ComposerDisplayLines {
  lines: string[];
  hiddenAbove: number;
  totalLines: number;
  paragraphCount: number;
}

export function buildComposerDisplayLines(
  text: string,
  width: number,
  maxVisibleLines = 4,
  showCursor = true,
): ComposerDisplayLines {
  const safeWidth = Math.max(10, width);
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const paragraphs = `${normalized}${showCursor ? "_" : ""}`.split("\n");
  const allLines: string[] = [];

  for (const para of paragraphs) {
    if (para.length <= safeWidth) {
      allLines.push(para);
      continue;
    }
    let rest = para;
    while (rest.length > safeWidth) {
      const slice = rest.slice(0, safeWidth);
      const lastSpace = slice.lastIndexOf(" ");
      if (lastSpace > 0) {
        allLines.push(rest.slice(0, lastSpace + 1));
        rest = rest.slice(lastSpace + 1);
      } else {
        allLines.push(slice);
        rest = rest.slice(safeWidth);
      }
    }
    allLines.push(rest);
  }

  const totalLines = allLines.length;
  const visibleCount = Math.max(1, maxVisibleLines);
  const hiddenAbove = Math.max(0, totalLines - visibleCount);
  const lines = hiddenAbove > 0 ? allLines.slice(totalLines - visibleCount) : allLines;

  return {
    lines,
    hiddenAbove,
    totalLines,
    paragraphCount: paragraphs.length,
  };
}

/**
 * Board geometry. Rows: every pane starts with a title row + hairline (`BOARD_PANE_HEADER_ROWS`);
 * an active composer / search prompt is a 3-row rounded frame (`BOARD_INPUT_FRAME_ROWS`) and every
 * additional input row (extra composer lines, `@mention` popup, typing indicator) arrives via
 * `extraInputRows`. Without an input frame the thread drawer keeps a 1-row status line.
 *
 * Columns: channels rail (shade + right hairline) | feed | thread drawer (left hairline). The rail
 * auto-collapses when the drawer opens; the feed collapses behind the drawer when either content
 * pane would drop under `BOARD_MIN_PANE_COLS`.
 */
export function computeBoardLayout(
  columns: number,
  rows: number,
  hasActiveInputBar: boolean,
  headerRows = 1,
  extraInputRows = 0,
  threadDrawerOpen = false,
): BoardLayoutMetrics {
  const bodyRows = Math.max(8, rows - headerRows - 1);
  const extra = Math.max(0, extraInputRows);
  const inputRows = hasActiveInputBar ? BOARD_INPUT_FRAME_ROWS : 0;

  if (threadDrawerOpen) {
    let messagesWidth = Math.floor(columns * 0.42);
    if (messagesWidth < BOARD_MIN_PANE_COLS || columns - messagesWidth < BOARD_MIN_PANE_COLS + 8) {
      messagesWidth = 0;
    }
    const drawerWidth = Math.max(1, columns - messagesWidth);
    const statusRows = hasActiveInputBar ? 0 : 1;
    return {
      channelsWidth: 0,
      messagesWidth,
      threadWidth: Math.max(1, drawerWidth - 1),
      maxFeedLines: Math.max(3, bodyRows - BOARD_PANE_HEADER_ROWS),
      maxThreadLines: Math.max(3, bodyRows - BOARD_PANE_HEADER_ROWS - inputRows - statusRows - extra),
    };
  }

  let channelsWidth = Math.max(22, Math.min(28, Math.floor(columns * 0.2)));
  if (columns - channelsWidth < BOARD_MIN_PANE_COLS + 8) channelsWidth = 0;
  const maxFeedLines = Math.max(3, bodyRows - BOARD_PANE_HEADER_ROWS - inputRows - extra);
  return {
    channelsWidth,
    messagesWidth: Math.max(1, columns - channelsWidth),
    threadWidth: 0,
    maxFeedLines,
    maxThreadLines: maxFeedLines,
  };
}

export type ThreadPromptMode = "none" | "search-fwd" | "search-bwd" | "filter";

export interface BoardViewProps {
  boardStatus?: string;
  boardAuth?: BoardAuthStatus;
  channelItems: BoardChannelItem[];
  selectedChannelIdx: number;
  visibleThreads: BoardThreadSummary[];
  selectedThreadIdx: number;
  threadDrawerOpen: boolean;
  activeThread: BoardThread | null;
  threadLines: ThreadRenderLine[];
  totalUnfilteredThreadLines: number;
  loadingThread: boolean;
  loadingBoard: boolean;
  spinnerFrame?: number;
  focusedPane: BoardFocusPane;
  threadScrollOffset: number;
  threadSearchQuery: string | null;
  threadSearchHighlightOn: boolean;
  threadMatchLineSet: Set<number>;
  threadActiveMatchLine: number | null;
  threadFilterPattern: string | null;
  threadFollowMode: boolean;
  threadPromptMode: ThreadPromptMode;
  threadPromptText: string;
  onThreadPromptChange?: (next: string) => void;
  threadPromptFocused?: boolean;
  threadPromptInputRef?: MutableRefObject<InputRenderable | null>;
  threadCountPrefix: string;
  threadStatusMessage: string | null;
  composerMode: "none" | "board-reply" | "board-post";
  composerFocused?: boolean;
  composerInputFocused?: boolean;
  composerText: string;
  onComposerChange?: (next: string) => void;
  composerTextareaRef?: MutableRefObject<TextareaRenderable | null>;
  composerEditingChannel?: boolean;
  composerChannelFocused?: boolean;
  onComposerChannelChange?: (next: string) => void;
  composerChannelInputRef?: MutableRefObject<InputRenderable | null>;
  mentionSuggestions?: MentionCandidate[];
  mentionSelectedIdx?: number;
  postTargetChannel: string;
  replyTargetChannel?: string;
  replyTargetTitle?: string;
  channelTypingNames?: string[];
  threadTypingNames?: string[];
  typingThreadIds?: Set<string>;
  typingChannels?: Set<string>;
  columns: number;
  rows: number;
  headerRows?: number;
  /** Clock override for relative times (tests). Defaults to `Date.now()`. */
  nowMs?: number;
}

// ---------------------------------------------------------------------------------------------
// Styled-span helpers
// ---------------------------------------------------------------------------------------------

function spanAttributes(sp: StyledSpan): number {
  let attrs = 0;
  if (sp.bold) attrs |= TextAttributes.BOLD;
  if (sp.italic) attrs |= TextAttributes.ITALIC;
  if (sp.underline) attrs |= TextAttributes.UNDERLINE;
  if (sp.dim) attrs |= TextAttributes.DIM;
  if (sp.strike) attrs |= TextAttributes.STRIKETHROUGH;
  return attrs;
}

/** Total display width of a span list. */
export function styledSpansWidth(spans: StyledSpan[]): number {
  let w = 0;
  for (const s of spans) w += displayWidth(s.text);
  return w;
}

/** Truncates a span list to `width` display columns, ending in `…` when cut. */
export function fitStyledSpans(spans: StyledSpan[], width: number): StyledSpan[] {
  const cols = Math.max(0, Math.floor(width));
  if (styledSpansWidth(spans) <= cols) return spans;
  if (cols === 0) return [];
  const out: StyledSpan[] = [];
  let used = 0;
  for (const sp of spans) {
    const w = displayWidth(sp.text);
    if (used + w <= cols - 1) {
      out.push(sp);
      used += w;
      continue;
    }
    const cut = truncateToWidth(sp.text, Math.max(0, cols - 1 - used), "");
    out.push({ ...sp, text: `${cut}…` });
    break;
  }
  return out;
}

function SpanText(props: { spans: StyledSpan[]; fg?: string; bg?: string; width?: number }) {
  const { spans, bg } = props;
  return (
    <text wrapMode="none" height={1} width={props.width} fg={props.fg ?? T.ink} bg={bg}>
      {spans.length === 0
        ? " "
        : spans.map((sp, i) => (
            <span key={i} fg={sp.fg ?? props.fg ?? T.ink} bg={sp.bg ?? bg} attributes={spanAttributes(sp)}>
              {sp.text}
            </span>
          ))}
    </text>
  );
}

/** Chip value colour: gold only for needs-you states, mint for done states. */
export function boardLabelTone(key: string, value: string): string {
  const k = key.toLowerCase();
  const v = value.toLowerCase();
  if ((k === "status" && v === "open") || (k === "blocks" && v === "merge")) return T.warn;
  if (["verified", "resolved", "done", "merged", "closed", "approved", "shipped", "fixed"].includes(v)) {
    return T.working;
  }
  if (["failed", "rejected", "error", "broken", "blocked"].includes(v)) return T.danger;
  return T.dim;
}

/** Compact label chips: muted key + coloured value (`status open  team billing`). No brackets. */
export function boardLabelChipSpans(entries: Array<[string, string]>, max = 3): StyledSpan[] {
  const out: StyledSpan[] = [];
  entries.slice(0, max).forEach(([k, v], idx) => {
    if (idx > 0) out.push({ text: "  ", fg: T.muted });
    out.push({ text: `${k} `, fg: T.muted });
    out.push({ text: v, fg: boardLabelTone(k, v) });
  });
  return out;
}

const BLOCK_MARKER_RE = /^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,9}[.)]\s+)/;

/** Flattens Markdown to one inline paragraph (feed previews: no block elements). */
export function flattenMarkdownInline(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((l) => !/^\s*(`{3,}|~{3,})/.test(l) && !/^\s*\|?\s*:?-{2,}/.test(l))
    .map((l) => l.replace(BLOCK_MARKER_RE, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function ageWithSuffix(age: string): string {
  return /^\d+[mhd]$/.test(age) ? `${age} ago` : age;
}

// ---------------------------------------------------------------------------------------------
// Feed blocks
// ---------------------------------------------------------------------------------------------

export interface BoardFeedBlock {
  thread: BoardThreadSummary;
  actualIdx: number;
  /** Rendered rows: header, ≤ 2 body rows, optional meta row. */
  rows: StyledSpan[][];
  height: number;
}

export interface BoardFeedBlockOptions {
  /** Show `#channel` on the header row (All activity / Open decisions views). */
  showChannel: boolean;
  spinnerFrame?: number;
  typingThreadIds?: Set<string>;
  selectedIdx?: number;
  nowMs?: number;
  /** Max body rows per message (default 2). */
  maxBodyRows?: number;
}

/** Builds feed message blocks for content width `cw` (rows are already fitted to `cw`). */
export function buildBoardFeedBlocks(
  threads: BoardThreadSummary[],
  cw: number,
  opts: BoardFeedBlockOptions,
): BoardFeedBlock[] {
  const width = Math.max(8, cw);
  const spin = brailleSpinner(opts.spinnerFrame ?? 0);
  const maxBody = Math.max(1, opts.maxBodyRows ?? 2);
  const now = opts.nowMs ?? Date.now();
  return threads.map((th, actualIdx) => {
    const isSel = actualIdx === opts.selectedIdx;
    const pending = th.id.startsWith(OPTIMISTIC_ID_PREFIX);
    const typing = Boolean(opts.typingThreadIds?.has(th.id));

    const authorLabel = th.isHuman ? humanAuthorLabel(th.authorLabel || "") : th.authorLabel || "unknown";
    const header: StyledSpan[] = [{ text: authorLabel, fg: T.ink, bold: true }];
    if (opts.showChannel && th.channel) {
      header.push({ text: "  " }, { text: `#${th.channel.replace(/^#/, "")}`, fg: T.focus });
    }
    if (pending) {
      header.push({ text: `  ${spin} sending…`, fg: T.muted });
    } else {
      const age = formatRelativeAge(th.createdAt || th.updatedAt, now);
      if (age) header.push({ text: `  ${age}`, fg: T.muted });
    }
    const chips = boardLabelChipSpans(Object.entries(th.labels ?? {}));
    if (chips.length > 0) header.push({ text: "  " }, ...chips);

    const raw = flattenMarkdownInline(th.title?.trim() || th.preview?.trim() || "") || "(empty message)";
    const inline = parseInlineMarkdown(raw, { fg: pending ? T.dim : T.ink }, true);
    const wrapped = wrapStyledSpans(inline, width);
    const body = wrapped.slice(0, maxBody);
    if (wrapped.length > maxBody && body.length > 0) {
      const last = body[body.length - 1]!;
      body[body.length - 1] = fitStyledSpans([...last, { text: " …", fg: T.muted }], width);
    }

    const rows: StyledSpan[][] = [fitStyledSpans(header, width), ...body.map((b) => fitStyledSpans(b, width))];

    if (th.replyCount > 0 || typing) {
      const meta: StyledSpan[] = [];
      if (th.replyCount > 0) {
        meta.push({ text: "↳ ", fg: T.muted });
        meta.push({
          text: `${th.replyCount} ${th.replyCount === 1 ? "reply" : "replies"}`,
          fg: isSel ? T.focus : T.dim,
          bold: true,
        });
        const lastAge = formatRelativeAge(th.updatedAt, now);
        if (lastAge) meta.push({ text: ` · last ${ageWithSuffix(lastAge)}`, fg: T.muted });
      }
      if (typing) {
        if (meta.length > 0) meta.push({ text: " · ", fg: T.muted });
        meta.push({ text: `${spin} `, fg: T.working }, { text: "typing…", fg: T.muted });
      } else if (th.replyCount > 0 && th.preview && th.preview !== th.title) {
        const preview = flattenMarkdownInline(th.preview);
        if (preview) meta.push({ text: ` · ${preview}`, fg: T.muted });
      }
      rows.push(fitStyledSpans(meta, width));
    }

    return { thread: th, actualIdx, rows, height: rows.length };
  });
}

/**
 * Picks the window of feed blocks around `selectedIdx` that fits `maxLines` rows, counting one
 * blank row between consecutive blocks. Returns total/offset rows for the scrollbar.
 */
export function sliceBoardFeedWindow(
  blocks: BoardFeedBlock[],
  selectedIdx: number,
  maxLines: number,
): { visible: BoardFeedBlock[]; hiddenAbove: number; hiddenBelow: number; totalRows: number; offsetRows: number; usedRows: number } {
  const totalRows = blocks.reduce((a, b) => a + b.height, 0) + Math.max(0, blocks.length - 1);
  if (blocks.length === 0) {
    return { visible: [], hiddenAbove: 0, hiddenBelow: 0, totalRows: 0, offsetRows: 0, usedRows: 0 };
  }
  const sel = Math.max(0, Math.min(blocks.length - 1, selectedIdx));
  const budget = Math.max(1, maxLines) + 1; // each block costs height + 1 gap; the last gap is free
  let start = sel;
  let end = sel;
  let used = blocks[sel]!.height + 1;
  // Prefer older context above (Slack newest-at-bottom), then newer below, then above again.
  while (start > 0 && used + blocks[start - 1]!.height + 1 <= budget) {
    start -= 1;
    used += blocks[start]!.height + 1;
  }
  while (end + 1 < blocks.length && used + blocks[end + 1]!.height + 1 <= budget) {
    end += 1;
    used += blocks[end]!.height + 1;
  }
  while (start > 0 && used + blocks[start - 1]!.height + 1 <= budget) {
    start -= 1;
    used += blocks[start]!.height + 1;
  }
  let offsetRows = 0;
  for (let i = 0; i < start; i++) offsetRows += blocks[i]!.height + 1;
  return {
    visible: blocks.slice(start, end + 1),
    hiddenAbove: start,
    hiddenBelow: blocks.length - 1 - end,
    totalRows,
    offsetRows,
    usedRows: used - 1,
  };
}

// ---------------------------------------------------------------------------------------------
// BoardView
// ---------------------------------------------------------------------------------------------

export function BoardView(props: BoardViewProps) {
  const {
    channelItems,
    selectedChannelIdx,
    visibleThreads,
    selectedThreadIdx,
    threadDrawerOpen,
    activeThread,
    threadLines,
    totalUnfilteredThreadLines,
    focusedPane,
    composerMode,
    composerFocused = true,
    composerText,
    composerEditingChannel,
    mentionSuggestions,
    mentionSelectedIdx,
    postTargetChannel,
    replyTargetChannel,
    threadPromptMode,
    threadPromptText,
    threadFilterPattern,
    threadFollowMode,
    threadSearchHighlightOn,
    threadMatchLineSet,
    threadActiveMatchLine,
    threadCountPrefix,
    threadStatusMessage,
    columns,
    rows,
  } = props;
  const spinnerFrame = props.spinnerFrame ?? 0;

  const headerRows = props.headerRows ?? 1;
  const bodyRows = Math.max(8, rows - headerRows - 1);
  const showComposerBox = composerMode !== "none" && threadPromptMode === "none";
  const hasActiveInputBar = showComposerBox || threadPromptMode !== "none";
  const baseLayout = computeBoardLayout(columns, rows, hasActiveInputBar, headerRows, 0, threadDrawerOpen);
  const activeComposerPaneWidth = threadDrawerOpen ? baseLayout.threadWidth : baseLayout.messagesWidth;
  const composerTextWidth = boardComposerTextWidth(activeComposerPaneWidth);
  const composerDisplay =
    showComposerBox && !composerEditingChannel
      ? buildComposerDisplayLines(composerText, composerTextWidth, 4, composerFocused)
      : { lines: [""], hiddenAbove: 0, totalLines: 1, paragraphCount: 1 };
  const showMentionPopup = Boolean(
    showComposerBox && composerFocused && !composerEditingChannel && mentionSuggestions && mentionSuggestions.length > 0,
  );
  const mentionRows = showMentionPopup ? mentionPopupRows(mentionSuggestions!.length) : 0;
  const channelTypingText = formatTypingIndicator(props.channelTypingNames ?? [], spinnerFrame);
  const threadTypingText = formatTypingIndicator(props.threadTypingNames ?? [], spinnerFrame);
  const showThreadTyping = threadDrawerOpen && threadPromptMode === "none" && Boolean(threadTypingText);
  const showChannelTyping = !threadDrawerOpen && Boolean(channelTypingText);
  const typingIndicatorRows = showThreadTyping || showChannelTyping ? 1 : 0;
  const composerInputRows = Math.min(4, Math.max(1, composerDisplay.lines.length));
  const extraInputRows =
    (showComposerBox && !composerEditingChannel ? composerInputRows - 1 + mentionRows : 0) + typingIndicatorRows;
  const { channelsWidth, messagesWidth, threadWidth, maxFeedLines, maxThreadLines } = computeBoardLayout(
    columns,
    rows,
    hasActiveInputBar,
    headerRows,
    extraInputRows,
    threadDrawerOpen,
  );
  const showRail = !threadDrawerOpen && channelsWidth > 0;
  const showFeed = messagesWidth > 0;

  const selectedChannel = channelItems[selectedChannelIdx] ?? channelItems[0];
  const isAllOrDecisions = selectedChannel?.kind === "all" || selectedChannel?.kind === "decisions";
  const channelHeaderLabel =
    selectedChannel?.kind === "channel" ? `#${selectedChannel.label}` : selectedChannel?.label ?? "All activity";

  const showNotReadyState =
    props.boardAuth && props.boardAuth.state !== "ready" && !activeThread && visibleThreads.length === 0;

  const paneRule = (pane: BoardFocusPane) => <Rule color={focusedPane === pane ? T.focus : T.border} />;

  // ---------------------------------------------------------------- composer / prompt frames
  const statusText = (() => {
    const parts: string[] = [];
    if (threadCountPrefix) parts.push(`count ${threadCountPrefix}`);
    if (threadStatusMessage) {
      parts.push(threadStatusMessage.startsWith("FOLLOW:") ? "following new replies" : threadStatusMessage);
    } else if (threadFilterPattern) {
      parts.push(`&${threadFilterPattern}`);
    }
    return parts.join(" · ");
  })();

  const renderComposer = (paneW: number, inDrawer: boolean) => {
    if (!showComposerBox) return null;
    const frameW = Math.max(12, paneW - 2);
    const isReply = composerMode === "board-reply";
    const replyCh = (replyTargetChannel ?? activeThread?.root.channel ?? postTargetChannel).replace(/^#/, "");
    const title = composerEditingChannel
      ? "Post to channel"
      : isReply
        ? `Reply in thread · #${replyCh}`
        : `Message #${postTargetChannel}`;
    const counter =
      composerDisplay.paragraphCount > 1
        ? `${composerDisplay.paragraphCount} lines`
        : composerDisplay.hiddenAbove > 0
          ? `↑${composerDisplay.hiddenAbove}`
          : "";
    const bottom = [inDrawer ? statusText : "", counter].filter(Boolean).join(" · ");
    const inputRows = composerEditingChannel ? 1 : composerInputRows;
    return (
      <box flexDirection="column" flexShrink={0} paddingLeft={1} paddingRight={1}>
        {showMentionPopup ? (
          <MentionAutocompletePopup
            candidates={mentionSuggestions!}
            selectedIdx={mentionSelectedIdx ?? 0}
            maxWidth={frameW}
            width={frameW}
          />
        ) : null}
        <ComposerFrame
          title={truncateToWidth(title, Math.max(4, frameW - 6))}
          bottomTitle={bottom ? truncateToWidth(bottom, Math.max(4, frameW - 6)) : undefined}
          focused={composerFocused}
          width={frameW}
          height={inputRows + 2}
        >
          {composerEditingChannel ? (
            <box flexDirection="row" height={1}>
              <text fg={T.focus} wrapMode="none" height={1}>
                Channel → #
              </text>
              <SingleLineInput
                value={postTargetChannel}
                onChange={(next) => props.onComposerChannelChange?.(next)}
                focused={props.composerChannelFocused ?? (composerFocused && Boolean(composerEditingChannel))}
                accentColor={T.focus}
                backgroundColor={T.paper}
                focusedBackgroundColor={T.paper}
                textColor={T.ink}
                focusedTextColor={T.ink}
                placeholder="general"
                sanitize={(raw) => raw.replace(/[\s#]+/g, "")}
                inputRef={props.composerChannelInputRef}
              />
            </box>
          ) : (
            <box flexDirection="row" height={inputRows}>
              <text fg={composerFocused ? T.focus : T.faint} wrapMode="none" width={2} height={1}>
                {composerDisplay.hiddenAbove > 0 ? "↑ " : "› "}
              </text>
              <ComposerTextarea
                value={composerText}
                onChange={(next) => props.onComposerChange?.(next)}
                focused={props.composerInputFocused ?? composerFocused}
                height={inputRows}
                accentColor={T.focus}
                backgroundColor={T.paper}
                focusedBackgroundColor={T.paper}
                placeholder={isReply ? "Reply in thread…" : `Message #${postTargetChannel}…`}
                textareaRef={props.composerTextareaRef}
              />
            </box>
          )}
        </ComposerFrame>
      </box>
    );
  };

  const renderPromptFrame = (paneW: number) => {
    if (threadPromptMode === "none") return null;
    const frameW = Math.max(12, paneW - 2);
    const glyph = threadPromptMode === "search-fwd" ? "/" : threadPromptMode === "search-bwd" ? "?" : "&";
    const title =
      threadPromptMode === "filter" ? "Filter thread" : threadPromptMode === "search-bwd" ? "Search backward" : "Search";
    return (
      <box flexDirection="column" flexShrink={0} paddingLeft={1} paddingRight={1}>
        <ComposerFrame
          title={title}
          bottomTitle={statusText ? truncateToWidth(statusText, Math.max(4, frameW - 6)) : undefined}
          focused
          width={frameW}
          height={3}
        >
          <box flexDirection="row" height={1}>
            <text fg={T.focus} wrapMode="none" height={1} width={1}>
              <b>{glyph}</b>
            </text>
            <SingleLineInput
              value={threadPromptText}
              onChange={(next) => props.onThreadPromptChange?.(next)}
              focused={props.threadPromptFocused ?? true}
              accentColor={T.focus}
              backgroundColor={T.paper}
              focusedBackgroundColor={T.paper}
              textColor={T.ink}
              focusedTextColor={T.ink}
              placeholder=""
              inputRef={props.threadPromptInputRef}
            />
          </box>
        </ComposerFrame>
      </box>
    );
  };

  const renderTypingRow = (text: string, width: number) => {
    const body = text.replace(/^\S+\s/, "");
    const spin = text.slice(0, text.length - body.length);
    return (
      <box height={1} flexShrink={0} paddingLeft={1}>
        <text wrapMode="none" height={1} fg={T.muted}>
          <span fg={T.working}>{spin}</span>
          {truncateToWidth(body, Math.max(4, width - 2 - displayWidth(spin)))}
        </text>
      </box>
    );
  };

  // ---------------------------------------------------------------- channels rail
  const renderRail = () => {
    const innerW = Math.max(8, channelsWidth - 1); // minus right hairline
    const railFocused = focusedPane === "channels";
    const firstChannelIdx = channelItems.findIndex((c) => c.kind === "channel");
    const hasGroupGap = firstChannelIdx > 0;
    const maxChannelRows = Math.max(3, bodyRows - BOARD_PANE_HEADER_ROWS - (hasGroupGap ? 1 : 0));
    const channelOffset = computeWindow(channelItems.length, selectedChannelIdx, maxChannelRows);
    const shown = channelItems.slice(channelOffset, channelOffset + maxChannelRows);
    const channelCount = channelItems.filter((c) => c.kind === "channel").length;
    return (
      <box
        flexDirection="column"
        width={channelsWidth}
        flexShrink={0}
        backgroundColor={T.pane}
        border={["right"]}
        borderColor={T.border}
      >
        <box height={1} paddingLeft={1} paddingRight={1} flexShrink={0}>
          <text wrapMode="none" height={1} fg={railFocused ? T.ink : T.dim}>
            <b>Channels</b>
            <span fg={T.muted}>{channelCount > 0 ? `  ${channelCount}` : ""}</span>
          </text>
        </box>
        {paneRule("channels")}
        {shown.map((item, offsetIdx) => {
          const actualIdx = channelOffset + offsetIdx;
          const isSel = actualIdx === selectedChannelIdx;
          const bg = isSel ? T.selection : T.pane;
          const isTyping = item.kind === "channel" && Boolean(props.typingChannels?.has(item.key));
          const attention = item.kind === "decisions" && item.count > 0;
          const glyph = item.kind === "all" ? "≡" : item.kind === "decisions" ? "◆" : "#";
          const glyphColor = attention ? T.warn : isSel ? T.dim : T.muted;
          const countStr = item.count > 0 ? String(item.count) : "";
          const countColor = attention ? T.warn : T.muted;
          const typingW = isTyping ? 2 : 0;
          const labelW = Math.max(3, innerW - 4 - displayWidth(countStr) - typingW - 2);
          const label = truncateToWidth(item.label, labelW);
          const gap = Math.max(1, innerW - 4 - displayWidth(label) - typingW - displayWidth(countStr) - 1);
          const labelColor = isSel ? T.ink : attention ? T.warn : T.dim;
          return (
            <box key={item.key} flexDirection="column" flexShrink={0}>
              {hasGroupGap && actualIdx === firstChannelIdx && offsetIdx > 0 ? <box height={1} /> : null}
              <box height={1} backgroundColor={bg} flexDirection="row">
                <text wrapMode="none" height={1} bg={bg} fg={labelColor}>
                  <span fg={railFocused ? T.focus : T.borderStrong}>{isSel ? "▎" : " "}</span>
                  <span fg={glyphColor}>{` ${glyph} `}</span>
                  {isSel || attention ? <b>{label}</b> : label}
                  <span>{" ".repeat(gap)}</span>
                  {isTyping ? <span fg={T.working}>{`${brailleSpinner(spinnerFrame)} `}</span> : null}
                  <span fg={countColor}>{countStr}</span>
                </text>
              </box>
            </box>
          );
        })}
      </box>
    );
  };

  // ---------------------------------------------------------------- feed
  // With the channels rail shown, one blank column keeps the rail's hairline and the selection
  // rail `▎` visually distinct (`│ ▎ @evans`, never `│▎`).
  const feedGutter = showRail ? 1 : 0;
  // gutter(0|1) + rail(1) + space(1) + content + space(1) + scrollbar(1)
  const feedCw = Math.max(8, messagesWidth - 4 - feedGutter);
  const feedBlocks = buildBoardFeedBlocks(visibleThreads, feedCw, {
    showChannel: isAllOrDecisions,
    spinnerFrame,
    typingThreadIds: props.typingThreadIds,
    selectedIdx: selectedThreadIdx,
    nowMs: props.nowMs,
    maxBodyRows: 2,
  });
  const feedWindow = sliceBoardFeedWindow(feedBlocks, selectedThreadIdx, maxFeedLines);

  const renderFeedContent = () => {
    if (showNotReadyState) {
      const auth = props.boardAuth!;
      const title =
        auth.state === "missing_cli"
          ? "Vercel CLI not installed"
          : auth.state === "unauthenticated"
            ? "Vercel login required"
            : "Board not configured";
      const hints = [
        ...(auth.error ? [auth.error] : []),
        auth.state === "unauthenticated" ? "Log in to Vercel, then connect a Board." : "Connect or create a Vercel Board to start.",
      ];
      const keyHints =
        auth.state === "unauthenticated"
          ? [
              { key: "L", label: "vercel login", priority: 2 },
              { key: "B", label: "board setup", priority: 1 },
            ]
          : [{ key: "B", label: "connect board", priority: 2 }];
      return <EmptyState title={title} hints={hints} keyHints={keyHints} width={Math.max(10, messagesWidth - 2)} />;
    }
    if (props.loadingBoard && visibleThreads.length === 0) {
      return (
        <box flexGrow={1} justifyContent="center" alignItems="center">
          <text wrapMode="none" height={1} fg={T.muted}>
            <span fg={T.focus}>{`${brailleSpinner(spinnerFrame)} `}</span>
            {truncateToWidth(`Loading ${channelHeaderLabel}…`, Math.max(8, messagesWidth - 6))}
          </text>
        </box>
      );
    }
    if (visibleThreads.length === 0) {
      return (
        <EmptyState
          title={`No messages in ${channelHeaderLabel} yet`}
          hints={["Write the first one below."]}
          width={Math.max(10, messagesWidth - 2)}
        />
      );
    }
    const feedFocused = focusedPane === "messages";
    return (
      <box flexDirection="row" flexGrow={1} height={maxFeedLines} paddingLeft={feedGutter}>
        <box flexDirection="column" flexGrow={1} justifyContent="flex-end" height={maxFeedLines}>
          {feedWindow.visible.map((blk, vi) => {
            const isSel = blk.actualIdx === selectedThreadIdx;
            const bg = isSel ? T.selection : T.paper;
            const railColor = isSel ? (feedFocused ? T.focus : T.borderStrong) : bg;
            return (
              <box key={blk.thread.id} flexDirection="column" flexShrink={0} marginTop={vi > 0 ? 1 : 0}>
                {blk.rows.map((row, ri) => (
                  <box key={ri} height={1} flexDirection="row" backgroundColor={bg}>
                    <text wrapMode="none" height={1} width={2} fg={railColor} bg={bg}>
                      {isSel ? "▎ " : "  "}
                    </text>
                    <SpanText spans={row} bg={bg} />
                  </box>
                ))}
              </box>
            );
          })}
        </box>
        <Scrollbar
          total={feedWindow.totalRows}
          visible={maxFeedLines}
          offset={feedWindow.offsetRows}
          height={maxFeedLines}
        />
      </box>
    );
  };

  const renderFeed = () => {
    const titleW = Math.max(8, messagesWidth - 2);
    const countText = ` (${visibleThreads.length} ${visibleThreads.length === 1 ? "message" : "messages"})`;
    const title = truncateToWidth(channelHeaderLabel, Math.max(4, titleW - displayWidth(countText)));
    return (
      <box
        flexDirection="column"
        width={threadDrawerOpen ? messagesWidth : undefined}
        flexGrow={threadDrawerOpen ? 0 : 1}
        flexShrink={threadDrawerOpen ? 0 : 1}
        backgroundColor={T.paper}
      >
        <box height={1} paddingLeft={1} paddingRight={1} flexShrink={0}>
          <text wrapMode="none" height={1} fg={focusedPane === "messages" ? T.ink : T.dim}>
            <b>{title}</b>
            <span fg={T.muted}>{countText}</span>
          </text>
        </box>
        {paneRule("messages")}
        <box flexDirection="column" height={maxFeedLines} flexShrink={0}>
          {renderFeedContent()}
        </box>
        {showChannelTyping && channelTypingText ? renderTypingRow(channelTypingText, messagesWidth) : null}
        {!threadDrawerOpen ? renderComposer(messagesWidth, false) : null}
      </box>
    );
  };

  // ---------------------------------------------------------------- thread drawer
  const maxThreadScroll = Math.max(0, threadLines.length - maxThreadLines);
  const clampedThreadScroll = Math.min(Math.max(0, props.threadScrollOffset), maxThreadScroll);
  const shownThreadLines = threadLines.slice(clampedThreadScroll, clampedThreadScroll + maxThreadLines);
  const pct = maxThreadScroll === 0 ? 100 : Math.round((clampedThreadScroll / maxThreadScroll) * 100);
  const threadContentW = boardThreadContentWidth(threadWidth); // gutter(1) + content + gap(1) + scrollbar(1)

  const renderThreadLine = (line: ThreadRenderLine, globalIdx: number) => {
    const isMatch = threadSearchHighlightOn && threadMatchLineSet.has(globalIdx);
    const isActive = threadSearchHighlightOn && threadActiveMatchLine === globalIdx;
    const baseBg = line.kind === "body" && line.bg ? line.bg : T.paper;
    const bg = isActive || isMatch ? T.selection : baseBg;
    let spans: StyledSpan[];
    switch (line.kind) {
      case "spacer":
        spans = [];
        break;
      case "divider": {
        const label = ` ${line.label} `;
        const tail = Math.max(0, threadContentW - 2 - displayWidth(label));
        spans = [
          { text: "──", fg: T.faint },
          { text: label, fg: T.muted },
          { text: "─".repeat(tail), fg: T.faint },
        ];
        break;
      }
      case "header": {
        spans = [{ text: line.author, fg: T.ink, bold: true }];
        if (line.channel) spans.push({ text: "  " }, { text: `#${line.channel.replace(/^#/, "")}`, fg: T.focus });
        if (line.pending) spans.push({ text: `  ${brailleSpinner(spinnerFrame)} sending…`, fg: T.muted });
        else if (line.timestamp) spans.push({ text: `  ${line.timestamp}`, fg: T.muted });
        break;
      }
      case "labels":
        spans = boardLabelChipSpans(line.entries, 8);
        break;
      case "body":
        spans = line.spans ?? (line.text ? [{ text: line.text, fg: T.ink }] : []);
        break;
    }
    const fitted = fitStyledSpans(
      isActive || isMatch ? spans.map((s) => ({ ...s, bg: undefined })) : spans,
      threadContentW,
    );
    return (
      <box key={line.key} height={1} flexDirection="row" backgroundColor={bg} flexShrink={0}>
        <text wrapMode="none" height={1} width={1} bg={bg} fg={isActive ? T.focus : isMatch ? T.borderStrong : bg}>
          {isActive || isMatch ? "▌" : " "}
        </text>
        <SpanText spans={fitted} bg={bg} />
      </box>
    );
  };

  const renderThreadTitle = () => {
    if (!activeThread) {
      return (
        <box height={1} paddingLeft={1} flexShrink={0}>
          <text wrapMode="none" height={1} fg={T.dim}>
            <b>Thread</b>
          </text>
        </box>
      );
    }
    const root = activeThread.root;
    const { author } = formatAuthor(root);
    const replies = activeThread.replies.length;
    const position =
      threadLines.length > 0
        ? `${clampedThreadScroll + 1}-${Math.min(threadLines.length, clampedThreadScroll + maxThreadLines)}/${threadLines.length}${threadFilterPattern ? `/${totalUnfilteredThreadLines}` : ""} (${pct}%)`
        : "";
    const availW = Math.max(8, threadWidth - 2);
    const base: StyledSpan[] = [];
    if (threadFilterPattern) base.push({ text: "& ", fg: T.focus, bold: true });
    base.push(
      { text: "Thread · ", fg: focusedPane === "thread" ? T.ink : T.dim, bold: true },
      { text: `#${root.channel.replace(/^#/, "")}`, fg: T.focus, bold: true },
    );
    const sep = (): StyledSpan => ({ text: " · ", fg: T.faint });
    const optional: StyledSpan[][] = [
      [sep(), { text: `${replies} ${replies === 1 ? "reply" : "replies"}`, fg: T.muted }],
      [sep(), { text: author, fg: T.dim }],
      [sep(), { text: formatTimestamp(root.createdAt), fg: T.muted }],
    ];
    const follow: StyledSpan[] = threadFollowMode ? [{ text: "  FOLLOW", fg: T.working, bold: true }] : [];
    const rightW = position ? displayWidth(position) + 2 : 0;
    const leftBudget = Math.max(4, availW - rightW);
    // Drop the least important segments (time, then author, then reply count) until it fits.
    let keep = optional.length;
    const compose = (n: number): StyledSpan[] => {
      const segs = optional.slice(0, n);
      // display order: channel · author · time · replies
      const ordered = [segs[1], segs[2], segs[0]].filter(Boolean) as StyledSpan[][];
      return [...base, ...ordered.flat(), ...follow];
    };
    while (keep > 0 && styledSpansWidth(compose(keep)) > leftBudget) keep -= 1;
    const left = fitStyledSpans(compose(keep), leftBudget);
    const gap = Math.max(1, availW - styledSpansWidth(left) - (position ? displayWidth(position) : 0));
    return (
      <box height={1} paddingLeft={1} paddingRight={1} flexShrink={0}>
        <SpanText spans={[...left, { text: " ".repeat(gap) }, ...(position ? [{ text: position, fg: T.muted }] : [])]} />
      </box>
    );
  };

  const renderThreadBody = () => {
    if (!activeThread) {
      return (
        <box flexGrow={1} justifyContent="center" alignItems="center" height={maxThreadLines}>
          <text wrapMode="none" height={1} fg={T.muted}>
            <span fg={T.focus}>{`${brailleSpinner(spinnerFrame)} `}</span>
            Loading thread…
          </text>
        </box>
      );
    }
    if (threadLines.length === 0 && threadFilterPattern) {
      return (
        <box flexGrow={1} justifyContent="center" alignItems="center" height={maxThreadLines}>
          <text wrapMode="none" height={1} fg={T.muted}>
            {truncateToWidth(`No lines match &${threadFilterPattern}`, Math.max(8, threadWidth - 2))}
          </text>
        </box>
      );
    }
    return (
      <box flexDirection="row" height={maxThreadLines} flexShrink={0}>
        <box flexDirection="column" flexGrow={1} height={maxThreadLines}>
          {shownThreadLines.map((line, localIdx) => renderThreadLine(line, clampedThreadScroll + localIdx))}
        </box>
        <Scrollbar
          total={threadLines.length}
          visible={maxThreadLines}
          offset={clampedThreadScroll}
          height={maxThreadLines}
        />
      </box>
    );
  };

  const renderDrawer = () => (
    <box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      backgroundColor={T.paper}
      {...(showFeed ? { border: ["left"] as ("left")[], borderColor: T.border } : { paddingLeft: 1 })}
    >
      {renderThreadTitle()}
      {paneRule("thread")}
      <box flexDirection="column" height={maxThreadLines} flexShrink={0}>
        {renderThreadBody()}
      </box>
      {!hasActiveInputBar ? (
        <box height={1} paddingLeft={1} flexShrink={0}>
          <text wrapMode="none" height={1} fg={threadFollowMode ? T.working : T.muted}>
            {truncateToWidth(statusText || (threadFollowMode ? "following new replies" : " "), Math.max(4, threadWidth - 2))}
          </text>
        </box>
      ) : null}
      {showThreadTyping && threadTypingText ? renderTypingRow(threadTypingText, threadWidth) : null}
      {threadPromptMode !== "none" ? renderPromptFrame(threadWidth) : renderComposer(threadWidth, true)}
    </box>
  );

  return (
    <box flexDirection="row" flexGrow={1} backgroundColor={T.paper}>
      {showRail ? renderRail() : null}
      {showFeed ? renderFeed() : null}
      {threadDrawerOpen ? renderDrawer() : null}
    </box>
  );
}
