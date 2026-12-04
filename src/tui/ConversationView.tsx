import { TextAttributes, type InputRenderable } from "@opentui/core";
import { memo, type MutableRefObject } from "react";
import type {
  SessionTranscriptSnapshot,
} from "../shared/protocol.js";
import {
  blinkingCursor,
  brailleSpinner,
  buildShimmerSpans,
  buildTrailPulseBarSpans,
  sparkleSpinner,
} from "./animations.js";
import {
  parseInlineMarkdown,
  renderMarkdownLines,
  type ConversationRenderLine,
  type StyledSpan,
} from "./markdown.js";
import { displayWidth, padToWidth, truncateToWidth, wrapStyledSpans, wrapTextLines } from "./text-wrap.js";
import { SingleLineInput } from "./TextInputBox.js";
import { T, truncate } from "./tokens.js";
import { Scrollbar } from "./ui/index.js";

export type { ConversationRenderLine, StyledSpan } from "./markdown.js";

function formatCompactTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${String(rem).padStart(2, "0")}s`;
}

function appendAssistantMarkdown(
  lines: ConversationRenderLine[],
  itemId: string,
  text: string,
  width: number,
  streaming?: boolean,
  spinnerFrame = 0,
): void {
  const safeW = Math.max(16, width);
  lines.push(
    ...renderMarkdownLines(text, safeW, {
      keyPrefix: itemId,
      firstLinePrefix: { text: "● ", fg: T.ink, bold: true },
      continuationPrefix: { text: "  ", fg: T.ink },
      baseFg: T.ink,
      streamingCursor: streaming
        ? { text: blinkingCursor(spinnerFrame), fg: T.working, bold: true }
        : undefined,
    }),
  );
}

/** Dim two-tone `v expand` hint appended to collapsed rows (no brackets). */
function expandHintSpans(): StyledSpan[] {
  return [
    { text: " · ", fg: T.faint },
    { text: "v", fg: T.dim },
    { text: " expand", fg: T.muted },
  ];
}

/** Truncates a span list to `width` display columns (adds `…` on cut). */
function fitSpans(spans: readonly StyledSpan[], width: number): StyledSpan[] {
  const out: StyledSpan[] = [];
  let left = Math.max(0, Math.floor(width));
  for (const sp of spans) {
    if (left <= 0) break;
    const w = displayWidth(sp.text);
    if (w <= left) {
      out.push(sp);
      left -= w;
    } else {
      out.push({ ...sp, text: truncateToWidth(sp.text, left) });
      left = 0;
    }
  }
  return out;
}

export interface BuildConversationLinesOptions {
  verbose?: boolean;
  spinnerFrame?: number;
  nowMs?: number;
}

type TranscriptItem = SessionTranscriptSnapshot["items"][number];

function isAnimatedTranscriptItem(item: TranscriptItem): boolean {
  if (item.kind === "tool") return item.status === "running";
  if (item.kind === "assistant") return item.streaming === true;
  if (item.kind === "thinking") return item.active === true;
  return false;
}

/**
 * Returns true if any part of `transcript` depends on the live animation clock (`spinnerFrame`).
 * Allows views displaying idle sessions to skip rebuilding conversation lines on 110ms spinner ticks.
 */
export function hasAnimatedTranscriptContent(transcript: SessionTranscriptSnapshot): boolean {
  if (transcript.activeAction) return true;
  for (let i = transcript.items.length - 1; i >= 0; i--) {
    if (isAnimatedTranscriptItem(transcript.items[i]!)) return true;
  }
  return false;
}

interface StaticPrefixCacheEntry {
  width: number;
  verbose: boolean;
  startIdx: number;
  lines: ConversationRenderLine[];
}

// Per-snapshot cache of the static leading items (before the first streaming/running item).
// WeakMap automatically releases entries as soon as the transcript snapshot is replaced.
const staticPrefixCache = new WeakMap<SessionTranscriptSnapshot, StaticPrefixCacheEntry>();

/**
 * Converts a structured `SessionTranscriptSnapshot` into Claude-Code-style width-wrapped render lines.
 * Used identically in both the right-hand preview pane and the full-screen `SessionView`.
 */
export function buildConversationRenderLines(
  transcript: SessionTranscriptSnapshot,
  width: number,
  options?: BuildConversationLinesOptions,
): ConversationRenderLine[] {
  const safeW = Math.max(20, width);
  const verbose = options?.verbose === true;
  const frame = options?.spinnerFrame ?? 0;
  const spinner = brailleSpinner(frame);
  const sparkle = sparkleSpinner(frame);
  const nowMs = options?.nowMs ?? Date.now();

  const isCollapsibleExploreTool = (
    it: TranscriptItem,
  ): it is Extract<TranscriptItem, { kind: "tool" }> =>
    it.kind === "tool" &&
    it.status === "ok" &&
    !it.diff &&
    !it.subagent &&
    (it.category === "read" || it.category === "search" || it.category === "web");

  const items = transcript.items;

  // Find the first item whose output depends on `spinnerFrame`. Everything before it is static
  // for this `(transcript, safeW, verbose)` tuple and can be reused across 110ms spinner frames.
  let firstAnimatedIdx = items.length;
  for (let i = 0; i < items.length; i++) {
    if (isAnimatedTranscriptItem(items[i]!)) {
      firstAnimatedIdx = i;
      break;
    }
  }

  let cached = staticPrefixCache.get(transcript);
  if (!cached || cached.width !== safeW || cached.verbose !== verbose || cached.startIdx !== firstAnimatedIdx) {
    cached = undefined;
  }

  const lines: ConversationRenderLine[] = cached ? cached.lines.slice() : [];
  const startItemIdx = cached ? cached.startIdx : 0;

  const pushSpacer = (key: string) => {
    if (lines.length === 0) return;
    const prev = lines[lines.length - 1];
    if (prev && prev.spans.length === 1 && prev.spans[0]?.text === " " && !prev.bg) return;
    lines.push({ key, spans: [{ text: " " }] });
  };

  for (let itemIdx = startItemIdx; itemIdx < items.length; itemIdx++) {
    if (!cached && itemIdx === firstAnimatedIdx) {
      staticPrefixCache.set(transcript, {
        width: safeW,
        verbose,
        startIdx: firstAnimatedIdx,
        lines: lines.slice(),
      });
      cached = staticPrefixCache.get(transcript);
    }
    const item = items[itemIdx]!;

    // Collapse bursts of 2+ consecutive completed read/search/web exploration tools in compact mode
    if (!verbose && isCollapsibleExploreTool(item)) {
      let endIdx = itemIdx;
      while (endIdx + 1 < items.length && isCollapsibleExploreTool(items[endIdx + 1]!)) {
        endIdx += 1;
      }
      const burstCount = endIdx - itemIdx + 1;
      if (burstCount >= 2) {
        const counts = new Map<string, number>();
        for (let k = itemIdx; k <= endIdx; k++) {
          const tool = items[k] as Extract<SessionTranscriptSnapshot["items"][number], { kind: "tool" }>;
          counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
        }
        const breakdown = [...counts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([name, n]) => `${n} ${name}`)
          .join(" · ");
        const summaryText = `Explored ${burstCount} steps (${breakdown})`;
        lines.push({
          key: `burst:${item.id}:${burstCount}`,
          spans: [
            { text: "● ", fg: T.working, bold: true },
            { text: truncate(summaryText, Math.max(16, safeW - 12)), fg: T.dim },
            { text: "  v", fg: T.dim },
            { text: " expand", fg: T.muted },
          ],
        });
        itemIdx = endIdx;
        continue;
      }
    }

    switch (item.kind) {
      case "user": {
        pushSpacer(`sp:u:${item.id}`);
        const isHuman = !item.source || item.source.kind === "human";
        const railColor = isHuman ? T.focus : T.muted;
        const rail: StyledSpan = { text: "┃ ", fg: railColor };
        if (item.source && item.source.kind !== "human") {
          const src = item.source;
          const provSpans: StyledSpan[] =
            src.kind === "peer"
              ? [
                  { text: "⇄ From ", fg: T.muted },
                  { text: `@${src.label ?? "peer"}`, fg: T.focus },
                  ...(src.channel
                    ? [
                        { text: " via ", fg: T.muted },
                        { text: `#${src.channel}`, fg: T.focus },
                      ]
                    : [{ text: " (hq2 send)", fg: T.muted }]),
                ]
              : src.kind === "board"
                ? [
                    { text: "◆ ", fg: T.muted },
                    { text: `#${src.channel ?? "board"}`, fg: T.focus },
                    { text: ` ${src.label ?? "wakeup"}`, fg: T.muted },
                  ]
                : [{ text: `⚙ System${src.label ? ` · ${src.label}` : ""}`, fg: T.muted }];
          lines.push({
            key: `${item.id}:src`,
            bg: T.userBg,
            spans: [rail, ...fitSpans(provSpans, Math.max(12, safeW - 2))],
          });
        }
        // Inline Markdown only (code, bold, italic, links, strike, @mentions, #channels) — no
        // block rendering: every source line stays one paragraph under the rail.
        const userW = Math.max(12, safeW - 3);
        const userFg = item.queued ? T.dim : T.ink;
        let userRow = 0;
        for (const raw of item.text.replace(/\r\n?/g, "\n").split("\n")) {
          const wrapped = raw.trim()
            ? wrapStyledSpans(parseInlineMarkdown(raw.replace(/\s+$/, ""), { fg: userFg }, true), userW)
            : [[{ text: "", fg: userFg }]];
          for (const wl of wrapped) {
            lines.push({ key: `${item.id}:u:${userRow++}`, bg: T.userBg, spans: [rail, ...wl] });
          }
        }
        pushSpacer(`sp:ua:${item.id}`);
        break;
      }

      case "thinking": {
        const dur = formatDuration(item.durationMs);
        const durPart = dur ? ` (${dur})` : "";
        if (!verbose) {
          const singleLine = item.text.replace(/\s+/g, " ").trim();
          const label = item.active ? `${sparkle} Thinking…` : `∴ Thought${durPart}`;
          const budget = Math.max(0, safeW - label.length - 5);
          const snippet =
            singleLine && budget >= 12 ? ` · ${truncate(singleLine, budget)}` : "";
          lines.push({
            key: `${item.id}:th:0`,
            spans: item.active
              ? [
                  { text: `  ${sparkle} `, fg: T.think, bold: true },
                  ...buildShimmerSpans("Thinking…", frame, T.think, T.ink),
                  ...(snippet ? [{ text: snippet, fg: T.muted }] : []),
                ]
              : [
                  { text: `  ${label}`, fg: T.think },
                  ...(snippet ? [{ text: snippet, fg: T.think }] : []),
                ],
          });
        } else {
          lines.push({
            key: `${item.id}:th:h`,
            spans: [
              {
                text: `  ${item.active ? `${sparkle} Thinking…` : `∴ Thought${durPart}`}`,
                fg: T.think,
                bold: true,
              },
            ],
          });
          const wrapped = wrapTextLines(item.text, Math.max(12, safeW - 4));
          wrapped.slice(0, 40).forEach((wLine, idx) => {
            lines.push({
              key: `${item.id}:th:${idx}`,
              spans: [{ text: `    ${wLine}`, fg: T.think }],
            });
          });
        }
        break;
      }

      case "tool": {
        const glyph =
          item.status === "running"
            ? spinner
            : item.status === "error"
              ? "✗"
              : item.status === "waiting_permission"
                ? "⚠"
                : "●";
        const glyphColor =
          item.status === "running"
            ? T.working
            : item.status === "error"
              ? T.danger
              : item.status === "waiting_permission"
                ? T.warn
                : T.working;

        const exitTag =
          item.exitCode !== undefined && item.exitCode !== 0 ? ` exit ${item.exitCode}` : "";
        const targetBudget = Math.max(8, safeW - item.name.length - exitTag.length - 6);
        const targetText = item.target ? `(${truncate(item.target, targetBudget)})` : "";

        if (item.subagent) {
          const role = item.subagent.role || item.name;
          const desc = item.subagent.description || item.target || "";
          const countTag =
            item.subagent.toolCount && item.subagent.toolCount > 0
              ? ` · ${item.subagent.toolCount} tools`
              : "";
          const statusTag = item.status === "running" ? " · running…" : "";
          lines.push({
            key: `${item.id}:tl:sub`,
            spans: [
              { text: `↳ ${glyph} `, fg: glyphColor, bold: true },
              { text: `Subagent (${role})`, fg: T.ink, bold: true },
              ...(desc
                ? [
                    {
                      text: ` · ${truncate(desc, Math.max(10, safeW - role.length - countTag.length - statusTag.length - 18))}`,
                      fg: T.dim,
                    },
                  ]
                : []),
              ...(countTag ? [{ text: countTag, fg: T.muted }] : []),
              ...(statusTag ? [{ text: statusTag, fg: T.working }] : []),
            ],
          });
        } else {
          const singleLineName = truncate(
            item.name.replace(/\s+/g, " ").trim(),
            Math.max(12, safeW - (targetText ? targetText.length : 0) - (exitTag ? exitTag.length : 0) - 4),
          );
          lines.push({
            key: `${item.id}:tl:h`,
            spans: [
              { text: `${glyph} `, fg: glyphColor, bold: true },
              { text: singleLineName, fg: T.ink, bold: true },
              ...(targetText ? [{ text: targetText, fg: T.dim }] : []),
              ...(exitTag ? [{ text: exitTag, fg: T.danger, bold: true }] : []),
            ],
          });
        }

        // Diff preview for Edit / Write
        if (item.diff) {
          lines.push({
            key: `${item.id}:tl:dfh`,
            spans: [
              { text: "  ⎿  ", fg: T.faint },
              { text: `+${item.diff.added}`, fg: T.working, bold: true },
              { text: " ", fg: T.muted },
              { text: `-${item.diff.removed}`, fg: T.danger, bold: true },
              { text: " lines", fg: T.dim },
            ],
          });
          const maxDiffLines = verbose ? 20 : 4;
          const shownDiff = item.diff.lines.slice(0, maxDiffLines);
          const diffTextW = Math.max(12, safeW - 7);
          shownDiff.forEach((dl, idx) => {
            const isAdd = dl.kind === "add";
            const isDel = dl.kind === "del";
            const rowBg = isAdd ? T.diffAddBg : isDel ? T.diffDelBg : undefined;
            lines.push({
              key: `${item.id}:tl:df:${idx}`,
              spans: [
                { text: "     ", fg: T.faint },
                {
                  text: isAdd ? "+ " : isDel ? "− " : "  ",
                  fg: isAdd ? T.working : isDel ? T.danger : T.faint,
                  bg: rowBg,
                  bold: isAdd || isDel,
                },
                {
                  text: rowBg ? padToWidth(truncate(dl.text, diffTextW), diffTextW) : truncate(dl.text, diffTextW),
                  fg: isAdd || isDel ? T.ink : T.output,
                  bg: rowBg,
                },
              ],
            });
          });
          const hiddenDiff = item.diff.lines.length - shownDiff.length;
          if (hiddenDiff > 0) {
            lines.push({
              key: `${item.id}:tl:dfmore`,
              spans: [
                { text: `     … +${hiddenDiff} diff lines`, fg: T.muted },
                ...(verbose ? [] : expandHintSpans()),
              ],
            });
          }
        } else if (item.outputLines.length > 0) {
          const maxOutLines = verbose ? 20 : 3;
          const shown = item.outputLines.slice(0, maxOutLines);
          const outFg = item.status === "error" ? T.danger : T.output;
          shown.forEach((ol, idx) => {
            lines.push({
              key: `${item.id}:tl:out:${idx}`,
              spans: [
                { text: idx === 0 ? "  ⎿  " : "     ", fg: T.faint },
                { text: truncate(ol, Math.max(12, safeW - 6)), fg: outFg },
              ],
            });
          });
          const hiddenOut = Math.max(0, item.totalOutputLines - shown.length);
          if (hiddenOut > 0) {
            lines.push({
              key: `${item.id}:tl:outmore`,
              spans: [
                { text: `     … +${hiddenOut} lines`, fg: T.muted },
                ...(verbose ? [] : expandHintSpans()),
              ],
            });
          }
        } else if (item.status === "running") {
          lines.push({
            key: `${item.id}:tl:run`,
            spans: [
              { text: "  ⎿  ", fg: T.faint },
              ...buildShimmerSpans("Running…", frame, T.dim, T.ink),
              { text: " ", fg: T.muted },
              ...buildTrailPulseBarSpans(frame, 10),
            ],
          });
        }
        break;
      }

      case "assistant": {
        pushSpacer(`sp:a:${item.id}`);
        appendAssistantMarkdown(lines, item.id, item.text, safeW, item.streaming, frame);
        break;
      }

      case "permission": {
        const badge =
          item.status === "approved"
            ? "approved"
            : item.status === "denied"
              ? "denied"
              : "waiting";
        const color =
          item.status === "approved"
            ? T.working
            : item.status === "denied"
              ? T.danger
              : T.warn;
        const glyph =
          item.status === "approved" ? "✓" : item.status === "denied" ? "✗" : "⚠";
        const detail = item.summary
          ? ` · ${truncate(item.summary, Math.max(10, safeW - item.toolName.length - 24))}`
          : "";
        lines.push({
          key: `${item.id}:perm`,
          spans: [
            { text: `${glyph} `, fg: color, bold: true },
            { text: `Permission (${badge}): `, fg: color },
            { text: item.toolName, fg: T.ink, bold: true },
            ...(detail ? [{ text: detail, fg: T.dim }] : []),
          ],
        });
        if (item.comment) {
          lines.push({
            key: `${item.id}:perm:note`,
            spans: [
              { text: "  ⎿  note: ", fg: T.muted },
              { text: truncate(item.comment, Math.max(12, safeW - 12)), fg: T.dim },
            ],
          });
        }
        break;
      }

      case "compaction": {
        pushSpacer(`sp:cmp:${item.id}`);
        const tokenPart =
          item.preTokens !== undefined && item.postTokens !== undefined
            ? ` · ${formatCompactTokens(item.preTokens)} → ${formatCompactTokens(item.postTokens)} tokens`
            : item.preTokens !== undefined
              ? ` · from ${formatCompactTokens(item.preTokens)} tokens`
              : item.trigger
                ? ` (${item.trigger})`
                : "";
        lines.push({
          key: `${item.id}:cmp`,
          spans: [
            {
              text: `── Context compacted${tokenPart} ──`,
              fg: T.dim,
            },
          ],
        });
        pushSpacer(`sp:cmpa:${item.id}`);
        break;
      }

      case "turn_meta": {
        const parts: string[] = [];
        const dur = formatDuration(item.durationMs);
        if (dur) parts.push(dur);
        if (item.inputTokens !== undefined || item.outputTokens !== undefined) {
          const tokIn = item.inputTokens !== undefined ? `${formatCompactTokens(item.inputTokens)} in` : "";
          const tokOut = item.outputTokens !== undefined ? `${formatCompactTokens(item.outputTokens)} out` : "";
          const joined = [tokIn, tokOut].filter(Boolean).join(" / ");
          if (joined) parts.push(joined);
        }
        if (parts.length > 0) {
          lines.push({
            key: `${item.id}:meta`,
            spans: [{ text: `  ✓ ${parts.join(" · ")}`, fg: T.muted }],
          });
        }
        break;
      }

      case "error": {
        pushSpacer(`sp:e:${item.id}`);
        const wrapped = wrapTextLines(item.text, Math.max(12, safeW - 2));
        wrapped.forEach((wLine, idx) => {
          lines.push({
            key: `${item.id}:err:${idx}`,
            spans: [
              { text: idx === 0 ? "✗ " : "  ", fg: T.danger, bold: idx === 0 },
              { text: wLine, fg: T.danger },
            ],
          });
        });
        break;
      }

      case "notice": {
        const wrapped = wrapTextLines(item.text, Math.max(12, safeW - 2));
        wrapped.forEach((wLine, idx) => {
          lines.push({
            key: `${item.id}:nt:${idx}`,
            spans: [
              { text: idx === 0 ? "· " : "  ", fg: T.muted },
              { text: wLine, fg: T.muted },
            ],
          });
        });
        break;
      }
    }
  }

  // Cache static prefix when all items are non-animated (e.g. only `activeAction` footer animates)
  if (!cached && firstAnimatedIdx === items.length) {
    staticPrefixCache.set(transcript, {
      width: safeW,
      verbose,
      startIdx: items.length,
      lines: lines.slice(),
    });
  }

  // Queued messages at the bottom of the conversation, each tagged with a dim `queued N` chip.
  // Their keys (edit / clear / steer) live in the global footer, not inline.
  if (transcript.queuedMessages.length > 0) {
    pushSpacer("sp:queued");
    transcript.queuedMessages.forEach((msg, idx) => {
      const chip = `queued ${idx + 1}`;
      const tagW = displayWidth(chip) + 1;
      const wrapped = wrapTextLines(msg, Math.max(12, safeW - 2 - tagW));
      wrapped.forEach((wLine, wIdx) => {
        lines.push({
          key: `queued:${idx}:${wIdx}`,
          bg: T.pane,
          spans: [
            { text: "┊ ", fg: T.muted },
            wIdx === 0 ? { text: chip, fg: T.muted, bg: T.elevated } : { text: " ".repeat(tagW - 1) },
            { text: " " },
            { text: wLine, fg: T.dim },
          ],
        });
      });
    });
  }

  // Live Claude-Code-style animated activity spinner + pulse bar while working
  if (transcript.activeAction) {
    pushSpacer("sp:live");
    const elapsedMs = transcript.turnStartedAt
      ? Math.max(0, nowMs - Date.parse(transcript.turnStartedAt))
      : undefined;
    const elapsedStr = elapsedMs !== undefined && !Number.isNaN(elapsedMs) ? ` · ${formatDuration(elapsedMs)}` : "";
    const barWidth = safeW >= 48 ? 12 : safeW >= 34 ? 8 : 0;
    const actionLabel = `${truncate(
      transcript.activeAction.replace(/\s+/g, " ").trim(),
      Math.max(12, safeW - elapsedStr.length - (barWidth > 0 ? barWidth + 6 : 4)),
    )}…`;
    lines.push({
      key: "live:spinner",
      spans: [
        { text: `${sparkle} `, fg: T.working, bold: true },
        ...buildShimmerSpans(actionLabel, frame, T.dim, T.ink),
        ...(barWidth > 0
          ? [{ text: "  ", fg: T.muted }, ...buildTrailPulseBarSpans(frame, barWidth)]
          : []),
        ...(elapsedStr ? [{ text: elapsedStr, fg: T.muted }] : []),
      ],
    });
  }

  return lines;
}

export interface ConversationViewportProps {
  lines: ConversationRenderLine[];
  scrollOffset: number;
  maxVisibleLines: number;
  followMode?: boolean;
  emptyText?: string;
  searchHighlightOn?: boolean;
  matchLineSet?: Set<number>;
  activeMatchLine?: number | null;
  filterPattern?: string | null;
  /**
   * Show a 1-column scrollbar on the right edge when content overflows (default true). It takes
   * one column from the row area, so build lines at least 1 column narrower than the viewport
   * (callers that pad the pane by 1 column each side and build at `width - 4` already do).
   */
  showScrollbar?: boolean;
}

function spanAttributes(sp: StyledSpan): number {
  let attrs = 0;
  if (sp.bold) attrs |= TextAttributes.BOLD;
  if (sp.italic) attrs |= TextAttributes.ITALIC;
  if (sp.underline) attrs |= TextAttributes.UNDERLINE;
  if (sp.dim) attrs |= TextAttributes.DIM;
  if (sp.strike) attrs |= TextAttributes.STRIKETHROUGH;
  return attrs;
}

export const ConversationViewport = memo(function ConversationViewport(
  props: ConversationViewportProps,
) {
  const {
    lines,
    scrollOffset,
    maxVisibleLines,
    followMode = true,
    emptyText,
    searchHighlightOn = false,
    matchLineSet,
    activeMatchLine = null,
    filterPattern = null,
    showScrollbar = true,
  } = props;
  const maxScroll = Math.max(0, lines.length - maxVisibleLines);
  const clamped = followMode ? maxScroll : Math.max(0, Math.min(scrollOffset, maxScroll));
  const visible = lines.slice(clamped, clamped + maxVisibleLines);

  if (visible.length === 0) {
    if (filterPattern) {
      return (
        <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1}>
          <text fg={T.dim} wrapMode="none" height={1}>
            No lines match filter <span fg={T.focus}>&amp;{filterPattern}</span>
          </text>
        </box>
      );
    }
    return (
      <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1}>
        <text fg={T.muted} wrapMode="word">
          {emptyText ?? "No messages yet."}
        </text>
      </box>
    );
  }

  const hasScrollbar = showScrollbar && lines.length > maxVisibleLines && maxVisibleLines > 0;
  const rowsNode = (
    <box flexDirection="column" flexGrow={1}>
      {visible.map((line, localIdx) => {
        const globalIdx = clamped + localIdx;
        const isMatch = Boolean(searchHighlightOn && matchLineSet?.has(globalIdx));
        const isActiveMatch = Boolean(searchHighlightOn && activeMatchLine === globalIdx);
        const rowBg = isActiveMatch || isMatch ? T.selection : (line.bg ?? T.paper);
        return (
          <box key={line.key} backgroundColor={rowBg} height={1}>
            <text fg={isActiveMatch ? T.focus : T.ink} wrapMode="none" height={1}>
              {isActiveMatch ? (
                <span fg={T.focus}>
                  <b>▸ </b>
                </span>
              ) : null}
              {line.spans.map((sp, sIdx) => {
                const attributes = spanAttributes(sp);
                return (
                  <span
                    key={sIdx}
                    fg={isActiveMatch ? T.ink : (sp.fg ?? T.ink)}
                    bg={isActiveMatch || isMatch ? undefined : sp.bg}
                    attributes={attributes || undefined}
                  >
                    {sp.text}
                  </span>
                );
              })}
            </text>
          </box>
        );
      })}
    </box>
  );
  if (!hasScrollbar) return rowsNode;
  return (
    <box flexDirection="row" flexGrow={1}>
      {rowsNode}
      <Scrollbar total={lines.length} visible={maxVisibleLines} offset={clamped} height={maxVisibleLines} />
    </box>
  );
});

export type LessPromptMode = "none" | "search-fwd" | "search-bwd" | "filter";

/**
 * Exact rows rendered by `ConversationLessBar`: 1 while a `/` `?` `&` prompt is open or a reader
 * status (count prefix, status message, active filter) is shown; otherwise 0.
 */
export function computeConversationLessBarRows(params: {
  promptMode?: LessPromptMode;
  countPrefix?: string;
  statusMessage?: string | null;
  filterPattern?: string | null;
  readerActive?: boolean;
}): number {
  if (params.promptMode && params.promptMode !== "none") return 1;
  if (params.countPrefix || params.statusMessage || (params.readerActive && params.filterPattern)) {
    return 1;
  }
  return 0;
}

function lessHintSpans(hints: Array<[string, string]>): StyledSpan[] {
  const out: StyledSpan[] = [];
  hints.forEach(([k, label], i) => {
    if (i > 0) out.push({ text: "  ", fg: T.muted });
    out.push({ text: k, fg: T.ink });
    out.push({ text: ` ${label}`, fg: T.muted });
  });
  return out;
}

/**
 * Single-row `less` bar for the conversation reader. Prompt mode: `/` (search ↓), `?` (search ↑)
 * or `&` (filter) on a `T.elevated` band with the live input and right-aligned key hints.
 * Status mode: one dim row (count prefix / status message / active filter); `FOLLOW` in mint.
 */
export function ConversationLessBar(props: {
  promptMode?: LessPromptMode;
  promptText?: string;
  onPromptChange?: (next: string) => void;
  promptFocused?: boolean;
  promptInputRef?: MutableRefObject<InputRenderable | null>;
  countPrefix?: string;
  statusMessage?: string | null;
  filterPattern?: string | null;
  followMode?: boolean;
  readerActive?: boolean;
  width: number;
}) {
  const {
    promptMode = "none",
    promptText = "",
    onPromptChange,
    promptFocused = true,
    promptInputRef,
    countPrefix = "",
    statusMessage = null,
    filterPattern = null,
    followMode = false,
    readerActive = false,
    width,
  } = props;
  const inner = Math.max(8, Math.floor(width) - 2);

  if (promptMode !== "none") {
    const prefix = promptMode === "search-fwd" ? "/" : promptMode === "search-bwd" ? "?" : "&";
    const label = promptMode === "filter" ? "filter" : promptMode === "search-bwd" ? "search ↑" : "search";
    const hintPairs: Array<[string, string]> =
      promptMode === "filter"
        ? [["↵", "apply (empty clears)"], ["!", "negate"], ["esc", "cancel"]]
        : [["↵", "search"], ["!", "negate"], ["esc", "cancel"]];
    const hintSpans = lessHintSpans(hintPairs);
    const hintW = hintSpans.reduce((w, sp) => w + displayWidth(sp.text), 0);
    const showHints = inner - hintW >= 24;
    const labelText = `${prefix} ${label} `;
    return (
      <box flexDirection="row" height={1} flexShrink={0} backgroundColor={T.elevated} paddingLeft={1} paddingRight={1}>
        <text fg={T.focus} wrapMode="none" height={1} width={displayWidth(labelText)}>
          <b>{prefix}</b>
          <span fg={T.muted}>{` ${label} `}</span>
        </text>
        <box flexGrow={1} height={1}>
          <SingleLineInput
            value={promptText}
            onChange={(next) => onPromptChange?.(next)}
            focused={promptFocused}
            accentColor={T.focus}
            backgroundColor={T.elevated}
            focusedBackgroundColor={T.elevated}
            textColor={T.ink}
            focusedTextColor={T.ink}
            placeholder=""
            inputRef={promptInputRef}
          />
        </box>
        {showHints ? (
          <text wrapMode="none" height={1} width={hintW + 2}>
            <span fg={T.muted}>{"  "}</span>
            {hintSpans.map((sp, i) => (
              <span key={i} fg={sp.fg}>
                {sp.text}
              </span>
            ))}
          </text>
        ) : null}
      </box>
    );
  }

  if (!countPrefix && !statusMessage && !(readerActive && filterPattern)) {
    return null;
  }

  const isFollow = statusMessage?.startsWith("FOLLOW") || (followMode && !statusMessage && !countPrefix);
  const spans: StyledSpan[] = countPrefix
    ? [
        { text: "count ", fg: T.muted },
        { text: countPrefix, fg: T.ink, bold: true },
        { text: "  j k d u g G % n", fg: T.muted },
      ]
    : statusMessage
      ? [{ text: statusMessage, fg: isFollow ? T.working : T.dim }]
      : [
          { text: "filtered ", fg: T.muted },
          { text: `&${filterPattern}`, fg: T.focus },
          { text: "  ", fg: T.muted },
          ...lessHintSpans([["& ↵", "clear"]]),
        ];
  return (
    <box height={1} flexShrink={0} paddingLeft={1} paddingRight={1}>
      <text wrapMode="none" height={1} fg={T.dim}>
        {fitSpans(spans, inner).map((sp, i) => (
          <span key={i} fg={sp.fg}>
            {sp.bold ? <b>{sp.text}</b> : sp.text}
          </span>
        ))}
      </text>
    </box>
  );
}
