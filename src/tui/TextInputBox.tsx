import {
  defaultTextareaKeyBindings,
  type InputRenderable,
  type KeyBinding,
  type PasteEvent,
  type TextareaRenderable,
} from "@opentui/core";
import { useEffect, useRef, type MutableRefObject } from "react";
import { decodePasteEventText } from "./clipboard.js";
import { T } from "./tokens.js";

/**
 * Multi-line composer keybindings: inherits OpenTUI's full iTerm2/macOS/Emacs
 * binding set (arrow navigation, Option+Left/Right & Alt+b/f word jump,
 * Option+Backspace & Ctrl+W word delete, Ctrl+A/E line home/end, Ctrl+U/K line
 * kill, Cmd+Left/Right, Home/End, Delete, Ctrl+D, Undo/Redo, Shift selection)
 * and maps Shift+Enter, Option+Enter, and Ctrl+J to insert a newline at the cursor.
 *
 * Plain Enter is intercepted by the enclosing keyboard handler via
 * `key.preventDefault()` to submit messages.
 */
export const COMPOSER_KEY_BINDINGS: KeyBinding[] = [
  ...defaultTextareaKeyBindings.filter(
    (b) =>
      !(b.action === "submit" && (b.name === "return" || b.name === "kpenter")) &&
      !(b.name === "k" && b.ctrl === true),
  ),
  { name: "return", shift: true, action: "newline" },
  { name: "kpenter", shift: true, action: "newline" },
  { name: "return", meta: true, action: "newline" },
  { name: "kpenter", meta: true, action: "newline" },
  { name: "j", ctrl: true, action: "newline" },
];

/**
 * Returns true if the cursor in a TextareaRenderable or InputRenderable is
 * already at the end of its current logical line (or if the buffer is empty
 * or ref is unavailable). Used so `Ctrl+E` jumps to end-of-line when mid-line
 * (iTerm2/Emacs behavior) and triggers `$EDITOR` when already at EOL.
 */
export function isCursorAtEndOfLine(
  ref: TextareaRenderable | InputRenderable | null | undefined,
): boolean {
  if (!ref || ref.isDestroyed) return true;
  const text = ref.plainText;
  if (text.length === 0) return true;
  const cursor = ref.logicalCursor;
  const lines = text.split("\n");
  const currentLine = lines[cursor.row] ?? "";
  return cursor.col >= currentLine.length;
}

/**
 * Returns true if pressing Up inside the composer should move the cursor up a
 * line inside the textarea rather than scrolling the conversation / navigating a list.
 */
export function canMoveCursorUpInTextarea(
  ref: TextareaRenderable | null | undefined,
): boolean {
  if (!ref || ref.isDestroyed) return false;
  if (ref.virtualLineCount <= 1 && ref.lineCount <= 1) return false;
  return ref.visualCursor.visualRow > 0 || ref.logicalCursor.row > 0;
}

/**
 * Returns true if pressing Down inside the composer should move the cursor down a
 * line inside the textarea rather than scrolling the conversation / navigating a list.
 */
export function canMoveCursorDownInTextarea(
  ref: TextareaRenderable | null | undefined,
): boolean {
  if (!ref || ref.isDestroyed) return false;
  const totalVisual = Math.max(ref.virtualLineCount, ref.lineCount);
  if (totalVisual <= 1) return false;
  return ref.visualCursor.visualRow < totalVisual - 1;
}

/**
 * Inserts text at the current cursor position of a TextareaRenderable or
 * InputRenderable if mounted; returns true if inserted via native renderable.
 */
export function insertTextAtCursor(
  ref: TextareaRenderable | InputRenderable | null | undefined,
  text: string,
): boolean {
  if (!ref || ref.isDestroyed || !text) return false;
  ref.insertText(text);
  return true;
}

/**
 * Per-renderable FIFO queue of values already emitted by native edits or
 * synchronous `syncTextareaValue()` calls. Prevents lagging React renders from
 * overwriting newer keystrokes with stale `props.value` echoes.
 */
const textareaEmittedQueues = new WeakMap<TextareaRenderable, string[]>();
const EMITTED_QUEUE_MAX = 512;

function pushEmittedValue(queue: string[], value: string): void {
  if (queue[queue.length - 1] !== value) {
    queue.push(value);
    if (queue.length > EMITTED_QUEUE_MAX) {
      queue.splice(0, queue.length - EMITTED_QUEUE_MAX);
    }
  }
}

/**
 * Synchronously updates a TextareaRenderable's buffer if it differs from `value`
 * and moves the cursor to the end. Useful for programmatic resets/completions
 * (e.g. clearing after Enter) before the next keystroke arrives.
 */
export function syncTextareaValue(
  ref: TextareaRenderable | null | undefined,
  value: string,
): void {
  if (!ref || ref.isDestroyed) return;
  const q = textareaEmittedQueues.get(ref);
  if (q) pushEmittedValue(q, value);
  if (ref.plainText !== value) {
    ref.setText(value);
    ref.gotoBufferEnd();
  }
}

/**
 * Synchronously updates an InputRenderable's value if it differs from `value`.
 */
export function syncInputValue(
  ref: InputRenderable | null | undefined,
  value: string,
): void {
  if (!ref || ref.isDestroyed) return;
  if (ref.value !== value) {
    ref.value = value;
  }
}

export interface ComposerTextareaProps {
  value: string;
  onChange: (next: string) => void;
  focused: boolean;
  height: number;
  /** Explicit external identity (e.g. draft destination key). Changing it forces an authoritative buffer sync. */
  syncKey?: string | number;
  placeholder?: string;
  accentColor?: string;
  backgroundColor?: string;
  focusedBackgroundColor?: string;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
}

/**
 * Multi-line terminal composer backed by OpenTUI's native `<textarea>`
 * (`TextareaRenderable`). Provides full cursor navigation, word jumping,
 * word/line kill, undo/redo, selection, and native bracketed paste while
 * staying synchronized with React draft state across tab/agent switches
 * without ever letting stale React renders overwrite faster native typing.
 */
export function ComposerTextarea(props: ComposerTextareaProps) {
  const internalRef = useRef<TextareaRenderable | null>(null);
  const syncingRef = useRef(false);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const lastSyncKeyRef = useRef<string | number | undefined>(props.syncKey);
  const emittedQueueRef = useRef<string[]>([props.value]);

  const setRef = (node: TextareaRenderable | null) => {
    internalRef.current = node;
    if (node) {
      textareaEmittedQueues.set(node, emittedQueueRef.current);
    }
    if (props.textareaRef) {
      props.textareaRef.current = node;
    }
  };

  // Sync external state changes (draft switch, clear after send, autocomplete
  // completion, queue pop, $EDITOR return) into the native edit buffer without
  // disturbing cursor position or clobbering newer native keystrokes during fast typing.
  useEffect(() => {
    const node = internalRef.current;
    if (!node || node.isDestroyed) return;

    const syncKeyChanged = props.syncKey !== lastSyncKeyRef.current;
    lastSyncKeyRef.current = props.syncKey;
    const q = emittedQueueRef.current;

    if (syncKeyChanged) {
      q.length = 0;
      q.push(props.value);
      if (node.plainText !== props.value) {
        syncingRef.current = true;
        try {
          node.setText(props.value);
          node.gotoBufferEnd();
        } finally {
          syncingRef.current = false;
        }
      }
      return;
    }

    if (node.plainText === props.value) {
      const lastIdx = q.lastIndexOf(props.value);
      if (lastIdx >= 0) {
        q.splice(0, lastIdx + 1);
      }
      return;
    }

    // If props.value is an older echo of text we already emitted from native edits
    // (or synchronous clear/sync), consume up to that echo and NEVER overwrite newer text!
    const echoIdx = q.indexOf(props.value);
    if (echoIdx >= 0) {
      q.splice(0, echoIdx + 1);
      return;
    }

    // Genuine external update without syncKey change
    q.length = 0;
    q.push(props.value);
    syncingRef.current = true;
    try {
      node.setText(props.value);
      node.gotoBufferEnd();
    } finally {
      syncingRef.current = false;
    }
  }, [props.value, props.syncKey]);

  const unfocusedBg = props.backgroundColor ?? T.pane;
  const focusedBg = props.focusedBackgroundColor ?? T.elevated;
  const cursorColor = props.accentColor ?? T.focus;

  return (
    <textarea
      ref={setRef}
      initialValue={props.value}
      focused={props.focused}
      showCursor={props.focused}
      height={props.height}
      flexGrow={1}
      wrapMode="word"
      keyBindings={COMPOSER_KEY_BINDINGS}
      placeholder={props.placeholder ?? ""}
      placeholderColor={T.muted}
      backgroundColor={unfocusedBg}
      focusedBackgroundColor={focusedBg}
      textColor={T.dim}
      focusedTextColor={T.ink}
      cursorColor={cursorColor}
      selectionBg={T.selection}
      selectionFg={T.ink}
      onContentChange={() => {
        if (syncingRef.current) return;
        const node = internalRef.current;
        if (!node || node.isDestroyed) return;
        const next = node.plainText;
        pushEmittedValue(emittedQueueRef.current, next);
        onChangeRef.current(next);
      }}
    />
  );
}

export interface SingleLineInputProps {
  value: string;
  onChange: (next: string) => void;
  focused: boolean;
  placeholder?: string;
  accentColor?: string;
  backgroundColor?: string;
  focusedBackgroundColor?: string;
  textColor?: string;
  focusedTextColor?: string;
  maxLength?: number;
  width?: number | `${number}%` | "auto";
  sanitize?: (raw: string) => string;
  inputRef?: MutableRefObject<InputRenderable | null>;
}

/**
 * Single-line terminal text input backed by OpenTUI's native `<input>`
 * (`InputRenderable`). Inherits full `TextareaRenderable` iTerm2/Emacs
 * editing (arrows, Option+Left/Right, Alt+b/f, Option+Backspace, Ctrl+W/U/K/A/E,
 * Delete, Undo/Redo, bracketed paste).
 */
export function SingleLineInput(props: SingleLineInputProps) {
  const internalRef = useRef<InputRenderable | null>(null);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const sanitizeRef = useRef(props.sanitize);
  sanitizeRef.current = props.sanitize;
  const emittedQueueRef = useRef<string[]>([props.value]);

  const setRef = (node: InputRenderable | null) => {
    internalRef.current = node;
    if (props.inputRef) {
      props.inputRef.current = node;
    }
  };

  // Keep native InputRenderable value synchronized on external updates
  // without letting lagging React echoes overwrite faster native typing.
  useEffect(() => {
    const node = internalRef.current;
    if (!node || node.isDestroyed) return;
    const q = emittedQueueRef.current;
    if (node.value === props.value) {
      const lastIdx = q.lastIndexOf(props.value);
      if (lastIdx >= 0) q.splice(0, lastIdx + 1);
      return;
    }
    const echoIdx = q.indexOf(props.value);
    if (echoIdx >= 0) {
      q.splice(0, echoIdx + 1);
      return;
    }
    q.length = 0;
    q.push(props.value);
    node.value = props.value;
  }, [props.value]);

  const unfocusedBg = props.backgroundColor ?? T.elevated;
  const focusedBg = props.focusedBackgroundColor ?? T.selection;
  const cursorColor = props.accentColor ?? T.focus;

  return (
    <input
      ref={setRef}
      value={props.value}
      focused={props.focused}
      showCursor={props.focused}
      flexGrow={props.width === undefined ? 1 : undefined}
      width={props.width}
      maxLength={props.maxLength ?? 2000}
      placeholder={props.placeholder ?? ""}
      placeholderColor={T.muted}
      backgroundColor={unfocusedBg}
      focusedBackgroundColor={focusedBg}
      textColor={props.textColor ?? T.dim}
      focusedTextColor={props.focusedTextColor ?? T.ink}
      cursorColor={cursorColor}
      selectionBg={T.selection}
      selectionFg={T.ink}
      onPaste={(event: PasteEvent) => {
        event.preventDefault();
        const clean = decodePasteEventText(event, { singleLine: true });
        if (!clean) return;
        const finalChunk = sanitizeRef.current ? sanitizeRef.current(clean) : clean;
        if (finalChunk && internalRef.current && !internalRef.current.isDestroyed) {
          internalRef.current.insertText(finalChunk);
        }
      }}
      onInput={(raw) => {
        const next = sanitizeRef.current ? sanitizeRef.current(raw) : raw;
        if (next !== raw && internalRef.current && !internalRef.current.isDestroyed) {
          internalRef.current.value = next;
        }
        pushEmittedValue(emittedQueueRef.current, next);
        onChangeRef.current(next);
      }}
    />
  );
}
