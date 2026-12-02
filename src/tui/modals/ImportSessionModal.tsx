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
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T, truncate } from "../tokens.js";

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

  // Dynamic viewport height leaving room for masthead, modal borders, header, filter/scroll bars & footer
  const headerReserve = rows >= 26 ? 17 : 12;
  const visibleRows = Math.max(5, Math.min(20, rows - headerReserve));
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
    if (key.name === "return" && selected && !importing) {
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
          setImporting(false);
        });
    }
  });

  const modalInnerCols = Math.max(50, Math.floor(columns * 0.86) - 6);
  const titleWidth = Math.max(20, modalInnerCols - 42);
  const windowItems = filtered.slice(effectiveOffset, effectiveOffset + visibleRows);
  const hiddenAbove = effectiveOffset;
  const hiddenBelow = Math.max(0, filtered.length - (effectiveOffset + windowItems.length));

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      padding={1}
      width="86%"
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={T.ink}>
          <b>Import Existing Session</b>
          {filtered.length > 0 ? (
            <span fg={T.muted}>
              {" "}
              ({clampedIdx + 1}/{filtered.length})
            </span>
          ) : null}
        </text>
        <text fg={T.dim}>
          Destination: {targetTeam ? `Team ${targetTeam.name}` : "Standalone"} ·{" "}
          {forceFork ? "Fork" : "Auto"}
        </text>
      </box>

      {filterMode || filterQuery ? (
        <box flexDirection="row" marginBottom={1} height={1}>
          <text fg={filterMode ? T.working : T.dim} width={1} height={1} wrapMode="none">
            /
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
              backgroundColor={T.elevated}
              focusedBackgroundColor={T.elevated}
              textColor={T.ink}
              focusedTextColor={T.ink}
              placeholder="filter sessions..."
              inputRef={filterInputRef}
            />
          ) : (
            <text fg={T.dim} height={1} wrapMode="none">
              {filterQuery}
            </text>
          )}
        </box>
      ) : null}

      {loading ? (
        <text fg={T.dim}>Scanning claude, agy, grok, codex sessions across hosts...</text>
      ) : filtered.length === 0 ? (
        <text fg={T.dim}>
          {filterQuery
            ? `No sessions matching "${filterQuery}".`
            : "No unmanaged external sessions found."}
        </text>
      ) : (
        <box flexDirection="column">
          {hiddenAbove > 0 ? (
            <text fg={T.muted}>  ↑ {hiddenAbove} more above</text>
          ) : null}
          {windowItems.map((c, offsetIdx) => {
            const actualIdx = effectiveOffset + offsetIdx;
            const active = actualIdx === clampedIdx;
            const liveBadge = c.isLiveElsewhere ? " [live→fork]" : "";
            const singleLineTitle = (c.title ?? c.sessionId).replace(/\s+/g, " ").trim();
            return (
              <box
                key={`${c.host}:${c.harness}:${c.sessionId}:${c.cwd}:${actualIdx}`}
                flexDirection="row"
                backgroundColor={active ? T.selection : T.elevated}
                paddingLeft={1}
                paddingRight={1}
                height={1}
                justifyContent="space-between"
              >
                <text fg={active ? T.ink : T.dim} wrapMode="none" height={1}>
                  {active ? "▸ " : "  "}
                  {c.harness.padEnd(7)} {truncate(singleLineTitle, titleWidth)}
                </text>
                <text fg={c.isLiveElsewhere ? T.warn : T.muted} wrapMode="none" height={1}>
                  {c.host} · {truncate(c.cwd.split("/").pop() ?? c.cwd, 18)}
                  {liveBadge}
                </text>
              </box>
            );
          })}
          {hiddenBelow > 0 ? (
            <text fg={T.muted}>  ↓ {hiddenBelow} more below</text>
          ) : null}
        </box>
      )}

      {error ? (
        <box marginTop={1}>
          <text fg={T.danger}>{error}</text>
        </box>
      ) : null}

      <box marginTop={1} flexDirection="row" justifyContent="space-between">
        <text fg={T.muted}>↑/↓ PgUp/PgDn scroll · / filter · Tab target · f fork · Esc close</text>
        <text fg={importing ? T.warn : T.working}>
          {importing ? "Importing..." : "[Enter] Import"}
        </text>
      </box>
    </box>
  );
}
