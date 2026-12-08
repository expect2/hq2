import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useMemo, useRef, useState } from "react";
import {
  classifySystemPromptCategory,
  SYSTEM_PROMPT_CATEGORY_LABELS,
  type AllTemplatesResult,
  type SystemPromptCategory,
  type SystemPromptTemplate,
  type TeamTemplate,
} from "../../shared/templates.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { truncateToWidth } from "../text-wrap.js";
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { Scrollbar } from "../ui/Feedback.js";
import {
  DIALOG_CHROME_COLS,
  DIALOG_CHROME_ROWS,
  DialogFooter,
  DialogFrame,
  dialogHeight,
  dialogWidth,
} from "./dialog.js";

export interface TemplatesModalProps {
  data: AllTemplatesResult;
  repoRoot?: string;
  height?: number;
  embedded?: boolean;
  active?: boolean;
  /** Available inner width in columns when embedded. */
  width?: number;
  onEdit(params: { kind: "team" | "system"; name: string; scope: "user" | "repo" }): Promise<void>;
  onReset(params: { kind: "team" | "system"; name: string; scope: "user" | "repo" }): Promise<void>;
  onRefresh(): Promise<void>;
  onClose(): void;
}

type TemplateRow =
  | { kind: "header"; id: string; label: string }
  | { kind: "team"; id: string; item: TeamTemplate }
  | { kind: "system"; id: string; item: SystemPromptTemplate };

function formatSourceBadge(source: TeamTemplate["source"], pluginId?: string): {
  label: string;
  color: string;
} {
  // Neutral tiers only: gold is reserved for needs-you, mint for live/working.
  if (source === "repo") return { label: "repo", color: T.focus };
  if (source === "user") return { label: "user", color: T.ink };
  if (source === "plugin") {
    return { label: pluginId ? `plugin:${pluginId}` : "plugin", color: T.dim };
  }
  return { label: "builtin", color: T.muted };
}

const SYSTEM_CATEGORY_ORDER: readonly SystemPromptCategory[] = [
  "agent-prompt",
  "agent-message",
  "board-notice",
];

const SYSTEM_CATEGORY_SINGULAR: Record<SystemPromptCategory, string> = {
  "agent-prompt": "Agent System Prompt",
  "agent-message": "Message Sent to Agents",
  "board-notice": "Board Notice",
};

function resolveSystemCategory(item: SystemPromptTemplate): SystemPromptCategory {
  return item.category ?? classifySystemPromptCategory(item.name);
}

export function TemplatesModal(props: TemplatesModalProps) {
  const app = useApp();
  const { columns, rows } = useWindowSize();

  const groupedSystem = useMemo(() => {
    const groups: Record<SystemPromptCategory, SystemPromptTemplate[]> = {
      "agent-prompt": [],
      "agent-message": [],
      "board-notice": [],
    };
    for (const item of props.data.system) {
      groups[resolveSystemCategory(item)].push(item);
    }
    return groups;
  }, [props.data.system]);

  const selectableRows = useMemo<Array<Exclude<TemplateRow, { kind: "header" }>>>(() => {
    const out: Array<Exclude<TemplateRow, { kind: "header" }>> = [];
    for (const item of props.data.team) {
      out.push({ kind: "team", id: `team:${item.name}`, item });
    }
    for (const cat of SYSTEM_CATEGORY_ORDER) {
      for (const item of groupedSystem[cat]) {
        out.push({ kind: "system", id: `system:${item.name}`, item });
      }
    }
    return out;
  }, [props.data.team, groupedSystem]);

  const [selectedIdx, setSelectedIdx] = useState(0);
  const [previewScroll, setPreviewScroll] = useState(0);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clampedIdx = Math.min(selectedIdx, Math.max(0, selectableRows.length - 1));
  const selected = selectableRows[clampedIdx];

  const displayRows = useMemo<TemplateRow[]>(() => {
    const out: TemplateRow[] = [];
    if (props.data.team.length > 0) {
      out.push({
        kind: "header",
        id: "hdr:team",
        label: "COOPERATION TEMPLATES (added into system prompt)",
      });
      for (const item of props.data.team) {
        out.push({ kind: "team", id: `team:${item.name}`, item });
      }
    }
    for (const cat of SYSTEM_CATEGORY_ORDER) {
      const items = groupedSystem[cat];
      if (items.length === 0) continue;
      out.push({
        kind: "header",
        id: `hdr:system:${cat}`,
        label: SYSTEM_PROMPT_CATEGORY_LABELS[cat],
      });
      for (const item of items) {
        out.push({ kind: "system", id: `system:${item.name}`, item });
      }
    }
    return out;
  }, [props.data.team, groupedSystem]);

  const previewLines = useMemo(() => {
    if (!selected) return [];
    return selected.item.rawContent.replace(/\r\n/g, "\n").split("\n");
  }, [selected]);

  const frameW = dialogWidth(columns, 120, 60);
  const modalHeight = props.embedded
    ? Math.max(10, props.height ?? rows - 4)
    : dialogHeight(rows, Math.min(32, props.height ?? 32), 14);
  const width = props.embedded ? (props.width ?? Math.max(30, columns - 30)) : frameW - DIALOG_CHROME_COLS;
  const availH = props.embedded ? modalHeight : modalHeight - DIALOG_CHROME_ROWS;
  // embedded title (2) + optional create bar (2) + status line (2) + key hints (1)
  const innerPaneHeight = Math.max(4, availH - (props.embedded ? 2 : 0) - (creating ? 2 : 0) - 3);
  // Wide layouts give the left pane enough width to show the full group heading untruncated
  const listW =
    width >= 94
      ? Math.min(54, Math.max(50, Math.floor(width * 0.48)))
      : Math.max(18, Math.floor(width * 0.42));
  const previewW = Math.max(10, width - listW - 1);
  const listViewport = Math.max(2, innerPaneHeight);
  // Preview: 4 metadata lines + 1 gap row
  const previewViewport = Math.max(1, innerPaneHeight - 5);

  const selectedDisplayIdx = selected
    ? displayRows.findIndex((r) => r.id === selected.id)
    : 0;
  const listScroll = useMemo(() => {
    if (displayRows.length <= listViewport) return 0;
    const maxOffset = Math.max(0, displayRows.length - listViewport);
    if (selectedDisplayIdx < listViewport - 2) return 0;
    return Math.min(maxOffset, selectedDisplayIdx - listViewport + 2);
  }, [displayRows.length, listViewport, selectedDisplayIdx]);

  const visibleListRows = displayRows.slice(listScroll, listScroll + listViewport);
  const clampedPreviewScroll = Math.min(
    previewScroll,
    Math.max(0, previewLines.length - previewViewport),
  );
  const visiblePreviewLines = previewLines.slice(
    clampedPreviewScroll,
    clampedPreviewScroll + previewViewport,
  );

  const runEdit = (kind: "team" | "system", name: string, scope: "user" | "repo") => {
    if (busy) return;
    if (scope === "repo" && !props.repoRoot) {
      setError("Not inside a git repository — use e to edit the user override in ~/.hq2/templates.");
      return;
    }
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    void props
      .onEdit({ kind, name, scope })
      .then(() => props.onRefresh())
      .then(() => {
        setStatusMsg(`Saved ${scope} template "${name}".`);
        setBusy(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setBusy(false);
      });
  };

  const newNameInputRef = useRef<InputRenderable | null>(null);
  const getLiveNewName = () =>
    newNameInputRef.current && !newNameInputRef.current.isDestroyed && newNameInputRef.current.focused
      ? newNameInputRef.current.value
      : newName;

  const applyPaste = (raw: string) => {
    if (props.active === false || busy || !creating) return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (clean && !insertTextAtCursor(newNameInputRef.current, clean)) {
      setNewName((s) => `${s}${clean}`);
    }
  };

  useTextPaste((raw) => {
    if (newNameInputRef.current?.focused) return;
    applyPaste(raw);
  });

  useKeyboard((key) => {
    if (props.active === false || busy) return;

    if (creating) {
      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPaste(clip);
        return;
      }
      if (key.name === "escape") {
        key.preventDefault();
        setCreating(false);
        setNewName("");
        setError(null);
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        const clean = getLiveNewName().trim().toLowerCase();
        if (!clean) {
          setError("Template name is required.");
          return;
        }
        setCreating(false);
        setNewName("");
        runEdit("team", clean, "user");
        return;
      }
      if (!newNameInputRef.current?.focused) {
        if (key.name === "backspace") {
          setNewName((s) => s.slice(0, -1));
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          setNewName((s) => `${s}${key.sequence}`);
        }
      }
      return;
    }

    if (key.name === "escape" || key.sequence === "q") {
      props.onClose();
      return;
    }
    if (key.name === "up" || key.sequence === "k") {
      setSelectedIdx((i) => Math.max(0, i - 1));
      setPreviewScroll(0);
      setError(null);
      setStatusMsg(null);
      return;
    }
    if (key.name === "down" || key.sequence === "j") {
      setSelectedIdx((i) => Math.min(Math.max(0, selectableRows.length - 1), i + 1));
      setPreviewScroll(0);
      setError(null);
      setStatusMsg(null);
      return;
    }
    if (key.sequence === "J" || key.name === "pagedown") {
      setPreviewScroll((s) => Math.min(Math.max(0, previewLines.length - previewViewport), s + 5));
      return;
    }
    if (key.sequence === "K" || key.name === "pageup") {
      setPreviewScroll((s) => Math.max(0, s - 5));
      return;
    }
    if (key.sequence === "n") {
      setCreating(true);
      setNewName("");
      setError(null);
      setStatusMsg(null);
      return;
    }
    if (!selected) return;

    if (key.name === "return" || key.sequence === "e") {
      runEdit(selected.kind, selected.item.name, "user");
      return;
    }
    if (key.sequence === "E") {
      runEdit(selected.kind, selected.item.name, "repo");
      return;
    }
    if (key.sequence === "r") {
      const src = selected.item.source;
      if (src !== "user" && src !== "repo") {
        setStatusMsg(`"${selected.item.name}" is already using its ${src} default.`);
        return;
      }
      setBusy(true);
      setError(null);
      setStatusMsg(null);
      void props
        .onReset({ kind: selected.kind, name: selected.item.name, scope: src })
        .then(() => props.onRefresh())
        .then(() => {
          setStatusMsg(`Reset ${src} override for "${selected.item.name}".`);
          setBusy(false);
        })
        .catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
          setBusy(false);
        });
    }
  });

  const listTextW = Math.max(4, listW - 3);
  const previewTextW = Math.max(4, previewW - 3);
  const footerText =
    error ?? statusMsg ?? "Priority: repo (.hq2/templates) > user (~/.hq2/templates) > plugins > builtin";
  const footerColor = error ? T.danger : statusMsg ? T.working : T.muted;

  return (
    <DialogFrame title="Templates & System Prompts" width={frameW} height={props.embedded ? undefined : modalHeight} embedded={props.embedded}>
      <box flexDirection="row" height={innerPaneHeight} gap={1} flexShrink={0}>
        {/* Left: template list on the pane surface */}
        <box flexDirection="column" width={listW} height={innerPaneHeight} backgroundColor={T.pane}>
          {visibleListRows.map((row) => {
            if (row.kind === "header") {
              return (
                <text key={row.id} fg={T.dim} wrapMode="none" height={1}>
                  <b>{truncateToWidth(` ${row.label}`, listW)}</b>
                </text>
              );
            }
            const active = selected?.id === row.id && !creating;
            const badge = formatSourceBadge(row.item.source, row.item.pluginId);
            const badgeText = truncateToWidth(badge.label, Math.min(14, Math.max(4, listTextW - 8)));
            const leftBudget = Math.max(3, listTextW - badgeText.length - 1);
            const nameText = truncateToWidth(row.item.name, leftBudget);
            const descBudget = listW >= 46 ? leftBudget - nameText.length - 3 : 0;
            const descInline =
              descBudget >= 10 && row.item.description
                ? ` · ${truncateToWidth(row.item.description, descBudget)}`
                : "";
            return (
              <box
                key={row.id}
                flexDirection="row"
                justifyContent="space-between"
                backgroundColor={active ? T.selection : T.pane}
                height={1}
                paddingRight={1}
              >
                <text wrapMode="none" height={1}>
                  <span fg={T.focus}>{active ? "▸ " : "  "}</span>
                  <span fg={active ? T.ink : T.dim}>{nameText}</span>
                  {descInline ? <span fg={T.muted}>{descInline}</span> : null}
                </text>
                <text fg={badge.color} wrapMode="none" height={1}>
                  {badgeText}
                </text>
              </box>
            );
          })}
        </box>

        {/* Right: preview */}
        <box flexDirection="column" flexGrow={1} height={innerPaneHeight}>
          {selected ? (
            <>
              <box flexDirection="row" justifyContent="space-between" height={1}>
                <text fg={T.ink} wrapMode="none" height={1}>
                  <b>{truncateToWidth(selected.item.name, Math.max(4, previewTextW - 30))}</b>
                  <span fg={T.muted}>
                    {` ${
                      selected.kind === "team"
                        ? "Cooperation Template"
                        : SYSTEM_CATEGORY_SINGULAR[resolveSystemCategory(selected.item)]
                    }`}
                  </span>
                </text>
                <text
                  fg={formatSourceBadge(selected.item.source, selected.item.pluginId).color}
                  wrapMode="none"
                  height={1}
                >
                  {truncateToWidth(formatSourceBadge(selected.item.source, selected.item.pluginId).label, 16)}
                </text>
              </box>
              <text fg={T.dim} wrapMode="none" height={1}>
                {truncateToWidth(selected.item.description || "(no description)", previewTextW)}
              </text>
              <text fg={T.muted} wrapMode="none" height={1}>
                {truncateToWidth(selected.item.filePath, previewTextW)}
              </text>
              {selected.kind === "system" && selected.item.variables.length > 0 ? (
                <text fg={T.dim} wrapMode="none" height={1}>
                  {truncateToWidth(`vars: ${selected.item.variables.map((v) => `{{${v}}}`).join(" ")}`, previewTextW)}
                </text>
              ) : selected.kind === "team" ? (
                <text fg={T.dim} wrapMode="none" height={1}>
                  {truncateToWidth(
                    `task: ${selected.item.taskRequirement}${
                      selected.item.suggestedRoles.length > 0 ? ` · roles: ${selected.item.suggestedRoles.join(", ")}` : ""
                    }`,
                    previewTextW,
                  )}
                </text>
              ) : (
                <box height={1} />
              )}
              <box flexDirection="row" height={previewViewport} marginTop={1} backgroundColor={T.paper}>
                <box flexDirection="column" flexGrow={1} paddingLeft={1}>
                  {visiblePreviewLines.map((line, i) => (
                    <text key={clampedPreviewScroll + i} fg={T.dim} wrapMode="none" height={1}>
                      {truncateToWidth(line, Math.max(1, previewW - 3))}
                    </text>
                  ))}
                </box>
                <Scrollbar
                  total={previewLines.length}
                  visible={previewViewport}
                  offset={clampedPreviewScroll}
                  height={previewViewport}
                />
              </box>
            </>
          ) : (
            <text fg={T.muted} wrapMode="none" height={1}>
              No templates found.
            </text>
          )}
        </box>
      </box>

      {/* New template prompt */}
      {creating ? (
        <box flexDirection="row" marginTop={1} height={1} flexShrink={0}>
          <text fg={T.focus} width={2} height={1} wrapMode="none">
            {"▎ "}
          </text>
          <text fg={T.ink} width={24} height={1} wrapMode="none">
            New team template name
          </text>
          <SingleLineInput
            value={newName}
            onChange={setNewName}
            focused={props.active !== false && creating}
            placeholder="my-template"
            backgroundColor={T.pane}
            focusedBackgroundColor={T.pane}
            textColor={T.ink}
            focusedTextColor={T.ink}
            accentColor={T.focus}
            inputRef={newNameInputRef}
          />
        </box>
      ) : null}

      <box marginTop={1} height={1} flexShrink={0}>
        <text fg={footerColor} wrapMode="none" height={1}>
          {truncateToWidth(error ? `✕ ${footerText}` : statusMsg ? `✓ ${footerText}` : footerText, width)}
        </text>
      </box>
      <DialogFooter
        width={width}
        marginTop={0}
        busy={busy}
        busyLabel="Opening editor…"
        hints={
          creating
            ? [
                { key: "↵", label: "create & edit", priority: 2 },
                { key: "esc", label: "cancel", priority: 1 },
              ]
            : [
                { key: "↑↓", label: "select", priority: 2 },
                { key: "e/↵", label: "edit user", priority: 6 },
                { key: "E", label: "repo", priority: 4 },
                { key: "n", label: "new", priority: 5 },
                { key: "r", label: "reset", priority: 3 },
                { key: "J/K", label: "scroll preview", priority: 1 },
                { key: "esc", label: props.embedded ? "sections" : "close", priority: 7 },
              ]
        }
      />
    </DialogFrame>
  );
}
