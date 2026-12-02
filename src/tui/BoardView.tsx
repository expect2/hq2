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
import { brailleSpinner, buildTrailPulseBarSpans } from "./animations.js";
import { ComposerTextarea, SingleLineInput } from "./TextInputBox.js";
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
  maxFeedLines: number;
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
  threadDrawerOpen = false,
): BoardLayoutMetrics {
  const bodyRows = Math.max(8, rows - headerRows - 1);
  const inputReserve = hasActiveInputBar ? 5 + Math.max(0, extraInputRows) : 1;

  if (threadDrawerOpen) {
    // Slack Thread Drawer open: auto-collapse Channels sidebar into 2 clean wide panes (Feed | Thread)
    const messagesWidth = Math.max(28, Math.floor(columns * 0.44));
    const threadWidth = Math.max(30, columns - messagesWidth - 2);
    const maxFeedLines = Math.max(4, bodyRows - 4);
    const maxThreadLines = Math.max(4, bodyRows - 4 - inputReserve);
    return {
      channelsWidth: 0,
      messagesWidth,
      threadWidth,
      maxFeedLines,
      maxThreadLines,
    };
  }

  // Default 2-pane Slack Channel View: Channels sidebar | Wide Channel Feed + bottom Message composer
  const channelsWidth = Math.max(22, Math.min(26, Math.floor(columns * 0.22)));
  const messagesWidth = Math.max(30, columns - channelsWidth - 2);
  const maxFeedLines = Math.max(4, bodyRows - 4 - inputReserve);
  const maxThreadLines = Math.max(4, bodyRows - 4 - inputReserve);
  return {
    channelsWidth,
    messagesWidth,
    threadWidth: 0,
    maxFeedLines,
    maxThreadLines,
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
  columns: number;
  rows: number;
  headerRows?: number;
}

interface SlackFeedBlock {
  thread: BoardThreadSummary;
  actualIdx: number;
  height: number;
  bodyLines: string[];
  hasMoreBody: boolean;
  labelTags: string;
}

function buildSlackFeedBlocks(
  threads: BoardThreadSummary[],
  feedInnerWidth: number,
  maxBodyLinesPerPost: number,
): SlackFeedBlock[] {
  const safeW = Math.max(16, feedInnerWidth - 2);
  return threads.map((th, actualIdx) => {
    const rawText = th.title?.trim() || th.preview?.trim() || "(empty message)";
    const wrapped = wrapTextLines(rawText, safeW);
    const hasMoreBody = wrapped.length > maxBodyLinesPerPost;
    const bodyLines = wrapped.slice(0, maxBodyLinesPerPost);
    if (hasMoreBody && bodyLines.length > 0) {
      const last = bodyLines[bodyLines.length - 1]!;
      bodyLines[bodyLines.length - 1] = truncate(`${last}…`, safeW);
    }
    const labelTags = Object.entries(th.labels)
      .slice(0, 3)
      .map(([k, v]) => `[${k}:${v}]`)
      .join(" ");
    // 1 header + bodyLines + (1 thread pill / subtle reply hint) + 1 bottom spacing row
    const hasFooterRow = th.replyCount > 0 || true;
    const height = 1 + bodyLines.length + (hasFooterRow ? 1 : 0) + 1;
    return {
      thread: th,
      actualIdx,
      height,
      bodyLines,
      hasMoreBody,
      labelTags,
    };
  });
}

function sliceSlackFeedWindow(
  blocks: SlackFeedBlock[],
  selectedIdx: number,
  maxLines: number,
): { visible: SlackFeedBlock[]; hiddenAbove: number; hiddenBelow: number } {
  if (blocks.length === 0) return { visible: [], hiddenAbove: 0, hiddenBelow: 0 };
  const clampedSel = Math.max(0, Math.min(blocks.length - 1, selectedIdx));
  // Reserve up to 2 lines for potential scroll indicators ("↑ N older" / "↓ N newer")
  const budget = Math.max(4, maxLines - 2);

  // Start with the selected block and expand upward first (Slack newest-at-bottom feel), then downward
  let start = clampedSel;
  let end = clampedSel;
  let used = blocks[clampedSel]!.height;

  // Prefer filling upward (older context above the selected message)
  while (start > 0 && used + blocks[start - 1]!.height <= budget) {
    start -= 1;
    used += blocks[start]!.height;
  }
  // Then fill downward (newer messages below if user scrolled up)
  while (end + 1 < blocks.length && used + blocks[end + 1]!.height <= budget) {
    end += 1;
    used += blocks[end]!.height;
  }
  // Second upward pass if space remains
  while (start > 0 && used + blocks[start - 1]!.height <= budget) {
    start -= 1;
    used += blocks[start]!.height;
  }

  return {
    visible: blocks.slice(start, end + 1),
    hiddenAbove: start,
    hiddenBelow: blocks.length - 1 - end,
  };
}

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
  const baseLayout = computeBoardLayout(
    columns,
    rows,
    hasActiveInputBar,
    headerRows,
    0,
    threadDrawerOpen,
  );
  const activeComposerPaneWidth = threadDrawerOpen
    ? baseLayout.threadWidth
    : baseLayout.messagesWidth;
  const composerTextWidth = Math.max(12, activeComposerPaneWidth - 6);
  const composerDisplay =
    showComposerBox && !composerEditingChannel
      ? buildComposerDisplayLines(composerText, composerTextWidth, 4, composerFocused)
      : { lines: [""], hiddenAbove: 0, totalLines: 1, paragraphCount: 1 };
  const mentionRows =
    showComposerBox &&
    composerFocused &&
    !composerEditingChannel &&
    mentionSuggestions &&
    mentionSuggestions.length > 0
      ? mentionSuggestions.length + 3
      : 0;
  const extraInputRows =
    showComposerBox && !composerEditingChannel
      ? Math.max(0, composerDisplay.lines.length - 1) + mentionRows
      : 0;
  const { channelsWidth, messagesWidth, threadWidth, maxFeedLines, maxThreadLines } =
    computeBoardLayout(
      columns,
      rows,
      hasActiveInputBar,
      headerRows,
      extraInputRows,
      threadDrawerOpen,
    );

  const selectedChannel = channelItems[selectedChannelIdx] ?? channelItems[0];
  const isAllOrDecisions =
    selectedChannel?.kind === "all" || selectedChannel?.kind === "decisions";

  // Channel list scroll window (leave room for header + divider)
  const maxChannelRows = Math.max(4, bodyRows - 4);
  const channelOffset = computeWindow(channelItems.length, selectedChannelIdx, maxChannelRows);
  const shownChannels = channelItems.slice(channelOffset, channelOffset + maxChannelRows);

  // Slack chronological message blocks for the Channel Feed
  const feedInnerWidth = Math.max(20, messagesWidth - 4);
  const feedBlocks = buildSlackFeedBlocks(
    visibleThreads,
    feedInnerWidth,
    threadDrawerOpen ? 2 : 4,
  );
  const {
    visible: shownFeedBlocks,
    hiddenAbove: hiddenOlderAbove,
    hiddenBelow: hiddenNewerBelow,
  } = sliceSlackFeedWindow(feedBlocks, selectedThreadIdx, maxFeedLines);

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
    focusedPane === pane ? T.cobalt : T.border;

  const channelHeaderLabel =
    selectedChannel?.kind === "channel"
      ? `#${selectedChannel.label}`
      : selectedChannel?.label ?? "All activity";

  const showNotReadyState =
    props.boardAuth &&
    props.boardAuth.state !== "ready" &&
    !activeThread &&
    visibleThreads.length === 0;

  const renderChannelComposer = () => {
    if (!showComposerBox || composerMode !== "board-post") return null;
    const w = activeComposerPaneWidth;
    const isAllMode = isAllOrDecisions;
    return (
      <box flexDirection="column">
        {composerFocused &&
        !composerEditingChannel &&
        mentionSuggestions &&
        mentionSuggestions.length > 0 ? (
          <MentionAutocompletePopup
            candidates={mentionSuggestions}
            selectedIdx={mentionSelectedIdx ?? 0}
            maxWidth={w}
          />
        ) : null}
        <box
          flexDirection="column"
          backgroundColor={composerFocused ? T.elevated : T.pane}
          border
          borderColor={
            !composerFocused ? T.border : composerEditingChannel ? T.warn : T.cobalt
          }
          paddingLeft={1}
          paddingRight={1}
        >
          <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
            {composerEditingChannel ? (
              <box flexDirection="row" flexGrow={1} height={1}>
                <text fg={T.warn} wrapMode="none" height={1}>
                  <b>Channel → #</b>
                </text>
                <SingleLineInput
                  value={postTargetChannel}
                  onChange={(next) => props.onComposerChannelChange?.(next)}
                  focused={props.composerChannelFocused ?? (composerFocused && Boolean(composerEditingChannel))}
                  accentColor={T.warn}
                  backgroundColor={T.elevated}
                  focusedBackgroundColor={T.elevated}
                  textColor={T.warn}
                  focusedTextColor={T.warn}
                  placeholder="general"
                  sanitize={(raw) => raw.replace(/[\s#]+/g, "")}
                  inputRef={props.composerChannelInputRef}
                />
              </box>
            ) : (
              <text
                fg={!composerFocused ? T.dim : T.accent}
                wrapMode="none"
                height={1}
              >
                <b>{`Message #${truncate(postTargetChannel, Math.max(14, w - 34))}`}</b>
                {composerDisplay.paragraphCount > 1 ? (
                  <span fg={T.dim}> [{composerDisplay.paragraphCount} lines]</span>
                ) : composerDisplay.hiddenAbove > 0 ? (
                  <span fg={T.dim}> [↑{composerDisplay.hiddenAbove}]</span>
                ) : null}
              </text>
            )}
            <text fg={T.muted} wrapMode="none" height={1}>
              {!composerFocused
                ? "Hotkeys · Space/p type · Enter thread"
                : composerEditingChannel
                  ? "Enter/Tab done · Esc"
                  : isAllMode
                    ? w >= 78
                      ? "Tab # · ^K custom # · @ tag · Enter send · Esc"
                      : "Tab # · ^K · Enter · Esc"
                    : w >= 78
                      ? "@ tag · Enter send (empty → thread) · ^K # · Esc"
                      : "@ tag · Enter · ^K # · Esc"}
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
          ) : (
            <box flexDirection="row" height={Math.min(4, Math.max(1, composerDisplay.lines.length))}>
              <text
                fg={composerFocused ? T.accent : T.muted}
                wrapMode="none"
                width={2}
                height={1}
              >
                {composerDisplay.hiddenAbove > 0 ? "↑ " : "▸ "}
              </text>
              <ComposerTextarea
                value={composerText}
                onChange={(next) => props.onComposerChange?.(next)}
                focused={props.composerInputFocused ?? composerFocused}
                height={Math.min(4, Math.max(1, composerDisplay.lines.length))}
                accentColor={T.accent}
                placeholder={
                  composerFocused
                    ? `Message #${postTargetChannel}…`
                    : `Message #${postTargetChannel}… (press Space to focus)`
                }
                textareaRef={props.composerTextareaRef}
              />
            </box>
          )}
        </box>
      </box>
    );
  };

  return (
    <box flexDirection="row" flexGrow={1} backgroundColor={T.paper}>
      {/* Pane 1 (Default 2-pane mode): Channels Sidebar — auto-collapses when Thread Drawer opens */}
      {!threadDrawerOpen ? (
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
      ) : null}

      {/* Pane 2: Slack-style Channel Feed (wide in default view, left 44% when Thread Drawer is open) */}
      <box
        flexDirection="column"
        width={threadDrawerOpen ? messagesWidth : undefined}
        flexGrow={threadDrawerOpen ? 0 : 1}
        backgroundColor={T.paper}
        border
        borderColor={paneBorder("messages")}
        paddingLeft={1}
        paddingRight={1}
      >
        <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
          <text fg={focusedPane === "messages" ? T.ink : T.dim} wrapMode="none" height={1}>
            <b>{truncate(channelHeaderLabel, Math.max(12, messagesWidth - 28))}</b>{" "}
            <span fg={T.muted}>
              ({visibleThreads.length} {visibleThreads.length === 1 ? "message" : "messages"})
            </span>
          </text>
          <text fg={T.muted} wrapMode="none" height={1}>
            {threadDrawerOpen
              ? "← close thread"
              : "↑/↓ select · Enter thread · ← channels · [R] refresh"}
          </text>
        </box>

        {showNotReadyState ? (
          <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1} gap={1}>
            <text fg={T.warn}>
              <b>
                {props.boardAuth!.state === "missing_cli"
                  ? "Vercel CLI not installed"
                  : props.boardAuth!.state === "unauthenticated"
                    ? "Vercel login required for Vercel Board"
                    : "Vercel Board not configured"}
              </b>
            </text>
            {props.boardAuth!.error ? <text fg={T.dim}>{props.boardAuth!.error}</text> : null}
            <text fg={T.ink}>
              {props.boardAuth!.state === "unauthenticated"
                ? "Press [L] to run `vercel login`, or [B] to open Board setup."
                : "Press [B] to connect or create a Vercel Board (or run `hq2 board setup`)."}
            </text>
          </box>
        ) : props.loadingBoard && visibleThreads.length === 0 ? (
          <box flexGrow={1} justifyContent="center" alignItems="center">
            <text fg={T.dim} wrapMode="none" height={1}>
              <span fg={T.accent}>{brailleSpinner(props.spinnerFrame ?? 0)} </span>
              Loading {channelHeaderLabel}…{" "}
              {buildTrailPulseBarSpans(props.spinnerFrame ?? 0, 8).map((sp, i) => (
                <span key={i} fg={sp.fg}>
                  {sp.bold ? <b>{sp.text}</b> : sp.text}
                </span>
              ))}
            </text>
          </box>
        ) : visibleThreads.length === 0 ? (
          <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1} gap={1}>
            <text fg={T.dim}>No messages in {channelHeaderLabel} yet.</text>
            <text fg={T.muted}>Type below and press Enter to post, or press [R] to refresh.</text>
          </box>
        ) : (
          <box flexDirection="column" flexGrow={1} justifyContent="flex-end">
            {hiddenOlderAbove > 0 ? (
              <text fg={T.muted} wrapMode="none" height={1}>
                ↑ {hiddenOlderAbove} older {hiddenOlderAbove === 1 ? "message" : "messages"} above
              </text>
            ) : null}
            {shownFeedBlocks.map((blk) => {
              const th = blk.thread;
              const isSel = blk.actualIdx === selectedThreadIdx;
              const isPendingThread = th.id.startsWith(OPTIMISTIC_ID_PREFIX);
              const tsLabel = isPendingThread
                ? `${brailleSpinner(props.spinnerFrame ?? 0)} sending…`
                : formatTimestamp(th.createdAt) || formatRelativeAge(th.updatedAt);
              const lastReplyAge = th.replyCount > 0 ? formatRelativeAge(th.updatedAt) : "";
              const hasOpenDecision =
                th.labels.status === "open" || th.labels.blocks === "merge";
              const chPart = isAllOrDecisions ? ` in #${th.channel}` : "";
              const cardBg = isSel ? T.selection : T.paper;

              return (
                <box
                  key={th.id}
                  flexDirection="column"
                  backgroundColor={cardBg}
                  marginBottom={1}
                >
                  {/* Line 1: Author · timestamp · #channel (when All/Decisions) · labels */}
                  <box flexDirection="row" justifyContent="space-between" height={1}>
                    <text fg={isSel ? T.ink : T.dim} wrapMode="none" height={1}>
                      {isSel ? "▸ " : "  "}
                      <span fg={th.isHuman ? T.warn : T.working}>
                        <b>{th.authorLabel}</b>
                      </span>
                      {chPart ? (
                        <span fg={hasOpenDecision ? T.warn : T.accent}>{chPart}</span>
                      ) : null}
                      {tsLabel ? (
                        <span fg={isPendingThread ? T.working : T.muted}>  {tsLabel}</span>
                      ) : null}
                      {blk.labelTags ? (
                        <span fg={hasOpenDecision ? T.warn : T.dim}>  {blk.labelTags}</span>
                      ) : null}
                    </text>
                  </box>
                  {/* Wrapped Message Body (up to 4 lines in wide mode, 2 when thread drawer is open) */}
                  {blk.bodyLines.map((lineText, idx) => (
                    <text
                      key={`${th.id}:b:${idx}`}
                      fg={isSel ? T.ink : T.dim}
                      wrapMode="none"
                      height={1}
                    >
                      {"  "}
                      {lineText || " "}
                    </text>
                  ))}
                  {/* Slack Thread Pill */}
                  {th.replyCount > 0 ? (
                    <text fg={isSel ? T.accent : T.dim} wrapMode="none" height={1}>
                      {"  "}
                      <b>
                        ↳ {th.replyCount} {th.replyCount === 1 ? "reply" : "replies"}
                      </b>
                      {lastReplyAge ? <span fg={T.muted}> · last {lastReplyAge} ago</span> : null}
                      {!threadDrawerOpen && th.preview && th.preview !== th.title && feedInnerWidth >= 56 ? (
                        <span fg={T.muted}>
                          {" "}
                          · {truncate(th.preview, Math.max(10, feedInnerWidth - 46))}
                        </span>
                      ) : null}
                      {isSel && !threadDrawerOpen ? (
                        <span fg={T.muted}>  [Enter → thread]</span>
                      ) : null}
                    </text>
                  ) : isSel && !threadDrawerOpen ? (
                    <text fg={T.muted} wrapMode="none" height={1}>
                      {"  "}↳ Start thread [Enter]
                    </text>
                  ) : (
                    <text fg={cardBg} height={1}>
                      {" "}
                    </text>
                  )}
                </box>
              );
            })}
            {hiddenNewerBelow > 0 ? (
              <text fg={T.muted} wrapMode="none" height={1}>
                ↓ {hiddenNewerBelow} newer {hiddenNewerBelow === 1 ? "message" : "messages"} below
              </text>
            ) : null}
          </box>
        )}

        {/* Default 2-pane Channel Composer (`Message #channel`) anchored right under the feed! */}
        {!threadDrawerOpen ? renderChannelComposer() : null}
      </box>

      {/* Pane 3 (On-Demand): Slack Thread Drawer + Reply Composer */}
      {threadDrawerOpen ? (
        <box
          flexDirection="column"
          flexGrow={1}
          backgroundColor={T.paper}
          border
          borderColor={paneBorder("thread")}
          paddingLeft={1}
          paddingRight={1}
        >
          {activeThread ? (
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
                    ? `${clampedThreadScroll + 1}-${Math.min(threadLines.length, clampedThreadScroll + maxThreadLines)}/${threadLines.length}${threadFilterPattern ? `/${totalUnfilteredThreadLines}` : ""} (${pct}%) · [Esc] close`
                    : "[Esc] close"}
                </text>
              </box>

              {/* Scrollable Thread Messages */}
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
                              const warn =
                                (k === "status" && v === "open") ||
                                (k === "blocks" && v === "merge");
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
                  flexDirection="row"
                  justifyContent="space-between"
                  gap={1}
                  backgroundColor={T.elevated}
                  border
                  borderColor={T.warn}
                  paddingLeft={1}
                  paddingRight={1}
                >
                  <box flexDirection="row" flexGrow={1} height={1}>
                    <text fg={T.warn} wrapMode="none" height={1} width={1}>
                      <b>
                        {threadPromptMode === "search-fwd"
                          ? "/"
                          : threadPromptMode === "search-bwd"
                            ? "?"
                            : "&"}
                      </b>
                    </text>
                    <SingleLineInput
                      value={threadPromptText}
                      onChange={(next) => props.onThreadPromptChange?.(next)}
                      focused={props.threadPromptFocused ?? true}
                      accentColor={T.warn}
                      backgroundColor={T.elevated}
                      focusedBackgroundColor={T.elevated}
                      textColor={T.ink}
                      focusedTextColor={T.ink}
                      placeholder=""
                      inputRef={props.threadPromptInputRef}
                    />
                  </box>
                  <text fg={T.muted} wrapMode="none" height={1}>
                    {threadPromptMode === "filter"
                      ? "(Enter filter, empty clears · ! negates)"
                      : "(Enter search · ! negates · Esc cancel)"}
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
                          : `${threadFilterPattern ? `&${threadFilterPattern} · ` : ""}r reply · / search · & filter · F follow · c copy · Esc/q close`,
                    Math.max(12, threadWidth - 2),
                  )}
                </text>
              ) : null}
            </box>
          ) : props.loadingThread ? (
            <box flexGrow={1} justifyContent="center" alignItems="center">
              <text fg={T.dim} wrapMode="none" height={1}>
                <span fg={T.accent}>{brailleSpinner(props.spinnerFrame ?? 0)} </span>
                Loading thread…{" "}
                {buildTrailPulseBarSpans(props.spinnerFrame ?? 0, 10).map((sp, i) => (
                  <span key={i} fg={sp.fg}>
                    {sp.bold ? <b>{sp.text}</b> : sp.text}
                  </span>
                ))}
              </text>
            </box>
          ) : (
            <box flexGrow={1} justifyContent="center" alignItems="center">
              <text fg={T.dim}>Loading thread…</text>
            </box>
          )}

          {/* `@mention` Autocomplete Popup inside Thread Drawer */}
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

          {/* Thread Reply Composer (ALWAYS `Reply in thread` while Thread Drawer is open!) */}
          {showComposerBox && composerMode === "board-reply" ? (
            <box
              flexDirection="column"
              backgroundColor={composerFocused ? T.elevated : T.pane}
              border
              borderColor={composerFocused ? T.cobalt : T.border}
              paddingLeft={1}
              paddingRight={1}
            >
              <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
                <text fg={composerFocused ? T.accent : T.dim} wrapMode="none" height={1}>
                  <b>
                    Reply in thread · #{replyTargetChannel ?? activeThread?.root.channel ?? postTargetChannel}
                  </b>
                  {composerDisplay.paragraphCount > 1 ? (
                    <span fg={T.dim}> [{composerDisplay.paragraphCount} lines]</span>
                  ) : composerDisplay.hiddenAbove > 0 ? (
                    <span fg={T.dim}> [↑{composerDisplay.hiddenAbove}]</span>
                  ) : replyTargetTitle && threadWidth >= 74 ? (
                    <span fg={T.dim}> · {truncate(replyTargetTitle, Math.max(8, threadWidth - 58))}</span>
                  ) : null}
                </text>
                <text fg={T.muted} wrapMode="none" height={1}>
                  {composerFocused
                    ? threadWidth >= 60
                      ? "@ tag · Enter send · Esc reader"
                      : "Enter · Esc"
                    : "Reader · r reply · Esc/q close"}
                </text>
              </box>
              <box flexDirection="row" height={Math.min(4, Math.max(1, composerDisplay.lines.length))}>
                <text
                  fg={composerFocused ? T.accent : T.muted}
                  wrapMode="none"
                  width={2}
                  height={1}
                >
                  {composerDisplay.hiddenAbove > 0 ? "↑ " : "▸ "}
                </text>
                <ComposerTextarea
                  value={composerText}
                  onChange={(next) => props.onComposerChange?.(next)}
                  focused={props.composerInputFocused ?? composerFocused}
                  height={Math.min(4, Math.max(1, composerDisplay.lines.length))}
                  accentColor={T.accent}
                  placeholder={
                    composerFocused
                      ? "Reply in thread…"
                      : "Reply in thread… (press r to focus · Esc/q to close)"
                  }
                  textareaRef={props.composerTextareaRef}
                />
              </box>
            </box>
          ) : null}
        </box>
      ) : null}
    </box>
  );
}
