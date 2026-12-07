import type { TextareaRenderable } from "@opentui/core";
import type { MutableRefObject } from "react";
import { ComposerTextarea } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { truncateToWidth } from "../text-wrap.js";
import type { ComposerAudiencePreview } from "./model.js";

export interface PromptCompletionItem {
  id: string;
  label: string;
  detail?: string;
  insertText: string;
}

export interface PromptBoxProps {
  width: number;
  value: string;
  /** Destination / external sync identity forwarded to ComposerTextarea. */
  syncKey?: string | number;
  onChange: (next: string) => void;
  focused: boolean;
  audience: ComposerAudiencePreview;
  completions?: readonly PromptCompletionItem[];
  completionIndex?: number;
  onPickCompletion?: (item: PromptCompletionItem) => void;
  extraTopBar?: { label: string; actionLabel?: string; onAction?: () => void } | null;
  checkboxLine?: { label: string; checked: boolean; onToggle: () => void } | null;
  sending?: boolean;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  onFocusClick?: () => void;
}

/**
 * Computes the exact terminal row height occupied by `PromptBox` so parent panes
 * can size their virtualized scroll viewport to the exact remaining rows.
 */
export function computePromptBoxHeight(params: {
  value: string;
  focused: boolean;
  completionsCount?: number;
  hasExtraTopBar?: boolean;
  hasCheckboxLine?: boolean;
}): number {
  const lineCount = Math.min(4, Math.max(1, params.value.split("\n").length));
  const compRows =
    params.focused && params.completionsCount && params.completionsCount > 0
      ? 1 + Math.min(6, params.completionsCount)
      : 0;
  return (
    compRows +
    (params.hasExtraTopBar ? 1 : 0) +
    (params.hasCheckboxLine ? 1 : 0) +
    1 + // hairline
    (lineCount + 1) // label row + textarea rows
  );
}

/**
 * Unified persistent message box (OpenCode `prompt` pattern, spec §§3.1, 4, 5):
 * - Raised `T.elevated` surface (no drawn ASCII frame inside the stream).
 * - Always names its destination & live recipient in readable text (never faint).
 * - Inline `@` mention & `/` slash-command completion list right above the input.
 */
export function PromptBox({
  width,
  value,
  syncKey,
  onChange,
  focused,
  audience,
  completions,
  completionIndex = 0,
  onPickCompletion,
  extraTopBar,
  checkboxLine,
  sending,
  textareaRef,
  onFocusClick,
}: PromptBoxProps) {
  const innerW = Math.max(20, width - 4);
  const labelText =
    innerW < 62 ? audience.compactLabel : audience.label;
  const labelColor =
    audience.tone === "warn"
      ? T.warn
      : audience.tone === "focus"
        ? T.focus
        : focused
          ? T.ink
          : T.dim;

  const lineCount = Math.min(4, Math.max(1, value.split("\n").length));
  const bg = focused ? T.elevated : T.pane;
  const edgeColor = focused ? T.focus : T.border;

  return (
    <box flexDirection="column" flexShrink={0} width={width} backgroundColor={T.paper}>
      {/* Inline autocomplete menu (@mentions or /commands) */}
      {focused && completions && completions.length > 0 ? (
        <box
          flexDirection="column"
          flexShrink={0}
          width={width - 2}
          marginLeft={1}
          backgroundColor={T.elevated}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={T.muted}>Suggestions (↑↓ choose · Enter insert · keep typing to ignore)</text>
          {completions.slice(0, 6).map((c, idx) => {
            const sel = idx === completionIndex;
            return (
              <box
                key={c.id}
                height={1}
                backgroundColor={sel ? T.selection : T.elevated}
                flexDirection="row"
                justifyContent="space-between"
                onMouseDown={() => onPickCompletion?.(c)}
              >
                <text>
                  <span fg={sel ? T.focus : T.faint}>{sel ? "▸ " : "  "}</span>
                  <span fg={sel ? T.ink : T.dim}>{c.label}</span>
                </text>
                {c.detail ? <text fg={T.muted}>{truncateToWidth(c.detail, Math.max(10, Math.floor(innerW * 0.45)))}</text> : null}
              </box>
            );
          })}
        </box>
      ) : null}

      {/* Optional live status bar (real pending standalone turn or real typing agent) */}
      {extraTopBar ? (
        <box
          height={1}
          width={width}
          paddingLeft={2}
          paddingRight={2}
          flexDirection="row"
          justifyContent="space-between"
          backgroundColor={T.paper}
        >
          <text fg={T.working}>● {truncateToWidth(extraTopBar.label, innerW - 18)}</text>
          {extraTopBar.actionLabel ? (
            <text fg={T.dim} onMouseDown={extraTopBar.onAction}>
              {extraTopBar.actionLabel}
            </text>
          ) : null}
        </box>
      ) : null}

      {/* Optional "Also send to #channel" toggle in threads */}
      {checkboxLine ? (
        <box
          height={1}
          width={width}
          paddingLeft={2}
          backgroundColor={T.paper}
          onMouseDown={checkboxLine.onToggle}
        >
          <text>
            <span fg={checkboxLine.checked ? T.focus : T.muted}>
              {checkboxLine.checked ? "☑ " : "☐ "}
            </span>
            <span fg={checkboxLine.checked ? T.ink : T.muted}>{checkboxLine.label}</span>
          </text>
        </box>
      ) : null}

      {/* Hairline above composer */}
      <box height={1} flexShrink={0} width={width} backgroundColor={T.paper}>
        <text fg={T.border}>{"─".repeat(width)}</text>
      </box>

      {/* Raised composer surface (no heavy box frame; focus accent edge on left) */}
      <box
        flexDirection="column"
        flexShrink={0}
        height={lineCount + 1}
        width={width}
        backgroundColor={bg}
        paddingLeft={1}
        paddingRight={2}
        onMouseDown={onFocusClick}
      >
        <box height={1} flexDirection="row" justifyContent="space-between">
          <text>
            <span fg={edgeColor}>▎ </span>
            <span fg={labelColor}>{truncateToWidth(labelText, Math.max(16, innerW - (sending ? 12 : 0)))}</span>
          </text>
          {sending ? <text fg={T.muted}>sending…</text> : null}
        </box>
        <box height={lineCount} flexDirection="row">
          <text fg={edgeColor}>▎ </text>
          <ComposerTextarea
            value={value}
            syncKey={syncKey}
            onChange={onChange}
            focused={focused}
            height={lineCount}
            placeholder=""
            backgroundColor={bg}
            focusedBackgroundColor={bg}
            textareaRef={textareaRef}
          />
        </box>
      </box>
    </box>
  );
}
