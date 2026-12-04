import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type { InstalledPluginStatus } from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { EmptyState } from "../ui/Feedback.js";
import {
  DIALOG_CHROME_COLS,
  DIALOG_CHROME_ROWS,
  DialogFooter,
  DialogFrame,
  dialogHeight,
  dialogWidth,
  ErrorLine,
  ListRow,
  windowStart,
} from "./dialog.js";

export interface PluginModalProps {
  plugins: InstalledPluginStatus[];
  embedded?: boolean;
  active?: boolean;
  /** Available height in rows (embedded: the Settings content height). Long lists scroll. */
  height?: number;
  /** Available inner width in columns when embedded (defaults to a terminal-based estimate). */
  width?: number;
  onToggle(id: string, enabled: boolean): Promise<void>;
  onRemove(id: string): Promise<void>;
  onInstall(spec: string): Promise<void>;
  onClose(): void;
}

export function PluginModal(props: PluginModalProps) {
  const app = useApp();
  const { columns, rows } = useWindowSize();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [installing, setInstalling] = useState(false);
  const [spec, setSpec] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const specInputRef = useRef<InputRenderable | null>(null);

  const getLiveSpec = () =>
    specInputRef.current && !specInputRef.current.isDestroyed && specInputRef.current.focused
      ? specInputRef.current.value
      : spec;

  const applyPaste = (raw: string) => {
    if (props.active === false || !installing) return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (clean && !insertTextAtCursor(specInputRef.current, clean)) {
      setSpec((s) => `${s}${clean}`);
    }
  };

  useTextPaste((raw) => {
    if (specInputRef.current?.focused) return;
    applyPaste(raw);
  });

  useKeyboard((key) => {
    if (props.active === false) return;
    if (key.name === "escape") {
      key.preventDefault();
      if (installing) {
        setInstalling(false);
        setError(null);
      } else {
        props.onClose();
      }
      return;
    }

    if (installing) {
      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPaste(clip);
        return;
      }
      if (key.name === "return" && !busy) {
        key.preventDefault();
        const liveSpec = getLiveSpec().trim();
        if (!liveSpec) return;
        setBusy(true);
        setError(null);
        void props
          .onInstall(liveSpec)
          .then(() => {
            setSpec("");
            setInstalling(false);
            setBusy(false);
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
            setBusy(false);
          });
        return;
      }
      if (!specInputRef.current?.focused) {
        if (key.name === "backspace") setSpec((s) => s.slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          setSpec((s) => `${s}${key.sequence}`);
        }
      }
      return;
    }

    if (key.name === "up" || key.sequence === "k") {
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (key.name === "down" || key.sequence === "j") {
      setSelectedIdx((i) => Math.min(Math.max(0, props.plugins.length - 1), i + 1));
    } else if (key.sequence === "i") {
      setInstalling(true);
    } else if (key.name === "space") {
      const p = props.plugins[selectedIdx];
      if (p) {
        void props.onToggle(p.id, !p.enabled).catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
        });
      }
    } else if (key.sequence === "x") {
      const p = props.plugins[selectedIdx];
      if (p) {
        void props.onRemove(p.id).catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
        });
      }
    }
  });

  const frameW = dialogWidth(columns, 100, 50);
  const width = props.embedded ? (props.width ?? Math.max(20, columns - 30)) : frameW - DIALOG_CHROME_COLS;
  const availH = props.embedded
    ? (props.height ?? rows - 4)
    : dialogHeight(rows, props.height ?? rows, 10) - DIALOG_CHROME_ROWS;
  // Title (embedded) 2 + footer 2 + install block 5 + error 2
  const reserved = (props.embedded ? 2 : 0) + 2 + (installing ? 5 : 0) + (error ? 2 : 0);
  const viewport = Math.max(1, availH - reserved);
  const clampedIdx = Math.min(selectedIdx, Math.max(0, props.plugins.length - 1));
  const start = windowStart(props.plugins.length, viewport, clampedIdx);
  const visible = props.plugins.slice(start, start + viewport);

  return (
    <DialogFrame title="Installed Plugins" width={frameW} embedded={props.embedded}>
      {props.plugins.length === 0 ? (
        <box height={Math.min(4, viewport)} flexShrink={0}>
          <EmptyState
            title="No plugins installed"
            hints={["Press i to install from GitHub (owner/repo) or a local path."]}
            width={width}
          />
        </box>
      ) : (
        visible.map((p, i) => {
          const idx = start + i;
          const active = idx === clampedIdx && !installing;
          const color = p.state === "active" ? T.working : p.state === "error" ? T.danger : T.muted;
          const shaShort = p.commitSha ? p.commitSha.slice(0, 7) : p.linked ? "linked" : "local";
          const meta = `${shaShort}${p.contributes?.templates ? ` · tpl:${p.contributes.templates}` : ""}${
            p.contributes?.systemTemplates ? ` · sys:${p.contributes.systemTemplates}` : ""
          } · perms: ${p.permissions.join(",") || "none"}`;
          const left = `${p.id} v${p.version} (${p.host})`;
          const metaW = Math.max(0, Math.min(displayWidth(meta), width - 6 - Math.min(displayWidth(left), 28)));
          return (
            <ListRow key={p.id} selected={active}>
              <box flexDirection="row" justifyContent="space-between" height={1}>
                <text wrapMode="none" height={1}>
                  <span fg={color}>● </span>
                  <span fg={active ? T.ink : T.dim}>{truncateToWidth(left, Math.max(4, width - 6 - metaW))}</span>
                </text>
                <text fg={T.muted} wrapMode="none" height={1}>
                  {truncateToWidth(meta, metaW)}
                </text>
              </box>
            </ListRow>
          );
        })
      )}

      {installing ? (
        <box flexDirection="column" marginTop={1} flexShrink={0}>
          <text fg={T.ink} wrapMode="none" height={1}>
            <b>Install plugin</b>
            <span fg={T.muted}> owner/repo[#ref] or ./local/path</span>
          </text>
          <box flexDirection="row" height={1}>
            <text fg={T.focus} width={2} height={1} wrapMode="none">
              {"▎ "}
            </text>
            <SingleLineInput
              value={spec}
              onChange={setSpec}
              focused={props.active !== false && installing}
              placeholder="owner/repo or ./local/path"
              backgroundColor={T.pane}
              focusedBackgroundColor={T.pane}
              textColor={T.ink}
              focusedTextColor={T.ink}
              accentColor={T.focus}
              inputRef={specInputRef}
            />
          </box>
        </box>
      ) : null}

      <ErrorLine text={error} />

      {props.embedded ? <box flexGrow={1} /> : null}
      <DialogFooter
        width={width}
        busy={busy}
        busyLabel="Installing…"
        hints={
          installing
            ? [
                { key: "↵", label: "install", priority: 2 },
                { key: "esc", label: "cancel", priority: 1 },
              ]
            : [
                { key: "↑↓", label: "select", priority: 1 },
                { key: "i", label: "install", priority: 4 },
                { key: "space", label: "toggle", priority: 3 },
                { key: "x", label: "remove", priority: 2 },
                { key: "esc", label: props.embedded ? "sections" : "close", priority: 5 },
              ]
        }
      />
    </DialogFrame>
  );
}
