import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useMemo, useRef, useState } from "react";
import type {
  AllTemplatesResult,
  SystemPromptTemplate,
  TeamTemplate,
} from "../../shared/templates.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste } from "../session.js";
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T, truncate } from "../tokens.js";

export interface TemplatesModalProps {
  data: AllTemplatesResult;
  repoRoot?: string;
  height?: number;
  embedded?: boolean;
  active?: boolean;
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
  if (source === "repo") return { label: "repo", color: T.working };
  if (source === "user") return { label: "user", color: T.warn };
  if (source === "plugin") {
    return { label: pluginId ? `plugin:${pluginId}` : "plugin", color: T.ink };
  }
  return { label: "builtin", color: T.muted };
}

export function TemplatesModal(props: TemplatesModalProps) {
  const app = useApp();
  const selectableRows = useMemo<Array<Exclude<TemplateRow, { kind: "header" }>>>(() => {
    const out: Array<Exclude<TemplateRow, { kind: "header" }>> = [];
    for (const item of props.data.team) {
      out.push({ kind: "team", id: `team:${item.name}`, item });
    }
    for (const item of props.data.system) {
      out.push({ kind: "system", id: `system:${item.name}`, item });
    }
    return out;
  }, [props.data]);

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
      out.push({ kind: "header", id: "hdr:team", label: `TEAM TEMPLATES (${props.data.team.length})` });
      for (const item of props.data.team) {
        out.push({ kind: "team", id: `team:${item.name}`, item });
      }
    }
    if (props.data.system.length > 0) {
      out.push({
        kind: "header",
        id: "hdr:system",
        label: `SYSTEM PROMPTS (${props.data.system.length})`,
      });
      for (const item of props.data.system) {
        out.push({ kind: "system", id: `system:${item.name}`, item });
      }
    }
    return out;
  }, [props.data]);

  const previewLines = useMemo(() => {
    if (!selected) return [];
    return selected.item.rawContent.replace(/\r\n/g, "\n").split("\n");
  }, [selected]);

  const modalHeight = Math.max(14, Math.min(30, (props.height ?? 24) - 2));
  // Outer box: border (2) + padding (2) + header (2) + footer (2) + optional create bar (2) = 8..10
  const innerPaneHeight = Math.max(8, modalHeight - (creating ? 10 : 8));
  const listViewport = Math.max(4, innerPaneHeight - 2);
  // Right pane: border (2) + 4 metadata lines + marginTop(1) = 7
  const previewViewport = Math.max(3, innerPaneHeight - 7);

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
      setError("Not inside a git repository — use [e] to edit user override in ~/.hq2/templates.");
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

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      {...(props.embedded
        ? { flexGrow: 1 }
        : { border: true, borderColor: T.border, padding: 1, width: "92%", height: modalHeight })}
    >
      {/* Header */}
      <box flexDirection="row" justifyContent="space-between" height={1} marginBottom={1}>
        <text fg={T.ink} wrapMode="none" height={1}>
          <b>Templates & System Prompts</b>
        </text>
        <text fg={T.dim} wrapMode="none" height={1}>
          [e/Enter] edit user · [E] repo · [n] new · [r] reset · [Esc] close
        </text>
      </box>

      {/* Main Split */}
      <box flexDirection="row" height={innerPaneHeight} gap={1}>
        {/* Left List */}
        <box
          flexDirection="column"
          width="42%"
          height={innerPaneHeight}
          backgroundColor={T.pane}
          border
          borderColor={T.border}
          paddingLeft={1}
          paddingRight={1}
        >
          {visibleListRows.map((row) => {
            if (row.kind === "header") {
              return (
                <text key={row.id} fg={T.muted} wrapMode="none" height={1}>
                  <b>{row.label}</b>
                </text>
              );
            }
            const active = selected?.id === row.id && !creating;
            const badge = formatSourceBadge(row.item.source, row.item.pluginId);
            return (
              <box
                key={row.id}
                flexDirection="row"
                justifyContent="space-between"
                gap={1}
                backgroundColor={active ? T.selection : T.pane}
                height={1}
              >
                <text fg={active ? T.ink : T.dim} wrapMode="none" height={1}>
                  {active ? "▸ " : "  "}
                  {truncate(row.item.name, 20)}
                </text>
                <text fg={badge.color} wrapMode="none" height={1}>
                  {truncate(badge.label, 12)}
                </text>
              </box>
            );
          })}
        </box>

        {/* Right Preview */}
        <box
          flexDirection="column"
          flexGrow={1}
          height={innerPaneHeight}
          backgroundColor={T.pane}
          border
          borderColor={T.border}
          paddingLeft={1}
          paddingRight={1}
        >
          {selected ? (
            <>
              <box flexDirection="row" justifyContent="space-between" height={1}>
                <text fg={T.ink} wrapMode="none" height={1}>
                  <b>{selected.item.name}</b>{" "}
                  <span fg={T.muted}>
                    ({selected.kind === "team" ? "Team Template" : "System Prompt"})
                  </span>
                </text>
                <text
                  fg={formatSourceBadge(selected.item.source, selected.item.pluginId).color}
                  wrapMode="none"
                  height={1}
                >
                  {formatSourceBadge(selected.item.source, selected.item.pluginId).label}
                </text>
              </box>

              <text fg={T.dim} wrapMode="none" height={1}>
                {truncate(selected.item.description || "(no description)", 72)}
              </text>

              <text fg={T.muted} wrapMode="none" height={1}>
                {truncate(selected.item.filePath, 72)}
              </text>

              {selected.kind === "system" && selected.item.variables.length > 0 ? (
                <text fg={T.dim} wrapMode="none" height={1}>
                  vars: {truncate(selected.item.variables.map((v) => `{{${v}}}`).join(" "), 66)}
                </text>
              ) : selected.kind === "team" ? (
                <text fg={T.dim} wrapMode="none" height={1}>
                  task:{selected.item.taskRequirement}
                  {selected.item.suggestedRoles.length > 0
                    ? ` · roles: ${selected.item.suggestedRoles.join(", ")}`
                    : ""}
                </text>
              ) : null}

              <box
                flexDirection="column"
                flexGrow={1}
                marginTop={1}
                backgroundColor={T.paper}
                paddingLeft={1}
                paddingRight={1}
              >
                {visiblePreviewLines.map((line, i) => (
                  <text key={clampedPreviewScroll + i} fg={T.dim} wrapMode="none" height={1}>
                    {truncate(line, 76)}
                  </text>
                ))}
              </box>
            </>
          ) : (
            <text fg={T.muted}>No templates found.</text>
          )}
        </box>
      </box>

      {/* New Template Prompt */}
      {creating ? (
        <box
          flexDirection="row"
          justifyContent="space-between"
          gap={1}
          marginTop={1}
          backgroundColor={T.selection}
          paddingLeft={1}
          paddingRight={1}
          height={1}
        >
          <box flexDirection="row" flexGrow={1} height={1}>
            <text fg={T.ink} width={24} height={1} wrapMode="none">
              New team template name:
            </text>
            <SingleLineInput
              value={newName}
              onChange={setNewName}
              focused={props.active !== false && creating}
              placeholder="my-template"
              backgroundColor={T.selection}
              focusedBackgroundColor={T.selection}
              textColor={T.ink}
              focusedTextColor={T.ink}
              inputRef={newNameInputRef}
            />
          </box>
          <text fg={T.dim} height={1} wrapMode="none">
            Enter create & edit · Esc cancel
          </text>
        </box>
      ) : null}

      {/* Footer Status */}
      <box flexDirection="row" justifyContent="space-between" marginTop={1} height={1}>
        <text fg={error ? T.danger : statusMsg ? T.working : T.muted} wrapMode="none" height={1}>
          {error ??
            statusMsg ??
            "Priority: repo (.hq2/templates) > user (~/.hq2/templates) > plugins > builtin · J/K scroll preview"}
        </text>
        {busy ? <text fg={T.warn}>Opening editor...</text> : null}
      </box>
    </box>
  );
}
