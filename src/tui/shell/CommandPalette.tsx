import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useMemo, useRef, useState } from "react";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { Backdrop } from "../ui/ModalOverlay.js";
import { fuzzyFilter } from "./fuzzy.js";

/** Palette sections, rendered in this order. */
export type CommandPaletteSection = "Actions" | "Agents" | "Teams" | "Threads" | "Board";

/** One palette entry. Built declaratively in `App` so it stays in sync with the real shortcuts. */
export interface CommandPaletteItem {
  id: string;
  title: string;
  section: CommandPaletteSection;
  /** Direct shortcut, shown right-aligned (e.g. `n`, `ctrl+]`). */
  shortcut?: string;
  /** Muted secondary text (status, member count…), shown right-aligned when there is no shortcut. */
  detail?: string;
  /** Extra words matched by the fuzzy filter but not displayed. */
  keywords?: string;
  run: () => void;
}

export interface CommandPaletteProps {
  commands: readonly CommandPaletteItem[];
  columns: number;
  rows: number;
  onClose: () => void;
  /** Run a command (the host closes the palette first). */
  onRun: (command: CommandPaletteItem) => void;
}

// Teams and agents first: Ctrl+K is mostly used to go somewhere. Threads can be many, so they come after the
// actions until something is typed (then the best hit decides).
const SECTION_ORDER: readonly CommandPaletteSection[] = ["Teams", "Agents", "Actions", "Threads", "Board"];

/** Pure: filter + order palette commands for `query` (sections grouped; fuzzy rank inside each). */
export function filterPaletteCommands(
  commands: readonly CommandPaletteItem[],
  query: string,
): CommandPaletteItem[] {
  const ranked = fuzzyFilter(commands, query, (c) => `${c.title} ${c.keywords ?? ""}`.trim());
  if (!query.trim()) {
    return SECTION_ORDER.flatMap((sec) => ranked.filter((c) => c.section === sec));
  }
  // With a query, sections are ordered by their best hit so the top match is always first.
  const sections: CommandPaletteSection[] = [];
  for (const c of ranked) if (!sections.includes(c.section)) sections.push(c.section);
  return sections.flatMap((sec) => ranked.filter((c) => c.section === sec));
}

type PaletteLine =
  | { kind: "section"; label: CommandPaletteSection }
  | { kind: "item"; item: CommandPaletteItem; index: number };

/**
 * Centred command palette overlay: single-line fuzzy input, sectioned results
 * (`↑`/`↓` move, `Enter` runs, `Esc` closes). Owns the keyboard while open (the App handler
 * explicitly ignores keys while `paletteOpen`).
 */
export function CommandPalette({ commands, columns, rows, onClose, onRun }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const queryRef = useRef("");
  const [selected, setSelected] = useState(0);
  const selectedRef = useRef(0);
  const inputRef = useRef<InputRenderable | null>(null);

  const results = useMemo(() => filterPaletteCommands(commands, query), [commands, query]);
  const resultsRef = useRef(results);
  resultsRef.current = results;
  const clampedSelected = Math.max(0, Math.min(results.length - 1, selected));

  const updateQuery = (next: string) => {
    queryRef.current = next;
    setQuery(next);
    selectedRef.current = 0;
    setSelected(0);
  };
  const move = (delta: number) => {
    const n = resultsRef.current.length;
    if (n === 0) return;
    const cur = Math.max(0, Math.min(n - 1, selectedRef.current));
    const next = (cur + delta + n) % n;
    selectedRef.current = next;
    setSelected(next);
  };

  useKeyboard((key) => {
    if (key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "o" || key.name === "k"))) {
      key.preventDefault();
      key.stopPropagation();
      onClose();
      return;
    }
    if (key.name === "up" || (key.ctrl && key.name === "p")) {
      key.preventDefault();
      key.stopPropagation();
      move(-1);
      return;
    }
    if (key.name === "down" || (key.ctrl && key.name === "n") || key.name === "tab") {
      key.preventDefault();
      key.stopPropagation();
      move(key.shift ? -1 : 1);
      return;
    }
    if (key.name === "return" || key.name === "kpenter") {
      key.preventDefault();
      key.stopPropagation();
      const list = resultsRef.current;
      const chosen = list[Math.max(0, Math.min(list.length - 1, selectedRef.current))];
      if (chosen) onRun(chosen);
      return;
    }
    // Same-tick fallback before the native <input> has taken focus.
    if (!inputRef.current?.focused) {
      if (key.name === "backspace") {
        updateQuery(queryRef.current.slice(0, -1));
      } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta && key.sequence >= " ") {
        updateQuery(`${queryRef.current}${key.sequence}`);
      }
    }
  });

  const width = Math.max(30, Math.min(76, columns - 4));
  const innerW = width - 4;
  const listRows = Math.max(3, Math.min(16, rows - 8));

  // Lines with section labels; keep the selected item inside the visible window.
  const lines: PaletteLine[] = [];
  results.forEach((item, index) => {
    const prev = results[index - 1];
    if (!prev || prev.section !== item.section) lines.push({ kind: "section", label: item.section });
    lines.push({ kind: "item", item, index });
  });
  const selectedLine = lines.findIndex((l) => l.kind === "item" && l.index === clampedSelected);
  const maxOffset = Math.max(0, lines.length - listRows);
  const offset = Math.max(0, Math.min(maxOffset, selectedLine - listRows + 2));
  const visible = lines.slice(offset, offset + listRows);

  return (
    <Backdrop zIndex={150}>
      <box
        border
        borderStyle="rounded"
        borderColor={T.focus}
        title=" Commands "
        titleColor={T.ink}
        titleAlignment="left"
        bottomTitle={` ${results.length} · ↑↓ move · enter run · esc close `}
        bottomTitleAlignment="right"
        backgroundColor={T.elevated}
        width={width}
        maxWidth="100%"
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
        flexShrink={0}
      >
        <box flexDirection="row" height={1} flexShrink={0}>
          <text fg={T.focus} wrapMode="none" height={1}>
            {"› "}
          </text>
          <SingleLineInput
            value={query}
            onChange={updateQuery}
            focused
            placeholder="Type a command, agent, team or #channel…"
            accentColor={T.focus}
            backgroundColor={T.elevated}
            focusedBackgroundColor={T.elevated}
            inputRef={inputRef}
          />
        </box>
        <box height={1} flexShrink={0} border={["top"]} borderColor={T.border} />
        <box flexDirection="column" height={listRows} flexShrink={0}>
          {visible.length === 0 ? (
            <text fg={T.muted} wrapMode="none" height={1}>
              {truncateToWidth(`No matches for "${query}"`, innerW)}
            </text>
          ) : (
            visible.map((line) => {
              if (line.kind === "section") {
                return (
                  <text key={`sec:${line.label}`} fg={T.dim} wrapMode="none" height={1}>
                    <b>{line.label.toUpperCase()}</b>
                  </text>
                );
              }
              const isSel = line.index === clampedSelected;
              const right = line.item.shortcut ?? line.item.detail ?? "";
              const rightW = right ? displayWidth(right) + 1 : 0;
              const title = truncateToWidth(line.item.title, Math.max(4, innerW - 2 - rightW));
              return (
                <box
                  key={line.item.id}
                  flexDirection="row"
                  justifyContent="space-between"
                  height={1}
                  backgroundColor={isSel ? T.selection : T.elevated}
                >
                  <text wrapMode="none" height={1}>
                    <span fg={isSel ? T.focus : T.faint}>{isSel ? "▌ " : "  "}</span>
                    <span fg={isSel ? T.ink : T.dim}>{title}</span>
                  </text>
                  {right ? (
                    <text wrapMode="none" height={1} fg={line.item.shortcut ? T.focus : T.muted}>
                      {`${right} `}
                    </text>
                  ) : null}
                </box>
              );
            })
          )}
        </box>
      </box>
    </Backdrop>
  );
}
