import type { TextareaRenderable } from "@opentui/core";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  useLayoutEffect,
} from "react";
import type { MentionSuggestionResult } from "../../shared/protocol.js";
import { ComposerTextarea, syncTextareaValue } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import type { ComposerAudiencePreview } from "./model.js";

export interface PromptCompletionItem {
  id: string;
  label: string;
  detail?: string;
  insertText: string;
}

export interface PromptBoxHandle {
  /** Authoritatively replaces the mounted textarea text and local derived state (only call for the active draftKey). */
  setText: (next: string) => void;
  /** Prepends `prefix` at index 0 while shifting the live caret offset by `prefix.length` (preserving body & focus). */
  prependPrefix: (prefix: string) => void;
  /** Reads the live native editor text directly (never stale React state). */
  getText: () => string;
  hasCompletions: () => boolean;
  /** Returns true iff the mention hint is currently painted on screen (respecting width, resize, sending, completions, and overflow). */
  hasVisibleMentionHint: () => boolean;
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
  /** Fired only on user edits to the draft (never on programmatic `controlRef.setText` restores/clears). */
  onUserDraftEdit?: (draftKey: string, nextText: string) => void;
  /** Optional keyboard-only Jev mention hint rendered on the right of the header row (zero extra vertical rows). */
  mentionHint?: MentionSuggestionResult | null;
  /** Fired when the rendered visibility of `mentionHint` changes (e.g. painted vs hidden by width/resize/completions/overflow). */
  onMentionHintVisibilityChange?: (visible: boolean, hint: MentionSuggestionResult | null) => void;
  extraTopBar?: { label: string; actionLabel?: string; onAction?: () => void } | null;
  sending?: boolean;
  /** Maximum visible wrapped lines before internal scrolling kicks in (default 6; 4 on 24-row terminals, 8 on tall terminals). */
  maxLines?: number;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
  controlRef?: MutableRefObject<PromptBoxHandle | null>;
  onFocusClick?: () => void;
}

/**
 * Where the caret was in each destination's draft, per draft store. A draft reopened later gets its caret back;
 * one that was never open here starts with the caret at its end.
 */
const draftCarets = new WeakMap<object, Map<string, number>>();
function caretsFor(store: object): Map<string, number> {
  let map = draftCarets.get(store);
  if (!map) {
    map = new Map();
    draftCarets.set(store, map);
  }
  return map;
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
  onUserDraftEdit,
  mentionHint,
  onMentionHintVisibilityChange,
  extraTopBar,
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
    lastProgrammaticTextRef.current = null;
    setDerivedText(saved);
    setCompletionIndex(0);
  }, [draftKey, draftsRef]);

  // Remember the caret when this box is left (another destination, or the view closes) ...
  useLayoutEffect(() => {
    const key = draftKey;
    return () => {
      const node = effectiveTextareaRef.current;
      if (node && !node.isDestroyed) caretsFor(draftsRef).set(key, node.cursorOffset);
    };
  }, [draftKey, draftsRef, effectiveTextareaRef]);
  // ... and put it back once the draft has been loaded into the box (after the textarea's own sync effect).
  useEffect(() => {
    const node = effectiveTextareaRef.current;
    if (!node || node.isDestroyed) return;
    const text = node.plainText;
    if (!text) return;
    const saved = caretsFor(draftsRef).get(draftKey);
    node.gotoBufferEnd();
    const end = node.cursorOffset;
    if (saved !== undefined && saved < end) node.cursorOffset = saved;
  }, [draftKey, draftsRef, effectiveTextareaRef]);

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
  const onUserDraftEditRef = useRef(onUserDraftEdit);
  onUserDraftEditRef.current = onUserDraftEdit;
  const onMentionHintVisibilityChangeRef = useRef(onMentionHintVisibilityChange);
  onMentionHintVisibilityChangeRef.current = onMentionHintVisibilityChange;
  const showMentionHintRef = useRef(false);
  const programmaticSyncRef = useRef(false);
  const lastProgrammaticTextRef = useRef<string | null>(null);

  const applyProgrammaticText = useCallback(
    (next: string) => {
      draftsRef.current[draftKeyRef.current] = next;
      const node = effectiveTextareaRef.current;
      const willChange = Boolean(node && !node.isDestroyed && node.plainText !== next);
      if (willChange) {
        lastProgrammaticTextRef.current = next;
      }
      programmaticSyncRef.current = true;
      try {
        syncTextareaValue(node, next);
      } finally {
        programmaticSyncRef.current = false;
      }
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
      onUserDraftEditRef.current?.(draftKeyRef.current, next);
      applyProgrammaticText(next);
    },
    [effectiveTextareaRef, draftsRef, applyProgrammaticText],
  );

  const applyPrependedPrefix = useCallback(
    (prefix: string) => {
      if (!prefix) return;
      const node = effectiveTextareaRef.current;
      const live =
        node && !node.isDestroyed ? node.plainText : (draftsRef.current[draftKeyRef.current] ?? "");
      const prevOffset = node && !node.isDestroyed ? node.cursorOffset : live.length;
      const next = `${prefix}${live}`;
      const targetOffset = Math.min(next.length, prevOffset + prefix.length);
      draftsRef.current[draftKeyRef.current] = next;
      const willChange = Boolean(node && !node.isDestroyed && node.plainText !== next);
      if (willChange) {
        lastProgrammaticTextRef.current = next;
      }
      programmaticSyncRef.current = true;
      try {
        if (node && !node.isDestroyed) {
          if (node.plainText !== next) {
            node.setText(next);
          }
          node.cursorOffset = targetOffset;
        }
      } finally {
        programmaticSyncRef.current = false;
      }
      caretsFor(draftsRef).set(draftKeyRef.current, targetOffset);
      setDerivedText(next);
      setCompletionIndex(0);
    },
    [draftsRef, effectiveTextareaRef],
  );

  // Expose imperative handle for WorkspaceApp (clear on submit, restore on active-key failure, completion ↑/↓)
  useEffect(() => {
    if (!controlRef) return;
    controlRef.current = {
      setText: applyProgrammaticText,
      prependPrefix: applyPrependedPrefix,
      getText: () => {
        const node = effectiveTextareaRef.current;
        if (node && !node.isDestroyed) return node.plainText;
        return draftsRef.current[draftKeyRef.current] ?? "";
      },
      hasCompletions: () => completionsRef.current.length > 0,
      hasVisibleMentionHint: () => showMentionHintRef.current,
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
  }, [controlRef, applyProgrammaticText, applyPrependedPrefix, effectiveTextareaRef, draftsRef, pickCompletion]);

  const handleContentChange = useCallback(
    (next: string) => {
      draftsRef.current[draftKeyRef.current] = next;
      if (programmaticSyncRef.current) {
        if (lastProgrammaticTextRef.current === next) {
          lastProgrammaticTextRef.current = null;
        }
      } else if (lastProgrammaticTextRef.current !== null && next === lastProgrammaticTextRef.current) {
        // Consume the delayed async `onContentChange` emitted by OpenTUI after programmatic `setText`.
        lastProgrammaticTextRef.current = null;
      } else {
        lastProgrammaticTextRef.current = null;
        onUserDraftEditRef.current?.(draftKeyRef.current, next);
      }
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
  const labelRoom = innerW - 2;
  const labelColor =
    audience.tone === "warn"
      ? T.warn
      : audience.tone === "focus"
        ? T.focus
        : focused
          ? T.ink
          : T.dim;

  const [totalVisualLines, setTotalVisualLines] = useState(1);
  useEffect(() => {
    const node = effectiveTextareaRef.current;
    if (!node || node.isDestroyed) return;
    const measured =
      node.editorView.measureForDimensions(editorWidth, clampedMaxLines)?.lineCount ??
      node.virtualLineCount;
    const next = Math.max(1, measured || 1);
    setTotalVisualLines((prev) => (prev === next ? prev : next));
  }, [derivedText, editorWidth, clampedMaxLines, draftKey, effectiveTextareaRef]);
  const lineCount = Math.min(clampedMaxLines, totalVisualLines);
  const overflowBadge = !sending && totalVisualLines > clampedMaxLines ? `↑↓ ${totalVisualLines}L` : null;
  const edgeRail = Array.from({ length: lineCount }, () => "▎ ").join("\n");
  const bg = focused ? T.elevated : T.pane;
  const edgeColor = focused ? T.focus : T.border;

  // Two-tone keyboard-only mention hint on the right side of the existing header row (zero extra rows).
  const mentionHintLabel =
    focused && mentionHint && !sending && completions.length === 0
      ? innerW < 52
        ? mentionHint.kind === "all"
          ? " @all"
          : ` @${mentionHint.targetName}`
        : mentionHint.kind === "all"
          ? mentionHint.memberCount
            ? ` add @all · ${mentionHint.memberCount}`
            : " add @all"
          : ` add @${mentionHint.targetName}`
      : null;
  const mentionHintWidth = mentionHintLabel ? displayWidth("tab") + displayWidth(mentionHintLabel) : 0;
  const overflowBadgeWidth = overflowBadge ? displayWidth(overflowBadge) : 0;
  const combinedRightWidth =
    mentionHintLabel && overflowBadge
      ? overflowBadgeWidth + 2 + mentionHintWidth
      : mentionHintLabel
        ? mentionHintWidth
        : overflowBadgeWidth;
  // Require enough room for the left '→ who' audience label so neither side collides or wraps.
  const minLeftAudienceWidth = Math.min(28, Math.max(16, Math.floor(labelRoom * 0.35)));
  const showMentionHint = Boolean(
    mentionHintLabel && labelRoom - combinedRightWidth - 2 >= minLeftAudienceWidth,
  );
  showMentionHintRef.current = showMentionHint;
  useEffect(() => {
    onMentionHintVisibilityChangeRef.current?.(showMentionHint, mentionHint ?? null);
  }, [showMentionHint, mentionHint]);
  const rightReserve = sending
    ? 12
    : showMentionHint
      ? combinedRightWidth + 2
      : overflowBadge
        ? overflowBadgeWidth + 3
        : 0;
  // Pick the longest audience label that fits the remaining left-side room in full (no mid-word clipping).
  const effectiveLabelRoom = Math.max(16, labelRoom - rightReserve);
  const labelText =
    innerW < 62
      ? audience.compactLabel
      : displayWidth(audience.label) <= effectiveLabelRoom
        ? audience.label
        : audience.mediumLabel && displayWidth(audience.mediumLabel) <= effectiveLabelRoom
          ? audience.mediumLabel
          : displayWidth(audience.compactLabel) <= effectiveLabelRoom
            ? audience.compactLabel
            : audience.label;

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
          <text wrapMode="none">
            <span fg={edgeColor}>▎ </span>
            <span fg={labelColor}>
              {truncateToWidth(labelText, Math.max(16, labelRoom - rightReserve))}
            </span>
          </text>
          {sending ? (
            <text fg={T.muted} wrapMode="none">sending…</text>
          ) : showMentionHint && mentionHintLabel ? (
            <text wrapMode="none">
              {overflowBadge ? <span fg={T.muted}>{overflowBadge}  </span> : null}
              <span fg={T.focus}>tab</span>
              <span fg={T.dim}>{mentionHintLabel}</span>
            </text>
          ) : overflowBadge ? (
            <text fg={T.muted} wrapMode="none">{overflowBadge}</text>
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
            flexBasis={0}
            minWidth={0}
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
