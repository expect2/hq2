import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ExternalSessionCandidate,
  ImportSessionParams,
  Team,
} from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { Scrollbar } from "../ui/Feedback.js";
import {
  BusyLabel,
  DIALOG_CHROME_COLS,
  DIALOG_CHROME_ROWS,
  DialogFooter,
  DialogFrame,
  dialogWidth,
  ErrorLine,
  ListRow,
} from "./dialog.js";

export interface ImportSessionModalProps {
  teams: Team[];
  initialTeamId?: string;
  loadCandidates(): Promise<ExternalSessionCandidate[]>;
  onImport(params: ImportSessionParams): Promise<void>;
  onClose(): void;
}

export function ImportSessionModal(props: ImportSessionModalProps) {
  const app = useApp();
  const { columns, rows } = useWindowSize();
  const [candidates, setCandidates] = useState<ExternalSessionCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [filterMode, setFilterMode] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [teamTargetIdx, setTeamTargetIdx] = useState(() =>
    props.initialTeamId ? props.teams.findIndex((t) => t.id === props.initialTeamId) : -1,
  ); // -1 = standalone
  const [forceFork, setForceFork] = useState(false);
  const [importing, setImporting] = useState(false);
  // Set synchronously when the import starts: two Enters in one input burst must not import twice.
  const importingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void props
      .loadCandidates()
      .then((list) => {
        if (!active) return;
        setCandidates(list);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const filtered = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (c) =>
        c.harness.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        c.cwd.toLowerCase().includes(q) ||
        c.sessionId.toLowerCase().includes(q) ||
        (c.title?.toLowerCase().includes(q) ?? false),
    );
  }, [candidates, filterQuery]);

  // Viewport: terminal minus backdrop margin (2), frame (2), destination row (2), filter row (2),
  // "more above/below" rows (2), footer (2) and an error line when present.
  const showFilterRow = filterMode || filterQuery.length > 0;
  const visibleRows = Math.max(
    3,
    Math.min(20, rows - 2 - DIALOG_CHROME_ROWS - 2 - (showFilterRow ? 2 : 0) - 2 - 2 - (error ? 3 : 0)),
  );
  const clampedIdx = Math.min(selectedIdx, Math.max(0, filtered.length - 1));

  // Keep scrollOffset synchronized so clampedIdx is ALWAYS inside [scrollOffset, scrollOffset + visibleRows - 1]
  const effectiveOffset = useMemo(() => {
    const maxOffset = Math.max(0, filtered.length - visibleRows);
    let next = Math.min(scrollOffset, maxOffset);
    if (clampedIdx < next) {
      next = clampedIdx;
    } else if (clampedIdx >= next + visibleRows) {
      next = clampedIdx - visibleRows + 1;
    }
    return Math.max(0, Math.min(next, maxOffset));
  }, [scrollOffset, clampedIdx, filtered.length, visibleRows]);

  useEffect(() => {
    if (effectiveOffset !== scrollOffset) {
      setScrollOffset(effectiveOffset);
    }
  }, [effectiveOffset, scrollOffset]);

  useEffect(() => {
    if (clampedIdx !== selectedIdx) {
      setSelectedIdx(clampedIdx);
    }
  }, [clampedIdx, selectedIdx]);

  const selected = filtered[clampedIdx];
  const targetTeam = teamTargetIdx >= 0 ? props.teams[teamTargetIdx] : undefined;

  const filterInputRef = useRef<InputRenderable | null>(null);

  const applyPaste = (raw: string) => {
    if (!filterMode) return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (!clean) return;
    if (!insertTextAtCursor(filterInputRef.current, clean)) {
      setFilterQuery((q) => `${q}${clean}`);
    }
    setSelectedIdx(0);
    setScrollOffset(0);
  };

  useTextPaste((raw) => {
    if (filterInputRef.current?.focused) return;
    applyPaste(raw);
  });

  useKeyboard((key) => {
    if (filterMode) {
      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPaste(clip);
        return;
      }
      if (key.name === "escape") {
        key.preventDefault();
        setFilterMode(false);
        setFilterQuery("");
        setSelectedIdx(0);
        setScrollOffset(0);
      } else if (key.name === "return") {
        key.preventDefault();
        setFilterMode(false);
      } else if (!filterInputRef.current?.focused) {
        if (key.name === "backspace") {
          setFilterQuery((q) => q.slice(0, -1));
          setSelectedIdx(0);
          setScrollOffset(0);
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          setFilterQuery((q) => `${q}${key.sequence}`);
          setSelectedIdx(0);
          setScrollOffset(0);
        }
      }
      return;
    }

    if (key.name === "escape") {
      if (filterQuery) {
        setFilterQuery("");
        setSelectedIdx(0);
        setScrollOffset(0);
      } else {
        props.onClose();
      }
      return;
    }
    if (key.sequence === "/") {
      setFilterMode(true);
      return;
    }
    if (key.name === "up" || key.sequence === "k") {
      setSelectedIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down" || key.sequence === "j") {
      setSelectedIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
      return;
    }
    if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
      setSelectedIdx((i) => Math.max(0, i - visibleRows));
      return;
    }
    if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
      setSelectedIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + visibleRows));
      return;
    }
    if (key.sequence === "g") {
      setSelectedIdx(0);
      return;
    }
    if (key.sequence === "G") {
      setSelectedIdx(Math.max(0, filtered.length - 1));
      return;
    }
    if (key.name === "tab") {
      if (props.teams.length > 0) {
        setTeamTargetIdx((idx) => (idx + 1 >= props.teams.length ? -1 : idx + 1));
      }
      return;
    }
    if (key.sequence === "f") {
      setForceFork((v) => !v);
      return;
    }
    if (key.name === "return" && selected && !importingRef.current) {
      importingRef.current = true;
      setImporting(true);
      setError(null);
      void props
        .onImport({
          harness: selected.harness,
          host: selected.host,
          sessionId: selected.sessionId,
          cwd: selected.cwd,
          title: selected.title,
          fork: forceFork || selected.isLiveElsewhere,
          intoTeamId: targetTeam?.id,
        })
        .then(() => props.onClose())
        .catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
          importingRef.current = false;
          setImporting(false);
        });
    }
  });

  const frameW = dialogWidth(columns, 110, 56);
  const innerW = frameW - DIALOG_CHROME_COLS;
  const rowW = Math.max(20, innerW - 2 - 2);
  const windowItems = filtered.slice(effectiveOffset, effectiveOffset + visibleRows);
  const hiddenAbove = effectiveOffset;
  const hiddenBelow = Math.max(0, filtered.length - (effectiveOffset + windowItems.length));
  const counter = filtered.length > 0 ? ` (${clampedIdx + 1}/${filtered.length})` : "";

  return (
    <DialogFrame title={`Import Existing Session${counter}`} width={frameW}>
      <box height={1} marginBottom={1} flexShrink={0}>
        <text wrapMode="none" height={1}>
          <span fg={T.dim}>Destination </span>
          <span fg={T.ink}>{truncateToWidth(targetTeam ? `Team ${targetTeam.name}` : "Standalone", Math.max(8, innerW - 40))}</span>
          <span fg={T.dim}>{"   Fork "}</span>
          <span fg={T.ink}>{forceFork ? "always" : "auto"}</span>
        </text>
      </box>

      {showFilterRow ? (
        <box flexDirection="row" marginBottom={1} height={1} flexShrink={0}>
          <text fg={filterMode ? T.focus : T.dim} width={2} height={1} wrapMode="none">
            {"/ "}
          </text>
          {filterMode ? (
            <SingleLineInput
              value={filterQuery}
              onChange={(next) => {
                setFilterQuery(next);
                setSelectedIdx(0);
                setScrollOffset(0);
              }}
              focused={filterMode}
              backgroundColor={T.pane}
              focusedBackgroundColor={T.pane}
              textColor={T.ink}
              focusedTextColor={T.ink}
              accentColor={T.focus}
              placeholder="filter sessions..."
              inputRef={filterInputRef}
            />
          ) : (
            <text fg={T.dim} height={1} wrapMode="none">
              {truncateToWidth(filterQuery, innerW - 2)}
            </text>
          )}
        </box>
      ) : null}

      {loading ? (
        <BusyLabel busy label="Scanning claude, agy, grok, codex sessions across hosts…" />
      ) : filtered.length === 0 ? (
        <text fg={T.muted} wrapMode="none" height={1}>
          {truncateToWidth(
            filterQuery ? `No sessions matching "${filterQuery}".` : "No unmanaged external sessions found.",
            innerW,
          )}
        </text>
      ) : (
        <box flexDirection="column" flexShrink={0}>
          <text fg={T.muted} wrapMode="none" height={1}>
            {hiddenAbove > 0 ? `  ↑ ${hiddenAbove} more above` : " "}
          </text>
          <box flexDirection="row" gap={1}>
            <box flexDirection="column" flexGrow={1}>
              {windowItems.map((c, offsetIdx) => {
                const actualIdx = effectiveOffset + offsetIdx;
                const active = actualIdx === clampedIdx;
                const liveBadge = c.isLiveElsewhere ? " [live→fork]" : "";
                const singleLineTitle = (c.title ?? c.sessionId).replace(/\s+/g, " ").trim();
                const meta = `${c.host} · ${truncateToWidth(c.cwd.split("/").pop() ?? c.cwd, 18)}${liveBadge}`;
                const metaW = Math.min(displayWidth(meta), Math.max(0, rowW - 20));
                const titleW = Math.max(6, rowW - metaW - 9);
                return (
                  <ListRow key={`${c.host}:${c.harness}:${c.sessionId}:${c.cwd}:${actualIdx}`} selected={active}>
                    <box flexDirection="row" justifyContent="space-between" height={1}>
                      <text wrapMode="none" height={1}>
                        <span fg={T.muted}>{c.harness.padEnd(7)} </span>
                        <span fg={active ? T.ink : T.dim}>{truncateToWidth(singleLineTitle, titleW)}</span>
                      </text>
                      <text fg={c.isLiveElsewhere ? T.warn : T.muted} wrapMode="none" height={1}>
                        {truncateToWidth(meta, metaW)}
                      </text>
                    </box>
                  </ListRow>
                );
              })}
            </box>
            <Scrollbar total={filtered.length} visible={visibleRows} offset={effectiveOffset} height={windowItems.length} />
          </box>
          <text fg={T.muted} wrapMode="none" height={1}>
            {hiddenBelow > 0 ? `  ↓ ${hiddenBelow} more below` : " "}
          </text>
        </box>
      )}

      <ErrorLine text={error} />

      <DialogFooter
        width={innerW}
        busy={importing}
        busyLabel="Importing…"
        hints={
          filterMode
            ? [
                { key: "↵", label: "apply filter", priority: 2 },
                { key: "esc", label: "clear", priority: 1 },
              ]
            : [
                { key: "↑↓", label: "select", priority: 3 },
                { key: "PgUp/PgDn", label: "page", priority: 0 },
                { key: "/", label: "filter", priority: 4 },
                { key: "tab", label: "destination", priority: 5 },
                { key: "f", label: "fork", priority: 2 },
                { key: "↵", label: "import", priority: 7 },
                { key: "esc", label: "close", priority: 6 },
              ]
        }
      />
    </DialogFrame>
  );
}
