import React, { useLayoutEffect, useRef, useState } from "react";
import { completeMention, mentionAtCaret, type CommentMention } from "./comment-mentions.js";

type Field = HTMLInputElement | HTMLTextAreaElement;

interface CommentMentionInputProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  mentions: CommentMention[];
  commentRef?: React.RefObject<HTMLTextAreaElement | null>;
}

export function CommentMentionInput({
  id, value, onChange, mentions, commentRef,
}: CommentMentionInputProps): React.ReactElement {
  const replyRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const restoreCaret = useRef<number | null>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [index, setIndex] = useState(0);
  const range = caret === null ? null : mentionAtCaret(value, caret);
  const query = range?.query.toLowerCase();
  const options = query === undefined ? [] : mentions.filter(({ token, handle }) =>
    token.slice(1).toLowerCase().includes(query) || handle.toLowerCase().includes(query),
  );
  const active = Math.min(index, options.length - 1);
  const open = !dismissed && active >= 0;
  const listId = id + "-mentions";

  useLayoutEffect(() => {
    const pos = restoreCaret.current;
    if (pos === null) return;
    restoreCaret.current = null;
    const field = (commentRef ?? replyRef).current;
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(pos, pos);
  }, [value, caret, dismissed, commentRef]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const option = list?.children[active];
    if (!list || !option) return;
    const bounds = list.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
    else if (row.top < bounds.top) list.scrollTop -= bounds.top - row.top;
  }, [active, open]);

  function trackCaret(field: Field) {
    const next = field.selectionStart === field.selectionEnd ? field.selectionStart : null;
    if (next !== caret) {
      setCaret(next);
      setDismissed(false);
      setIndex(0);
    }
  }

  function accept(mention: CommentMention) {
    if (!range) return;
    const next = completeMention(value, range, mention.token);
    restoreCaret.current = next.caret;
    setCaret(next.caret);
    setDismissed(true);
    onChange(next.value);
  }

  function onKeyDown(event: React.KeyboardEvent<Field>) {
    if (active < 0 || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
        event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    switch (event.key) {
      case "ArrowDown":
        setIndex(open ? (active + 1) % options.length : 0);
        setDismissed(false);
        break;
      case "ArrowUp":
        setIndex(open ? (active + options.length - 1) % options.length : options.length - 1);
        setDismissed(false);
        break;
      case "Enter":
      case "Tab":
        if (!open) return;
        accept(options[active]!);
        break;
      case "Escape":
        if (!open) return;
        setDismissed(true);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  const fieldProps = {
    id,
    role: "combobox",
    "aria-label": commentRef ? "New comment" : "Reply to comment",
    "aria-expanded": open,
    "aria-autocomplete": "list" as const,
    "aria-controls": open ? listId : undefined,
    "aria-activedescendant": open ? listId + "-" + active : undefined,
    value,
    onChange: (event: React.ChangeEvent<Field>) => {
      setIndex(0);
      setDismissed(false);
      trackCaret(event.currentTarget);
      onChange(event.currentTarget.value);
    },
    onFocus: (event: React.FocusEvent<Field>) => trackCaret(event.currentTarget),
    onSelect: (event: React.SyntheticEvent<Field>) => {
      if (document.activeElement === event.currentTarget) trackCaret(event.currentTarget);
    },
    onBlur: () => {
      setCaret(null);
      setDismissed(false);
      setIndex(0);
    },
    onKeyDown,
  };

  return (
    <div className="lp-mention-field">
      {commentRef ? (
        <textarea {...fieldProps} ref={commentRef} className="lp-textarea" placeholder="Add a comment…" />
      ) : (
        <input {...fieldProps} ref={replyRef} type="text" className="lp-input" placeholder="Reply…" />
      )}
      {open && (
        <div id={listId} ref={listRef} role="listbox" aria-label="Mention a page member" className="lp-mention-list">
          {options.map((mention, i) => (
            <button
              key={mention.token}
              id={listId + "-" + i}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              onPointerMove={() => setIndex(i)}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => accept(mention)}
            >
              {mention.token}
              {mention.handle.toLowerCase() !== mention.token.replace(/^@(?:hq2\/)?/i, "").toLowerCase() && (
                <span className="lp-muted"> · {mention.handle}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
