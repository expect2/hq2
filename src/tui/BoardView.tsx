import type {
  AgentSession,
  BoardAuthStatus,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  Team,
} from "../shared/protocol.js";
import { brailleSpinner, buildPulseBarSpans } from "./animations.js";
import { formatCompactModel, T, truncate } from "./tokens.js";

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

export function MentionAutocompletePopup(props: {
  candidates: MentionCandidate[];
  selectedIdx: number;
  maxWidth: number;
}) {
  const { candidates, selectedIdx, maxWidth } = props;
  if (candidates.length === 0) return null;
  const clampedIdx = Math.max(0, Math.min(candidates.length - 1, selectedIdx));
  const innerW = Math.max(20, maxWidth - 4);

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      paddingLeft={1}
      paddingRight={1}
    >
      <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
        <text fg={T.dim} wrapMode="none" height={1}>
          <b>Tag team or agent</b>
        </text>
        <text fg={T.muted} wrapMode="none" height={1}>
          ↑/↓ select · Tab insert · Esc
        </text>
      </box>
      {candidates.map((c, idx) => {
        const isSel = idx === clampedIdx;
        const labelColor = c.kind === "agent" ? T.working : T.warn;
        const labelBudget = Math.max(12, Math.floor(innerW * 0.52));
        const labelText = truncate(c.label, labelBudget);
        const detailBudget = Math.max(8, innerW - labelText.length - 4);
        return (
          <box
            key={`${c.kind}:${c.insert}`}
            flexDirection="row"
            justifyContent="space-between"
            backgroundColor={isSel ? T.selection : T.elevated}
            height={1}
          >
            <text fg={isSel ? T.ink : T.dim} wrapMode="none" height={1}>
              {isSel ? "▸ " : "  "}
              <span fg={labelColor}>
                <b>{labelText}</b>
              </span>
            </text>
            <text fg={isSel ? T.dim : T.muted} wrapMode="none" height={1}>
              {truncate(c.detail, detailBudget)}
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
      label: "All channels",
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
  if (channelKey === BOARD_CHANNEL_ALL) return threads;
  if (channelKey === BOARD_CHANNEL_DECISIONS) {
    return threads.filter((t) => t.labels.status === "open");
  }
  const clean = channelKey.trim().replace(/^#/, "");
  return threads.filter((t) => t.channel.trim().replace(/^#/, "") === clean);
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

export function wrapTextLines(text: string, width: number): string[] {
  const safeWidth = Math.max(12, width);
  const out: string[] = [];
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");

  for (const raw of rawLines) {
    if (!raw.trim()) {
      out.push("");
      continue;
    }
    const words = raw.split(/(\s+)/);
    let current = "";
    for (const token of words) {
      if (!token) continue;
      if (current.length + token.length <= safeWidth) {
        current += token;
      } else {
        if (current.trimEnd().length > 0) {
          out.push(current.trimEnd());
          current = "";
        }
        const trimmed = token.trimStart();
        if (trimmed.length <= safeWidth) {
          current = trimmed;
        } else {
          // Break long unbroken token (e.g. URL) cleanly across lines
          let rest = trimmed;
          while (rest.length > safeWidth) {
            out.push(rest.slice(0, safeWidth));
            rest = rest.slice(safeWidth);
          }
          current = rest;
        }
      }
    }
    if (current.trimEnd().length > 0) {
      out.push(current.trimEnd());
    }
  }
  return out.length > 0 ? out : [""];
}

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
  | { kind: "body"; key: string; text: string }
  | { kind: "divider"; key: string; label: string }
  | { kind: "spacer"; key: string };

function formatAuthor(m: BoardMessage): { author: string; isAgent: boolean } {
  if (m.by?.profile) {
    return { author: `@${m.by.profile}`, isAgent: true };
  }
  return { author: m.by?.handle ?? m.by?.name ?? "you", isAgent: false };
}

export function buildThreadRenderLines(
  thread: BoardThread,
  wrapWidth: number,
): ThreadRenderLine[] {
  const lines: ThreadRenderLine[] = [];
  const appendMessage = (m: BoardMessage, isRoot: boolean) => {
    const { author, isAgent } = formatAuthor(m);
    lines.push({
      kind: "header",
      key: `hdr:${m.id}`,
      author,
      isAgent,
      timestamp: formatTimestamp(m.createdAt),
      channel: isRoot ? m.channel : undefined,
      pending: m.id.startsWith(OPTIMISTIC_ID_PREFIX),
    });
    const labelEntries = Object.entries(m.labels ?? {});
    if (labelEntries.length > 0) {
      lines.push({ kind: "labels", key: `lbl:${m.id}`, entries: labelEntries });
    }
    const wrapped = wrapTextLines(m.text, wrapWidth);
    wrapped.forEach((lineText, idx) => {
      lines.push({ kind: "body", key: `body:${m.id}:${idx}`, text: lineText });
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
        : "No replies yet · press [r] to reply",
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
  channelsWidth: number;
  messagesWidth: number;
  threadWidth: number;
  maxThreadLines: number;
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

function tailSlice(text: string, maxLen: number): string {
  const safe = Math.max(4, maxLen);
  if (text.length <= safe) return text;
  return `…${text.slice(-(safe - 1))}`;
}

export function computeBoardLayout(
  columns: number,
  rows: number,
  hasActiveInputBar: boolean,
  headerRows = 1,
  extraInputRows = 0,
): BoardLayoutMetrics {
  const channelsWidth = Math.max(24, Math.min(28, Math.floor(columns * 0.22)));
  const messagesWidth = Math.max(30, Math.min(48, Math.floor(columns * 0.34)));
  const threadWidth = Math.max(24, columns - channelsWidth - messagesWidth - 4);
  const inputReserve = hasActiveInputBar ? 5 + Math.max(0, extraInputRows) : 1;
  const bodyRows = Math.max(8, rows - headerRows - 1);
  const maxThreadLines = Math.max(4, bodyRows - 4 - inputReserve);
  return { channelsWidth, messagesWidth, threadWidth, maxThreadLines };
}

export type ThreadPromptMode = "none" | "search-fwd" | "search-bwd" | "filter";

export interface BoardViewProps {
  boardStatus?: string;
  boardAuth?: BoardAuthStatus;
  channelItems: BoardChannelItem[];
  selectedChannelIdx: number;
  visibleThreads: BoardThreadSummary[];
  selectedThreadIdx: number;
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
  threadCountPrefix: string;
  threadStatusMessage: string | null;
  composerMode: "none" | "board-reply" | "board-post";
  composerFocused?: boolean;
  composerText: string;
  composerEditingChannel?: boolean;
  mentionSuggestions?: MentionCandidate[];
  mentionSelectedIdx?: number;
  postTargetChannel: string;
  replyTargetChannel?: string;
  replyTargetTitle?: string;
  columns: number;
  rows: number;
  headerRows?: number;
}

export function BoardView(props: BoardViewProps) {
  const {
    channelItems,
    selectedChannelIdx,
    visibleThreads,
    selectedThreadIdx,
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
    replyTargetTitle,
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

  const headerRows = props.headerRows ?? 1;
  const bodyRows = Math.max(8, rows - headerRows - 1);
  const showComposerBox = composerMode !== "none" && threadPromptMode === "none";
  const hasActiveInputBar = showComposerBox || threadPromptMode !== "none";
  const baseLayout = computeBoardLayout(columns, rows, hasActiveInputBar, headerRows);
  const composerTextWidth = Math.max(12, baseLayout.threadWidth - 6);
  const composerDisplay =
    showComposerBox && !composerEditingChannel
      ? buildComposerDisplayLines(composerText, composerTextWidth, 4, composerFocused)
      : { lines: [""], hiddenAbove: 0, totalLines: 1, paragraphCount: 1 };
  const mentionRows =
    showComposerBox && composerFocused && !composerEditingChannel && mentionSuggestions && mentionSuggestions.length > 0
      ? mentionSuggestions.length + 3
      : 0;
  const extraInputRows =
    showComposerBox && !composerEditingChannel
      ? Math.max(0, composerDisplay.lines.length - 1) + mentionRows
      : 0;
  const { channelsWidth, messagesWidth, threadWidth, maxThreadLines } = computeBoardLayout(
    columns,
    rows,
    hasActiveInputBar,
    headerRows,
    extraInputRows,
  );

  const selectedChannel = channelItems[selectedChannelIdx] ?? channelItems[0];
  const isAllOrDecisions =
    selectedChannel?.kind === "all" || selectedChannel?.kind === "decisions";

  // Channel list scroll window (leave room for header + divider)
  const maxChannelRows = Math.max(4, bodyRows - 4);
  const channelOffset = computeWindow(channelItems.length, selectedChannelIdx, maxChannelRows);
  const shownChannels = channelItems.slice(channelOffset, channelOffset + maxChannelRows);

  // Message cards scroll window (each card is 3 rows tall)
  const maxMessageCards = Math.max(3, Math.floor((bodyRows - 5) / 3));
  const messageOffset = computeWindow(visibleThreads.length, selectedThreadIdx, maxMessageCards);
  const shownThreads = visibleThreads.slice(messageOffset, messageOffset + maxMessageCards);
  const hiddenThreadsAbove = messageOffset;
  const hiddenThreadsBelow = Math.max(0, visibleThreads.length - (messageOffset + shownThreads.length));

  // Thread reader scroll clamping
  const maxThreadScroll = Math.max(0, threadLines.length - maxThreadLines);
  const clampedThreadScroll = Math.min(props.threadScrollOffset, maxThreadScroll);
  const shownThreadLines = threadLines.slice(
    clampedThreadScroll,
    clampedThreadScroll + maxThreadLines,
  );
  const pct =
    maxThreadScroll === 0
      ? 100
      : Math.round((clampedThreadScroll / maxThreadScroll) * 100);

  const paneBorder = (pane: BoardFocusPane) =>
    focusedPane === pane ? T.ink : T.border;

  const channelHeaderLabel =
    selectedChannel?.kind === "channel"
      ? `#${selectedChannel.label}`
      : selectedChannel?.label ?? "All channels";

  return (
    <box flexDirection="row" flexGrow={1} backgroundColor={T.paper}>
      {/* Pane 1: Channels Sidebar */}
      <box
        flexDirection="column"
        width={channelsWidth}
        backgroundColor={T.pane}
        border
        borderColor={paneBorder("channels")}
        paddingLeft={1}
        paddingRight={1}
      >
        <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
          <text fg={focusedPane === "channels" ? T.ink : T.dim} wrapMode="none" height={1}>
            <b>Channels</b>
          </text>
          <text fg={T.muted} wrapMode="none" height={1}>
            [B]
          </text>
        </box>

        {shownChannels.map((item, offsetIdx) => {
          const actualIdx = channelOffset + offsetIdx;
          const isSel = actualIdx === selectedChannelIdx;
          const showDividerBefore = item.kind === "channel" && actualIdx === 2;
          const prefix =
            item.kind === "all" ? "★ " : item.kind === "decisions" ? "! " : "# ";
          const countStr = String(item.count);
          const nameAvail = Math.max(8, channelsWidth - 9 - countStr.length);
          const textColor = isSel
            ? T.ink
            : item.highlightWarn
              ? T.warn
              : T.dim;

          return (
            <box key={item.key} flexDirection="column">
              {showDividerBefore ? (
                <text fg={T.border} wrapMode="none" height={1}>
                  {"─".repeat(Math.max(4, channelsWidth - 4))}
                </text>
              ) : null}
              <box
                flexDirection="row"
                justifyContent="space-between"
                backgroundColor={isSel ? T.selection : T.pane}
                height={1}
              >
                <text fg={textColor} wrapMode="none" height={1}>
                  {isSel ? "▸ " : "  "}
                  {prefix}
                  {truncate(item.label, nameAvail)}
                </text>
                <text
                  fg={item.highlightWarn ? T.warn : isSel ? T.dim : T.muted}
                  wrapMode="none"
                  height={1}
                >
                  {countStr}
                </text>
              </box>
            </box>
          );
        })}
      </box>

      {/* Pane 2: Channel Conversations / Messages */}
      <box
        flexDirection="column"
        width={messagesWidth}
        backgroundColor={T.pane}
        border
        borderColor={paneBorder("messages")}
        paddingLeft={1}
        paddingRight={1}
      >
        <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
          <text fg={focusedPane === "messages" ? T.ink : T.dim} wrapMode="none" height={1}>
            <b>{truncate(channelHeaderLabel, Math.max(10, messagesWidth - 16))}</b>{" "}
            <span fg={T.muted}>({visibleThreads.length})</span>
          </text>
          <text fg={T.muted} wrapMode="none" height={1}>
            [p] new post
          </text>
        </box>

        {props.loadingBoard && visibleThreads.length === 0 ? (
          <text fg={T.dim} wrapMode="none" height={1}>
            <span fg={T.working}>{brailleSpinner(props.spinnerFrame ?? 0)} </span>
            Loading conversations…{" "}
            {buildPulseBarSpans(props.spinnerFrame ?? 0, 8, T.working).map((sp, i) => (
              <span key={i} fg={sp.fg}>
                {sp.bold ? <b>{sp.text}</b> : sp.text}
              </span>
            ))}
          </text>
        ) : visibleThreads.length === 0 ? (
          <box flexDirection="column" gap={1}>
            <text fg={T.muted}>No messages in {channelHeaderLabel}.</text>
            <text fg={T.dim}>Press [p] to start a conversation, or [R] to refresh.</text>
          </box>
        ) : (
          <box flexDirection="column" flexGrow={1}>
            {hiddenThreadsAbove > 0 ? (
              <text fg={T.muted} wrapMode="none" height={1}>
                ↑ {hiddenThreadsAbove} newer above
              </text>
            ) : null}
            {shownThreads.map((th, offsetIdx) => {
              const actualIdx = messageOffset + offsetIdx;
              const isSel = actualIdx === selectedThreadIdx;
              const isPendingThread = th.id.startsWith(OPTIMISTIC_ID_PREFIX);
              const age = isPendingThread
                ? `${brailleSpinner(props.spinnerFrame ?? 0)} sending`
                : formatRelativeAge(th.updatedAt);
              const replyTag =
                th.replyCount > 0 ? `${th.replyCount}r` : "";
              const labelTags = Object.entries(th.labels)
                .slice(0, 3)
                .map(([k, v]) => `${k}=${v}`)
                .join(" ");
              const hasOpenDecision = th.labels.status === "open" || th.labels.blocks === "merge";
              const innerW = Math.max(16, messagesWidth - 6);
              const metaBudget = Math.max(12, innerW - (replyTag ? replyTag.length + 2 : 0));
              const agePart = age ? ` · ${age}` : "";
              const chPart = isAllOrDecisions ? ` #${th.channel}` : "";
              const authorBudget = Math.max(6, Math.min(16, metaBudget - agePart.length - Math.min(chPart.length, 12)));
              const authorText = truncate(th.authorLabel, authorBudget);
              const chAvail = Math.max(0, metaBudget - authorText.length - agePart.length);
              const chText = isAllOrDecisions && chAvail >= 3 ? truncate(chPart, chAvail) : "";
              const subLine =
                th.replyCount > 0 && th.preview && th.preview !== th.title
                  ? `↳ ${th.preview}`
                  : labelTags;

              return (
                <box
                  key={th.id}
                  flexDirection="column"
                  backgroundColor={isSel ? T.selection : T.pane}
                  marginBottom={0}
                >
                  {/* Line 1: Author · Age · #channel · replies */}
                  <box flexDirection="row" justifyContent="space-between" height={1}>
                    <text fg={isSel ? T.ink : T.dim} wrapMode="none" height={1}>
                      {isSel ? "▸ " : "  "}
                      <span fg={th.isHuman ? T.warn : T.working}>
                        <b>{authorText}</b>
                      </span>
                      {agePart ? <span fg={T.muted}>{agePart}</span> : null}
                      {chText ? (
                        <span fg={hasOpenDecision ? T.warn : T.muted}>{chText}</span>
                      ) : null}
                    </text>
                    {replyTag ? (
                      <text fg={T.dim} wrapMode="none" height={1}>
                        {replyTag}
                      </text>
                    ) : null}
                  </box>
                  {/* Line 2: Message first line */}
                  <text fg={isSel ? T.ink : T.dim} wrapMode="none" height={1}>
                    {"  "}
                    {isSel ? <b>{truncate(th.title, innerW)}</b> : truncate(th.title, innerW)}
                  </text>
                  {/* Line 3: Latest reply preview or labels */}
                  <text
                    fg={hasOpenDecision && !th.replyCount ? T.warn : T.muted}
                    wrapMode="none"
                    height={1}
                  >
                    {"  "}
                    {subLine ? truncate(subLine, innerW) : " "}
                  </text>
                </box>
              );
            })}
            {hiddenThreadsBelow > 0 ? (
              <text fg={T.muted} wrapMode="none" height={1}>
                ↓ {hiddenThreadsBelow} older below
              </text>
            ) : null}
          </box>
        )}
      </box>

      {/* Pane 3: Full Thread Reader + Composer */}
      <box
        flexDirection="column"
        flexGrow={1}
        backgroundColor={T.paper}
        border
        borderColor={paneBorder("thread")}
        paddingLeft={1}
        paddingRight={1}
      >
        {props.boardAuth && props.boardAuth.state !== "ready" && !activeThread && visibleThreads.length === 0 ? (
          <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1} gap={1}>
            <text fg={T.warn}>
              <b>
                {props.boardAuth.state === "missing_cli"
                  ? "Vercel CLI not installed"
                  : props.boardAuth.state === "unauthenticated"
                    ? "Vercel login required for Vercel Board"
                    : "Vercel Board not configured"}
              </b>
            </text>
            {props.boardAuth.error ? <text fg={T.dim}>{props.boardAuth.error}</text> : null}
            <text fg={T.ink}>
              {props.boardAuth.state === "unauthenticated"
                ? "Press [L] to run `vercel login`, or [B] to open Board setup."
                : "Press [B] to connect or create a Vercel Board (or run `hq2 board setup`)."}
            </text>
          </box>
        ) : activeThread ? (
          <box flexDirection="column" flexGrow={1}>
            {/* Thread Header */}
            <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
              <text fg={focusedPane === "thread" ? T.ink : T.dim} wrapMode="none" height={1}>
                {threadFilterPattern ? (
                  <span fg={T.warn}>
                    <b>&amp; </b>
                  </span>
                ) : null}
                <b>Thread · #{activeThread.root.channel}</b>
                {threadFollowMode ? (
                  <span fg={T.working}>
                    {" "}
                    <b>FOLLOW</b>
                  </span>
                ) : null}
              </text>
              <text fg={T.muted} wrapMode="none" height={1}>
                {threadLines.length > 0
                  ? `${clampedThreadScroll + 1}-${Math.min(threadLines.length, clampedThreadScroll + maxThreadLines)}/${threadLines.length}${threadFilterPattern ? `/${totalUnfilteredThreadLines}` : ""} (${pct}%)`
                  : "[r] reply"}
              </text>
            </box>

            {/* Scrollable Messages */}
            <box flexDirection="column" flexGrow={1}>
              {threadLines.length === 0 && threadFilterPattern ? (
                <text fg={T.warn} wrapMode="none" height={1}>
                  No lines match filter &amp;{threadFilterPattern} — press &amp; then Enter to clear.
                </text>
              ) : (
                shownThreadLines.map((line, localIdx) => {
                  const globalLineIdx = clampedThreadScroll + localIdx;
                  const isMatch = threadSearchHighlightOn && threadMatchLineSet.has(globalLineIdx);
                  const isActiveMatch =
                    threadSearchHighlightOn && threadActiveMatchLine === globalLineIdx;
                  const rowBg = isActiveMatch || isMatch ? T.selection : T.paper;

                  if (line.kind === "spacer") {
                    return (
                      <text key={line.key} fg={T.paper} height={1}>
                        {" "}
                      </text>
                    );
                  }
                  if (line.kind === "divider") {
                    const pad = Math.max(2, threadWidth - line.label.length - 6);
                    return (
                      <box key={line.key} backgroundColor={rowBg} height={1}>
                        <text fg={isActiveMatch ? T.warn : T.muted} wrapMode="none" height={1}>
                          ── {line.label} {"─".repeat(pad)}
                        </text>
                      </box>
                    );
                  }
                  if (line.kind === "header") {
                    return (
                      <box key={line.key} backgroundColor={rowBg} height={1}>
                        <text fg={T.ink} wrapMode="none" height={1}>
                          {isActiveMatch ? <span fg={T.warn}>▸ </span> : null}
                          <span fg={line.isAgent ? T.working : T.warn}>
                            <b>{line.author}</b>
                          </span>
                          {line.pending ? (
                            <span fg={T.working}>
                              {"  "}
                              {brailleSpinner(props.spinnerFrame ?? 0)} sending…
                            </span>
                          ) : line.timestamp ? (
                            <span fg={T.muted}>  {line.timestamp}</span>
                          ) : null}
                        </text>
                      </box>
                    );
                  }
                  if (line.kind === "labels") {
                    return (
                      <box key={line.key} backgroundColor={rowBg} height={1}>
                        <text fg={T.muted} wrapMode="none" height={1}>
                          {isActiveMatch ? <span fg={T.warn}>▸ </span> : null}
                          {line.entries.map(([k, v], idx) => {
                            const warn = (k === "status" && v === "open") || (k === "blocks" && v === "merge");
                            return (
                              <span key={`${k}=${v}`} fg={warn ? T.warn : T.dim}>
                                {idx > 0 ? " " : ""}[{k}={v}]
                              </span>
                            );
                          })}
                        </text>
                      </box>
                    );
                  }
                  return (
                    <box key={line.key} backgroundColor={rowBg} height={1}>
                      <text fg={isActiveMatch ? T.warn : T.ink} wrapMode="none" height={1}>
                        {isActiveMatch ? "▸ " : ""}
                        {line.text || " "}
                      </text>
                    </box>
                  );
                })
              )}
            </box>

            {/* `less` Search / Filter Prompt or Thread Status Bar */}
            {threadPromptMode !== "none" ? (
              <box
                backgroundColor={T.elevated}
                border
                borderColor={T.warn}
                paddingLeft={1}
                paddingRight={1}
              >
                <text fg={T.ink}>
                  <span fg={T.warn}>
                    <b>
                      {threadPromptMode === "search-fwd"
                        ? "/"
                        : threadPromptMode === "search-bwd"
                          ? "?"
                          : "&"}
                    </b>
                  </span>
                  {threadPromptText}_
                  <span fg={T.muted}>
                    {" "}
                    {threadPromptMode === "filter"
                      ? "(Enter filter, empty clears · ! negates)"
                      : "(Enter search · ! negates · Esc cancel)"}
                  </span>
                </text>
              </box>
            ) : !showComposerBox || threadCountPrefix || threadStatusMessage || threadFollowMode ? (
              <text
                fg={
                  threadCountPrefix || threadStatusMessage || threadFollowMode
                    ? threadFollowMode
                      ? T.working
                      : T.warn
                    : T.muted
                }
                wrapMode="none"
                height={1}
              >
                {truncate(
                  threadCountPrefix
                    ? `count: ${threadCountPrefix}  (j/k/d/u/g/G/%/n)`
                    : threadFollowMode
                      ? "FOLLOW: waiting for new replies · Esc / q / Ctrl+C to stop"
                      : threadStatusMessage
                        ? threadStatusMessage
                        : focusedPane === "thread"
                          ? `${threadFilterPattern ? `&${threadFilterPattern} · ` : ""}r reply · p post · Space/b page · / search · & filter · F follow · q back`
                          : "[Enter/→] open less reader · [r] reply · [p] new post · [R] refresh",
                  Math.max(12, threadWidth - 2),
                )}
              </text>
            ) : null}
          </box>
        ) : props.loadingThread ? (
          <box flexGrow={1} justifyContent="center" alignItems="center">
            <text fg={T.dim} wrapMode="none" height={1}>
              <span fg={T.working}>{brailleSpinner(props.spinnerFrame ?? 0)} </span>
              Loading thread…{" "}
              {buildPulseBarSpans(props.spinnerFrame ?? 0, 10, T.working).map((sp, i) => (
                <span key={i} fg={sp.fg}>
                  {sp.bold ? <b>{sp.text}</b> : sp.text}
                </span>
              ))}
            </text>
          </box>
        ) : (
          <box flexGrow={1} justifyContent="center" alignItems="center">
            <text fg={T.dim}>Select a conversation to read its thread, or type below to post.</text>
          </box>
        )}

        {/* `@mention` Autocomplete Popup (teams, @all, and agents) */}
        {showComposerBox &&
        composerFocused &&
        !composerEditingChannel &&
        mentionSuggestions &&
        mentionSuggestions.length > 0 ? (
          <MentionAutocompletePopup
            candidates={mentionSuggestions}
            selectedIdx={mentionSelectedIdx ?? 0}
            maxWidth={threadWidth}
          />
        ) : null}

        {/* Persistent Always-Open Composer Box (Reply or New Channel Post) */}
        {showComposerBox && composerMode === "board-reply" ? (
          <box
            flexDirection="column"
            backgroundColor={composerFocused ? T.elevated : T.pane}
            border
            borderColor={composerFocused ? T.working : T.border}
            paddingLeft={1}
            paddingRight={1}
          >
            <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
              <text fg={composerFocused ? T.working : T.dim} wrapMode="none" height={1}>
                <b>
                  Reply → #{replyTargetChannel ?? activeThread?.root.channel ?? postTargetChannel}
                </b>
                {composerDisplay.paragraphCount > 1 ? (
                  <span fg={T.dim}> [{composerDisplay.paragraphCount} lines]</span>
                ) : composerDisplay.hiddenAbove > 0 ? (
                  <span fg={T.dim}> [↑{composerDisplay.hiddenAbove}]</span>
                ) : replyTargetTitle && threadWidth >= 70 ? (
                  <span fg={T.dim}> · {truncate(replyTargetTitle, Math.max(8, threadWidth - 54))}</span>
                ) : null}
              </text>
              <text fg={T.muted} wrapMode="none" height={1}>
                {composerFocused
                  ? threadWidth >= 66
                    ? "Enter send · ^E editor · Esc hotkeys"
                    : "Enter · ^E · Esc"
                  : threadWidth >= 60
                    ? "Hotkeys · r reply · p post"
                    : "Hotkeys · r · p"}
              </text>
            </box>
            {!composerFocused && !composerText ? (
              <text fg={T.muted} wrapMode="none" height={1}>
                ▸ Type a reply… (press r to focus)
              </text>
            ) : (
              composerDisplay.lines.map((line, idx) => (
                <text key={idx} fg={composerFocused ? T.ink : T.dim} wrapMode="none" height={1}>
                  <span fg={idx === 0 ? (composerFocused ? T.working : T.muted) : T.muted}>
                    {idx === 0 ? (composerDisplay.hiddenAbove > 0 ? "↑ " : "▸ ") : "  "}
                  </span>
                  {line}
                </text>
              ))
            )}
          </box>
        ) : showComposerBox && composerMode === "board-post" ? (
          <box
            flexDirection="column"
            backgroundColor={composerFocused ? T.elevated : T.pane}
            border
            borderColor={
              !composerFocused ? T.border : composerEditingChannel ? T.warn : T.working
            }
            paddingLeft={1}
            paddingRight={1}
          >
            <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
              <text
                fg={!composerFocused ? T.dim : composerEditingChannel ? T.warn : T.working}
                wrapMode="none"
                height={1}
              >
                <b>
                  {composerEditingChannel
                    ? `Channel → #${tailSlice(postTargetChannel, Math.max(12, threadWidth - 28))}_`
                    : `Post → #${truncate(postTargetChannel, Math.max(14, threadWidth - 26))}`}
                </b>
                {!composerEditingChannel && composerDisplay.paragraphCount > 1 ? (
                  <span fg={T.dim}> [{composerDisplay.paragraphCount} lines]</span>
                ) : !composerEditingChannel && composerDisplay.hiddenAbove > 0 ? (
                  <span fg={T.dim}> [↑{composerDisplay.hiddenAbove}]</span>
                ) : null}
              </text>
              <text fg={T.muted} wrapMode="none" height={1}>
                {!composerFocused
                  ? threadWidth >= 60
                    ? "Hotkeys · p post · r reply"
                    : "Hotkeys · p · r"
                  : composerEditingChannel
                    ? threadWidth >= 56
                      ? "Enter/Tab done · Esc"
                      : "Enter · Esc"
                    : threadWidth >= 82
                      ? "Tab # · ^K custom # · ^E editor · Enter send · Esc hotkeys"
                      : threadWidth >= 60
                        ? "Tab # · ^K · ^E · Enter · Esc"
                        : "Tab # · ^K · ^E"}
              </text>
            </box>
            {composerEditingChannel ? (
              <text fg={T.dim} wrapMode="none" height={1}>
                <span fg={T.muted}>▸ </span>
                {truncate(
                  composerText.replace(/\s+/g, " ") || "(type channel name above, then press Enter)",
                  composerTextWidth,
                )}
              </text>
            ) : !composerFocused && !composerText ? (
              <text fg={T.muted} wrapMode="none" height={1}>
                ▸ Start a new conversation… (press p to focus)
              </text>
            ) : (
              composerDisplay.lines.map((line, idx) => (
                <text key={idx} fg={composerFocused ? T.ink : T.dim} wrapMode="none" height={1}>
                  <span fg={idx === 0 ? (composerFocused ? T.working : T.muted) : T.muted}>
                    {idx === 0 ? (composerDisplay.hiddenAbove > 0 ? "↑ " : "▸ ") : "  "}
                  </span>
                  {line}
                </text>
              ))
            )}
          </box>
        ) : null}
      </box>
    </box>
  );
}
