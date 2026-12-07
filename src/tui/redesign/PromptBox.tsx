import type { TextareaRenderable } from "@opentui/core";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { ComposerTextarea, syncTextareaValue } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { truncateToWidth, wrapStyledSpans } from "../text-wrap.js";
import type { ComposerAudiencePreview } from "./model.js";

/**
 * Counts how many visual display lines `text` occupies when word-wrapped to `editorWidth` columns
 * (CJK/Hebrew/emoji display-width aware), so single-paragraph long drafts grow the composer box
 * instead of staying locked at 1 line (meir 843).
 */
export function measureComposerVisualLines(text: string, editorWidth: number): number {
  if (!text) return 1;
  const safeW = Math.max(8, Math.floor(editorWidth));
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  let total = 0;
  for (const line of rawLines) {
    if (!line) {
      total += 1;
      continue;
    }
    total += Math.max(1, wrapStyledSpans([{ text: line }], safeW, "word").length);
  }
  return Math.max(1, total);
}

export interface PromptCompletionItem {
  id: string;
  label: string;
  detail?: string;
  insertText: string;
}

export interface PromptBoxHandle {
  /** Authoritatively replaces the mounted textarea text and local derived state (only call for the active draftKey). */
  setText: (next: string) => void;
  /** Reads the live native editor text directly (never stale React state). */
  getText: () => string;
  hasCompletions: () => boolean;
  moveCompletion: (delta: number) => void;
  /** Inserts the highlighted suggestion (what Tab does). Returns false when there is none. */
  acceptCompletion: () => boolean;
}

export interface PromptBoxProps {
  width: number;
  /** Destination key (e.g. `conv:team:t1` or `thread:team:t1:th_1`). Changing it loads that destination's draft. */
  draftKey: string;
  /** Shared per-destination draft store owned by WorkspaceApp (mutated in-place without root re-renders). */
  draftsRef: MutableRefObject<Record<string, string>>;
  focused: boolean;
  /** Computes destination & live recipient preview from the current draft text. */
  resolveAudience: (draftText: string) => ComposerAudiencePreview;
  /** Optional `@` mention / `/` slash-command completion builder. */
  computeCompletions?: (draftText: string) => PromptCompletionItem[];
  /** Native Enter submit handler receiving the live `plainText` straight from `<textarea>`. */
  onSubmit: (plainText: string) => void;
  extraTopBar?: { label: string; actionLabel?: string; onAction?: () => void } | null;
  checkboxLine?: { label: string; checked: boolean; onToggle: () => void } | null;
  sending?: boolean;
  /** Maximum visible wrapped lines before internal scrolling kicks in (default 6; 4 on 24-row terminals, 8 on tall terminals). */
  maxLines?: number;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  controlRef?: MutableRefObject<PromptBoxHandle | null>;
  onFocusClick?: () => void;
}

function insertCompletionText(currentText: string, item: PromptCompletionItem): string {
  if (item.insertText.startsWith("/")) {
    return item.insertText;
  }
  return currentText.replace(/(?:^|\s)@[a-zA-Z0-9_/-]*$/, (full) =>
    full.startsWith(" ") ? ` ${item.insertText}` : item.insertText,
  );
}

/**
 * Unified persistent message box (OpenCode `Prompt` pattern):
 * - Native `<textarea>` owns its text buffer; derived state (`lineCount`, live `audience`,
 *   inline `@`/`/` completions) lives locally inside `PromptBox` so typing NEVER re-renders
 *   `WorkspaceApp`, `ConversationPane`, `ThreadDrawer`, `AgentSessionPane`, or `Sidebar`!
 * - Native `onSubmit` reads `plainText` straight from the editor on Enter.
 * - Switching `draftKey` loads that destination's saved draft from `draftsRef`.
 */
export const PromptBox = memo(function PromptBox({
  width,
  draftKey,
  draftsRef,
  focused,
  resolveAudience,
  computeCompletions,
  onSubmit,
  extraTopBar,
  checkboxLine,
  sending,
  maxLines = 6,
  textareaRef,
  controlRef,
  onFocusClick,
}: PromptBoxProps) {
  const localTextareaRef = useRef<TextareaRenderable | null>(null);
  const effectiveTextareaRef = textareaRef ?? localTextareaRef;

  const [derivedText, setDerivedText] = useState<string>(() => draftsRef.current[draftKey] ?? "");
  const [completionIndex, setCompletionIndex] = useState(0);

  // Sync local derived display state when switching destination (or remounting)
  useEffect(() => {
    const saved = draftsRef.current[draftKey] ?? "";
    setDerivedText(saved);
    setCompletionIndex(0);
  }, [draftKey, draftsRef]);

  const audience = useMemo(() => resolveAudience(derivedText), [resolveAudience, derivedText]);
  const completions = useMemo(
    () => (computeCompletions ? computeCompletions(derivedText) : []),
    [computeCompletions, derivedText],
  );

  const completionsRef = useRef(completions);
  completionsRef.current = completions;
  const completionIndexRef = useRef(completionIndex);
  completionIndexRef.current = completionIndex;
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;

  const applyProgrammaticText = useCallback(
    (next: string) => {
      draftsRef.current[draftKeyRef.current] = next;
      syncTextareaValue(effectiveTextareaRef.current, next);
      setDerivedText(next);
      setCompletionIndex(0);
    },
    [draftsRef, effectiveTextareaRef],
  );

  const pickCompletion = useCallback(
    (item: PromptCompletionItem) => {
      const node = effectiveTextareaRef.current;
      const live = node && !node.isDestroyed ? node.plainText : (draftsRef.current[draftKeyRef.current] ?? "");
      const next = insertCompletionText(live, item);
      applyProgrammaticText(next);
    },
    [effectiveTextareaRef, draftsRef, applyProgrammaticText],
  );

  // Expose imperative handle for WorkspaceApp (clear on submit, restore on active-key failure, completion ↑/↓)
  useEffect(() => {
    if (!controlRef) return;
    controlRef.current = {
      setText: applyProgrammaticText,
      getText: () => {
        const node = effectiveTextareaRef.current;
        if (node && !node.isDestroyed) return node.plainText;
        return draftsRef.current[draftKeyRef.current] ?? "";
      },
      hasCompletions: () => completionsRef.current.length > 0,
      moveCompletion: (delta: number) => {
        const len = completionsRef.current.length;
        if (len === 0) return;
        setCompletionIndex((i) => (i + delta + len) % len);
      },
      acceptCompletion: () => {
        const comps = completionsRef.current;
        const chosen = comps[Math.min(completionIndexRef.current, comps.length - 1)];
        if (!chosen) return false;
        pickCompletion(chosen);
        return true;
      },
    };
    return () => {
      controlRef.current = null;
    };
  }, [controlRef, applyProgrammaticText, effectiveTextareaRef, draftsRef, pickCompletion]);

  const handleContentChange = useCallback(
    (next: string) => {
      draftsRef.current[draftKeyRef.current] = next;
      setDerivedText(next);
      setCompletionIndex(0);
    },
    [draftsRef],
  );

  const handleNativeSubmit = useCallback(
    (plainText: string) => {
      const comps = completionsRef.current;
      if (comps.length > 0) {
        const chosen = comps[Math.min(completionIndexRef.current, comps.length - 1)];
        if (chosen) {
          const next = insertCompletionText(plainText, chosen);
          applyProgrammaticText(next);
          return;
        }
      }
      onSubmitRef.current(plainText);
    },
    [applyProgrammaticText],
  );

  const innerW = Math.max(20, width - 4);
  const editorWidth = Math.max(12, width - 5);
  const clampedMaxLines = Math.max(3, Math.min(8, maxLines));
  const labelText = innerW < 62 ? audience.compactLabel : audience.label;
  const labelColor =
    audience.tone === "warn"
      ? T.warn
      : audience.tone === "focus"
        ? T.focus
        : focused
          ? T.ink
          : T.dim;

  const totalVisualLines = useMemo(
    () => measureComposerVisualLines(derivedText, editorWidth),
    [derivedText, editorWidth],
  );
  const lineCount = Math.min(clampedMaxLines, totalVisualLines);
  const overflowBadge = !sending && totalVisualLines > clampedMaxLines ? `↑↓ ${totalVisualLines}L` : null;
  const edgeRail = Array.from({ length: lineCount }, () => "▎ ").join("\n");
  const bg = focused ? T.elevated : T.pane;
  const edgeColor = focused ? T.focus : T.border;

  return (
    <box flexDirection="column" flexShrink={0} width={width} backgroundColor={T.paper}>
      {/* Inline autocomplete menu (@mentions or /commands) */}
      {focused && completions.length > 0 ? (
        <box
          flexDirection="column"
          flexShrink={0}
          width={width - 2}
          marginLeft={1}
          backgroundColor={T.elevated}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={T.muted}>Suggestions (↑↓ choose · Tab or Enter insert · keep typing to ignore)</text>
          {completions.slice(0, 6).map((c, idx) => {
            const sel = idx === completionIndex;
            return (
              <box
                key={c.id}
                height={1}
                backgroundColor={sel ? T.selection : T.elevated}
                flexDirection="row"
                justifyContent="space-between"
                onMouseDown={() => pickCompletion(c)}
              >
                <text>
                  <span fg={sel ? T.focus : T.faint}>{sel ? "▸ " : "  "}</span>
                  <span fg={sel ? T.ink : T.dim}>{c.label}</span>
                </text>
                {c.detail ? (
                  <text fg={T.muted}>
                    {truncateToWidth(c.detail, Math.max(10, Math.floor(innerW * 0.45)))}
                  </text>
                ) : null}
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
            <span fg={labelColor}>
              {truncateToWidth(
                labelText,
                Math.max(16, innerW - (sending ? 12 : overflowBadge ? overflowBadge.length + 3 : 0)),
              )}
            </span>
          </text>
          {sending ? (
            <text fg={T.muted}>sending…</text>
          ) : overflowBadge ? (
            <text fg={T.muted}>{overflowBadge}</text>
          ) : null}
        </box>
        <box height={lineCount} flexDirection="row">
          <text fg={edgeColor} width={2} flexShrink={0}>
            {edgeRail}
          </text>
          <ComposerTextarea
            value={draftsRef.current[draftKey] ?? ""}
            syncKey={draftKey}
            onChange={handleContentChange}
            onSubmit={handleNativeSubmit}
            focused={focused}
            height={lineCount}
            placeholder=""
            backgroundColor={bg}
            focusedBackgroundColor={bg}
            textareaRef={effectiveTextareaRef}
          />
        </box>
      </box>
    </box>
  );
});
