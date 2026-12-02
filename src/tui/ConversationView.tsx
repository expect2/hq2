import type { InputRenderable } from "@opentui/core";
import type { MutableRefObject } from "react";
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
import { wrapTextLines } from "./BoardView.js";
import { SingleLineInput } from "./TextInputBox.js";
import { T, truncate } from "./tokens.js";

export interface StyledSpan {
  text: string;
  fg?: string;
  bold?: boolean;
}

export interface ConversationRenderLine {
  key: string;
  bg?: string;
  spans: StyledSpan[];
}

const COLOR_CODE = T.accent;
const COLOR_DIFF_ADD = T.working;
const COLOR_DIFF_DEL = T.danger;
const COLOR_OUTPUT = "#a1a1aa";
const COLOR_THINK = "#71717a";
const COLOR_CODE_BG = T.pane;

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

/**
 * Parses lightweight inline Markdown (`**bold**`, `` `code` ``) into styled spans.
 */
function parseInlineMarkdown(line: string, baseFg: string = T.ink): StyledSpan[] {
  const spans: StyledSpan[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIdx) {
      spans.push({ text: line.slice(lastIdx, match.index), fg: baseFg });
    }
    const token = match[0]!;
    if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      spans.push({ text: token.slice(2, -2), fg: T.ink, bold: true });
    } else if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      spans.push({ text: token.slice(1, -1), fg: COLOR_CODE });
    } else {
      spans.push({ text: token, fg: baseFg });
    }
    lastIdx = tokenRe.lastIndex;
  }

  if (lastIdx < line.length) {
    spans.push({ text: line.slice(lastIdx), fg: baseFg });
  }
  return spans.length > 0 ? spans : [{ text: " ", fg: baseFg }];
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
  const bodyW = Math.max(12, safeW - 2);
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  let isFirstVisibleLine = true;
  let inCodeFence = false;
  let lineCounter = 0;

  const takePrefix = (): StyledSpan => {
    if (isFirstVisibleLine) {
      isFirstVisibleLine = false;
      return { text: "● ", fg: T.ink, bold: true };
    }
    return { text: "  ", fg: T.ink };
  };

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();

    // Fenced code block delimiter (```lang)
    if (trimmed.startsWith("```")) {
      if (!inCodeFence) {
        inCodeFence = true;
        const lang = trimmed.slice(3).trim();
        const pfx = takePrefix();
        lines.push({
          key: `${itemId}:cf:${++lineCounter}`,
          bg: COLOR_CODE_BG,
          spans: [
            pfx,
            { text: `┌─ ${lang || "code"}`, fg: T.muted },
          ],
        });
      } else {
        inCodeFence = false;
        lines.push({
          key: `${itemId}:cf:${++lineCounter}`,
          bg: COLOR_CODE_BG,
          spans: [
            { text: "  ", fg: T.muted },
            { text: "└─", fg: T.muted },
          ],
        });
      }
      continue;
    }

    if (inCodeFence) {
      const codeChunks = wrapTextLines(raw || " ", Math.max(12, bodyW - 2));
      for (const chunk of codeChunks) {
        lines.push({
          key: `${itemId}:cd:${++lineCounter}`,
          bg: COLOR_CODE_BG,
          spans: [
            { text: "  │ ", fg: T.muted },
            { text: chunk, fg: COLOR_CODE },
          ],
        });
      }
      continue;
    }

    if (!trimmed) {
      lines.push({ key: `${itemId}:sp:${++lineCounter}`, spans: [{ text: " " }] });
      continue;
    }

    // Markdown heading (`#`, `##`, `###`)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch?.[2]) {
      const wrapped = wrapTextLines(headingMatch[2], bodyW);
      for (const wLine of wrapped) {
        const pfx = takePrefix();
        lines.push({
          key: `${itemId}:hd:${++lineCounter}`,
          spans: [pfx, { text: wLine, fg: T.ink, bold: true }],
        });
      }
      continue;
    }

    // Bullet list (`- item`, `* item`)
    const bulletMatch = /^(\s*)[-*]\s+(.+)$/.exec(raw);
    if (bulletMatch?.[2]) {
      const indent = " ".repeat(Math.min(4, bulletMatch[1]?.length ?? 0));
      const wrapped = wrapTextLines(bulletMatch[2], Math.max(10, bodyW - indent.length - 2));
      wrapped.forEach((wLine, wIdx) => {
        const pfx = takePrefix();
        const bulletPrefix = wIdx === 0 ? `${indent}• ` : `${indent}  `;
        lines.push({
          key: `${itemId}:bl:${++lineCounter}`,
          spans: [
            pfx,
            { text: bulletPrefix, fg: T.dim },
            ...parseInlineMarkdown(wLine, T.ink),
          ],
        });
      });
      continue;
    }

    // Numbered list (`1. item`)
    const numMatch = /^(\s*)(\d+\.)\s+(.+)$/.exec(raw);
    if (numMatch?.[3]) {
      const indent = " ".repeat(Math.min(4, numMatch[1]?.length ?? 0));
      const marker = `${numMatch[2]!} `;
      const wrapped = wrapTextLines(numMatch[3], Math.max(10, bodyW - indent.length - marker.length));
      wrapped.forEach((wLine, wIdx) => {
        const pfx = takePrefix();
        const listPrefix = wIdx === 0 ? `${indent}${marker}` : `${indent}${" ".repeat(marker.length)}`;
        lines.push({
          key: `${itemId}:nl:${++lineCounter}`,
          spans: [
            pfx,
            { text: listPrefix, fg: T.dim },
            ...parseInlineMarkdown(wLine, T.ink),
          ],
        });
      });
      continue;
    }

    // Standard wrapped paragraph line
    const wrapped = wrapTextLines(raw, bodyW);
    for (const wLine of wrapped) {
      const pfx = takePrefix();
      lines.push({
        key: `${itemId}:tx:${++lineCounter}`,
        spans: [pfx, ...parseInlineMarkdown(wLine, T.ink)],
      });
    }
  }

  if (streaming && lines.length > 0) {
    const last = lines[lines.length - 1]!;
    last.spans = [...last.spans, { text: blinkingCursor(spinnerFrame), fg: T.working, bold: true }];
  }
}

export interface BuildConversationLinesOptions {
  verbose?: boolean;
  spinnerFrame?: number;
  nowMs?: number;
}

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
  const lines: ConversationRenderLine[] = [];

  const pushSpacer = (key: string) => {
    if (lines.length === 0) return;
    const prev = lines[lines.length - 1];
    if (prev && prev.spans.length === 1 && prev.spans[0]?.text === " " && !prev.bg) return;
    lines.push({ key, spans: [{ text: " " }] });
  };

  const isCollapsibleExploreTool = (
    it: SessionTranscriptSnapshot["items"][number],
  ): it is Extract<SessionTranscriptSnapshot["items"][number], { kind: "tool" }> =>
    it.kind === "tool" &&
    it.status === "ok" &&
    !it.diff &&
    !it.subagent &&
    (it.category === "read" || it.category === "search" || it.category === "web");

  const items = transcript.items;
  for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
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
            { text: truncate(summaryText, Math.max(16, safeW - 14)), fg: T.dim },
            { text: " · [v] expand", fg: T.muted },
          ],
        });
        itemIdx = endIdx;
        continue;
      }
    }

    switch (item.kind) {
      case "user": {
        pushSpacer(`sp:u:${item.id}`);
        if (item.source && item.source.kind !== "human") {
          const provLabel =
            item.source.kind === "peer"
              ? `⇄ From @${item.source.label ?? "peer"}${item.source.channel ? ` via #${item.source.channel}` : " (hq2 send)"}`
              : item.source.kind === "board"
                ? `#${item.source.channel ?? "board"} ${item.source.label ?? "wakeup"}`
                : `System${item.source.label ? ` · ${item.source.label}` : ""}`;
          lines.push({
            key: `${item.id}:src`,
            spans: [
              {
                text: `── ${truncate(provLabel, Math.max(12, safeW - 8))} ──`,
                fg: item.source.kind === "board" ? T.accent : item.source.kind === "peer" ? T.accent : T.muted,
              },
            ],
          });
        }
        const wrapped = wrapTextLines(item.text, Math.max(12, safeW - 3));
        wrapped.forEach((wLine, idx) => {
          lines.push({
            key: `${item.id}:u:${idx}`,
            bg: T.elevated,
            spans: [
              { text: idx === 0 ? "❯ " : "  ", fg: item.queued ? T.muted : T.ink, bold: idx === 0 },
              { text: wLine, fg: item.queued ? T.dim : T.ink, bold: false },
            ],
          });
        });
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
                  { text: `  ${sparkle} `, fg: T.warn, bold: true },
                  ...buildShimmerSpans("Thinking…", frame, COLOR_THINK, T.ink),
                  ...(snippet ? [{ text: snippet, fg: T.muted }] : []),
                ]
              : [
                  { text: `  ${label}`, fg: COLOR_THINK },
                  ...(snippet ? [{ text: snippet, fg: T.muted }] : []),
                ],
          });
        } else {
          lines.push({
            key: `${item.id}:th:h`,
            spans: [
              {
                text: `  ${item.active ? `${sparkle} Thinking…` : `∴ Thought${durPart}`}`,
                fg: item.active ? T.warn : COLOR_THINK,
                bold: true,
              },
            ],
          });
          const wrapped = wrapTextLines(item.text, Math.max(12, safeW - 4));
          wrapped.slice(0, 40).forEach((wLine, idx) => {
            lines.push({
              key: `${item.id}:th:${idx}`,
              spans: [{ text: `    ${wLine}`, fg: COLOR_THINK }],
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
            ? T.warn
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
              ...(statusTag ? [{ text: statusTag, fg: T.warn }] : []),
            ],
          });
        } else {
          lines.push({
            key: `${item.id}:tl:h`,
            spans: [
              { text: `${glyph} `, fg: glyphColor, bold: true },
              { text: item.name, fg: T.ink, bold: true },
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
              { text: "  ⎿  ", fg: T.muted },
              { text: `+${item.diff.added}`, fg: COLOR_DIFF_ADD, bold: true },
              { text: " ", fg: T.muted },
              { text: `-${item.diff.removed}`, fg: COLOR_DIFF_DEL, bold: true },
              { text: " lines", fg: T.dim },
            ],
          });
          const maxDiffLines = verbose ? 20 : 4;
          const shownDiff = item.diff.lines.slice(0, maxDiffLines);
          shownDiff.forEach((dl, idx) => {
            const pfx = dl.kind === "add" ? "+ " : dl.kind === "del" ? "- " : "  ";
            const fg =
              dl.kind === "add"
                ? COLOR_DIFF_ADD
                : dl.kind === "del"
                  ? COLOR_DIFF_DEL
                  : COLOR_OUTPUT;
            lines.push({
              key: `${item.id}:tl:df:${idx}`,
              spans: [
                { text: "     ", fg: T.muted },
                { text: truncate(`${pfx}${dl.text}`, Math.max(12, safeW - 6)), fg },
              ],
            });
          });
          const hiddenDiff = item.diff.lines.length - shownDiff.length;
          if (hiddenDiff > 0) {
            lines.push({
              key: `${item.id}:tl:dfmore`,
              spans: [
                {
                  text: `     … +${hiddenDiff} diff lines${verbose ? "" : " ([v] expand)"}`,
                  fg: T.muted,
                },
              ],
            });
          }
        } else if (item.outputLines.length > 0) {
          const maxOutLines = verbose ? 20 : 3;
          const shown = item.outputLines.slice(0, maxOutLines);
          const outFg = item.status === "error" ? T.danger : COLOR_OUTPUT;
          shown.forEach((ol, idx) => {
            lines.push({
              key: `${item.id}:tl:out:${idx}`,
              spans: [
                { text: idx === 0 ? "  ⎿  " : "     ", fg: T.muted },
                { text: truncate(ol, Math.max(12, safeW - 6)), fg: outFg },
              ],
            });
          });
          const hiddenOut = Math.max(0, item.totalOutputLines - shown.length);
          if (hiddenOut > 0) {
            lines.push({
              key: `${item.id}:tl:outmore`,
              spans: [
                {
                  text: `     … +${hiddenOut} lines${verbose ? "" : " ([v] expand)"}`,
                  fg: T.muted,
                },
              ],
            });
          }
        } else if (item.status === "running") {
          lines.push({
            key: `${item.id}:tl:run`,
            spans: [
              { text: "  ⎿  ", fg: T.muted },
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
              fg: T.warn,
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

  // Render queued messages visibly at the bottom of the conversation with editable hint
  if (transcript.queuedMessages.length > 0) {
    pushSpacer("sp:queued");
    transcript.queuedMessages.forEach((msg, idx) => {
      const wrapped = wrapTextLines(msg, Math.max(12, safeW - 14));
      wrapped.forEach((wLine, wIdx) => {
        lines.push({
          key: `queued:${idx}:${wIdx}`,
          bg: T.pane,
          spans: [
            { text: wIdx === 0 ? `❯ [queued #${idx + 1}] ` : "  ", fg: T.warn },
            { text: wLine, fg: T.dim },
          ],
        });
      });
    });
    lines.push({
      key: "queued:hint",
      spans: [
        {
          text: truncate(
            "  ^P edit last queued · ^X clear queue · ^G steer now",
            Math.max(16, safeW - 2),
          ),
          fg: T.muted,
        },
      ],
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
      transcript.activeAction,
      Math.max(12, safeW - elapsedStr.length - (barWidth > 0 ? barWidth + 6 : 4)),
    )}…`;
    lines.push({
      key: "live:spinner",
      spans: [
        { text: `${sparkle} `, fg: T.warn, bold: true },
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
}

export function ConversationViewport(props: ConversationViewportProps) {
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
  } = props;
  const maxScroll = Math.max(0, lines.length - maxVisibleLines);
  const clamped = followMode ? maxScroll : Math.max(0, Math.min(scrollOffset, maxScroll));
  const visible = lines.slice(clamped, clamped + maxVisibleLines);

  if (visible.length === 0) {
    if (filterPattern) {
      return (
        <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1}>
          <text fg={T.warn}>
            No lines match filter &amp;{filterPattern} — press &amp; then Enter to clear.
          </text>
        </box>
      );
    }
    return (
      <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1}>
        <text fg={T.dim}>
          {emptyText ?? "Session ready — press [→] or [Space] to send a message, or [t] for native CLI."}
        </text>
      </box>
    );
  }

  return (
    <box flexDirection="column" flexGrow={1}>
      {visible.map((line, localIdx) => {
        const globalIdx = clamped + localIdx;
        const isMatch = Boolean(searchHighlightOn && matchLineSet?.has(globalIdx));
        const isActiveMatch = Boolean(searchHighlightOn && activeMatchLine === globalIdx);
        const rowBg = isActiveMatch || isMatch ? T.selection : (line.bg ?? T.paper);
        return (
          <box key={line.key} backgroundColor={rowBg} height={1}>
            <text fg={isActiveMatch ? T.warn : T.ink} wrapMode="none" height={1}>
              {isActiveMatch ? (
                <span fg={T.warn}>
                  <b>▸ </b>
                </span>
              ) : null}
              {line.spans.map((sp, sIdx) => (
                <span key={sIdx} fg={isActiveMatch ? T.warn : (sp.fg ?? T.ink)}>
                  {sp.bold ? <b>{sp.text}</b> : sp.text}
                </span>
              ))}
            </text>
          </box>
        );
      })}
    </box>
  );
}

export type LessPromptMode = "none" | "search-fwd" | "search-bwd" | "filter";

export function computeConversationLessBarRows(params: {
  promptMode?: LessPromptMode;
  countPrefix?: string;
  statusMessage?: string | null;
  filterPattern?: string | null;
  readerActive?: boolean;
}): number {
  if (params.promptMode && params.promptMode !== "none") return 3;
  if (params.countPrefix || params.statusMessage || (params.readerActive && params.filterPattern)) {
    return 1;
  }
  return 0;
}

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

  if (promptMode !== "none") {
    const prefix = promptMode === "search-fwd" ? "/" : promptMode === "search-bwd" ? "?" : "&";
    const hint =
      promptMode === "filter"
        ? "(Enter filter, empty clears · ! negates)"
        : "(Enter search · ! negates · Esc cancel)";
    return (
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
            <b>{prefix}</b>
          </text>
          <SingleLineInput
            value={promptText}
            onChange={(next) => onPromptChange?.(next)}
            focused={promptFocused}
            accentColor={T.warn}
            backgroundColor={T.elevated}
            focusedBackgroundColor={T.elevated}
            textColor={T.ink}
            focusedTextColor={T.ink}
            placeholder=""
            inputRef={promptInputRef}
          />
        </box>
        <text fg={T.muted} wrapMode="none" height={1}>
          {hint}
        </text>
      </box>
    );
  }

  if (!countPrefix && !statusMessage && !(readerActive && filterPattern)) {
    return null;
  }

  const color = countPrefix
    ? T.warn
    : statusMessage?.startsWith("FOLLOW") || (followMode && !statusMessage)
      ? T.working
      : T.warn;

  const text = countPrefix
    ? `count: ${countPrefix}  (j/k/d/u/g/G/%/n)`
    : statusMessage
      ? statusMessage
      : `Filtered: &${filterPattern} · press & then Enter to clear`;

  return (
    <text fg={color} wrapMode="none" height={1}>
      {truncate(text, Math.max(16, width - 2))}
    </text>
  );
}
