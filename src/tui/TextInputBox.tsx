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
 * Multi-line composer keybindings (legacy callers that intercept Enter via `useKeyboard`):
 * inherits OpenTUI's full iTerm2/macOS/Emacs binding set and maps Shift+Enter, Option+Enter,
 * and Ctrl+J to insert a newline at the cursor. Plain Enter is excluded so the enclosing
 * keyboard handler submits.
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
 * Native-submit multi-line composer keybindings (OpenCode pattern):
 * plain Enter / KP-Enter triggers OpenTUI's native `"submit"` action (`onSubmit`),
 * while Shift+Enter / Option+Enter / Ctrl+J insert a newline and Ctrl+K stays free
 * for the global Quick Switcher.
 */
export const COMPOSER_SUBMIT_KEY_BINDINGS: KeyBinding[] = [
  ...COMPOSER_KEY_BINDINGS.filter(
    (b) => !(b.action === "newline" && (b.name === "return" || b.name === "kpenter") && !b.shift && !b.meta && !b.ctrl),
  ),
  { name: "return", action: "submit" },
  { name: "kpenter", action: "submit" },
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
 * Deliberately writes `value` into a TextareaRenderable's native edit buffer
 * and moves the cursor to the end. Used ONLY for explicit external actions:
 * destination switch, clear after submit, autocomplete insertion, `$EDITOR`
 * return, or failed-send restore for the active destination.
 */
export function syncTextareaValue(
  ref: TextareaRenderable | null | undefined,
  value: string,
): void {
  if (!ref || ref.isDestroyed) return;
  if (ref.plainText !== value) {
    ref.setText(value);
    ref.gotoBufferEnd();
  }
}

/**
 * Deliberately writes `value` into an InputRenderable's native edit buffer.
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
  /** Initial buffer content on mount (and on `syncKey` change). Never re-applied during typing. */
  value: string;
  onChange: (next: string) => void;
  /** Native OpenTUI submit handler: reads `plainText` straight from the native editor on Enter. */
  onSubmit?: (plainText: string) => void;
  focused: boolean;
  height: number;
  flexBasis?: number;
  minWidth?: number;
  /** Destination identity (e.g. channel or thread draft key). Changing it loads that destination's draft. */
  syncKey?: string | number;
  placeholder?: string;
  accentColor?: string;
  backgroundColor?: string;
  focusedBackgroundColor?: string;
  textareaRef?: MutableRefObject<TextareaRenderable | null>;
}

/**
 * Uncontrolled multi-line terminal composer backed by OpenTUI's native `<textarea>`
 * (`TextareaRenderable`, OpenCode pattern). The native editor owns its text buffer:
 * React never writes stale `value` props back during typing. External edits happen
 * strictly on explicit `syncKey` transitions (destination switch) or deliberate
 * `syncTextareaValue()` calls (clear, completion insert, restore).
 */
export function ComposerTextarea(props: ComposerTextareaProps) {
  const internalRef = useRef<TextareaRenderable | null>(null);
  const syncingRef = useRef(false);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const onSubmitRef = useRef(props.onSubmit);
  onSubmitRef.current = props.onSubmit;
  const latestValueRef = useRef(props.value);
  latestValueRef.current = props.value;
  const initialValueRef = useRef(props.value);
  const lastSyncKeyRef = useRef<string | number | undefined>(props.syncKey);

  const setRef = (node: TextareaRenderable | null) => {
    internalRef.current = node;
    if (props.textareaRef) {
      props.textareaRef.current = node;
    }
  };

  // Deliberate destination switch ONLY — never runs on ordinary typing edits!
  useEffect(() => {
    if (props.syncKey === lastSyncKeyRef.current) return;
    lastSyncKeyRef.current = props.syncKey;
    const node = internalRef.current;
    if (!node || node.isDestroyed) return;
    const nextText = latestValueRef.current;
    if (node.plainText !== nextText) {
      syncingRef.current = true;
      try {
        node.setText(nextText);
        node.gotoBufferEnd();
      } finally {
        syncingRef.current = false;
      }
    }
  }, [props.syncKey]);

  const unfocusedBg = props.backgroundColor ?? T.pane;
  const focusedBg = props.focusedBackgroundColor ?? T.elevated;
  const cursorColor = props.accentColor ?? T.focus;

  return (
    <textarea
      ref={setRef}
      initialValue={initialValueRef.current}
      focused={props.focused}
      showCursor={props.focused}
      height={props.height}
      flexGrow={1}
      flexBasis={props.flexBasis}
      minWidth={props.minWidth}
      wrapMode="word"
      keyBindings={props.onSubmit ? COMPOSER_SUBMIT_KEY_BINDINGS : COMPOSER_KEY_BINDINGS}
      placeholder={props.placeholder ?? ""}
      placeholderColor={T.muted}
      backgroundColor={unfocusedBg}
      focusedBackgroundColor={focusedBg}
      textColor={T.dim}
      focusedTextColor={T.ink}
      cursorColor={cursorColor}
      selectionBg={T.selection}
      selectionFg={T.ink}
      onSubmit={
        props.onSubmit
          ? () => {
              const node = internalRef.current;
              if (!node || node.isDestroyed) return;
              onSubmitRef.current?.(node.plainText);
            }
          : undefined
      }
      onContentChange={() => {
        if (syncingRef.current) return;
        const node = internalRef.current;
        if (!node || node.isDestroyed) return;
        onChangeRef.current(node.plainText);
      }}
    />
  );
}

export interface SingleLineInputProps {
  value: string;
  onChange: (next: string) => void;
  focused: boolean;
  syncKey?: string | number;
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
 * (`InputRenderable`). Native input owns its buffer during typing; explicit
 * resets/clears update it imperatively without lagging React echoes overwriting edits.
 */
export function SingleLineInput(props: SingleLineInputProps) {
  const internalRef = useRef<InputRenderable | null>(null);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const sanitizeRef = useRef(props.sanitize);
  sanitizeRef.current = props.sanitize;
  const initialValueRef = useRef(props.value);
  const lastSyncKeyRef = useRef<string | number | undefined>(props.syncKey);
  const lastEmittedRef = useRef<string>(props.value);

  const setRef = (node: InputRenderable | null) => {
    internalRef.current = node;
    if (props.inputRef) {
      props.inputRef.current = node;
    }
  };

  // Deliberate external update (syncKey change, unfocused programmatic fill, or explicit clear)
  useEffect(() => {
    const node = internalRef.current;
    if (!node || node.isDestroyed) return;
    if (props.syncKey !== lastSyncKeyRef.current) {
      lastSyncKeyRef.current = props.syncKey;
      lastEmittedRef.current = props.value;
      if (node.value !== props.value) node.value = props.value;
      return;
    }
    if (!props.focused) {
      lastEmittedRef.current = props.value;
      if (node.value !== props.value) node.value = props.value;
      return;
    }
    // While focused, only honor explicit external clears to "" so lagging renders never overwrite typing
    if (props.value === "" && lastEmittedRef.current !== "" && node.value !== "") {
      lastEmittedRef.current = "";
      node.value = "";
    }
  }, [props.value, props.syncKey, props.focused]);

  const unfocusedBg = props.backgroundColor ?? T.elevated;
  const focusedBg = props.focusedBackgroundColor ?? T.selection;
  const cursorColor = props.accentColor ?? T.focus;

  return (
    <input
      ref={setRef}
      value={initialValueRef.current}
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
        lastEmittedRef.current = next;
        onChangeRef.current(next);
      }}
    />
  );
}
