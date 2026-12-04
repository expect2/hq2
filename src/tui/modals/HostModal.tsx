import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type { HostConfig, HostRuntimeState } from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { insertTextAtCursor } from "../TextInputBox.js";
import { T } from "../tokens.js";
import {
  DIALOG_CHROME_COLS,
  DIALOG_CHROME_ROWS,
  DialogFooter,
  DialogFrame,
  dialogHeight,
  dialogWidth,
  ErrorLine,
  InputFieldRow,
  ListRow,
  windowStart,
} from "./dialog.js";

export interface HostModalProps {
  hosts: HostRuntimeState[];
  embedded?: boolean;
  active?: boolean;
  /** Available height in rows (embedded: the Settings content height). Long lists scroll. */
  height?: number;
  /** Available inner width in columns when embedded. */
  width?: number;
  onAddHost(host: HostConfig): Promise<void>;
  onRemoveHost(alias: string): Promise<void>;
  onClose(): void;
}

export function HostModal(props: HostModalProps) {
  const app = useApp();
  const { columns, rows } = useWindowSize();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [adding, setAdding] = useState(false);
  const [alias, setAlias] = useState("");
  const [target, setTarget] = useState("");
  const [addField, setAddField] = useState<0 | 1>(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const aliasInputRef = useRef<InputRenderable | null>(null);
  const targetInputRef = useRef<InputRenderable | null>(null);

  const getLiveAlias = () =>
    aliasInputRef.current && !aliasInputRef.current.isDestroyed && aliasInputRef.current.focused
      ? aliasInputRef.current.value
      : alias;
  const getLiveTarget = () =>
    targetInputRef.current && !targetInputRef.current.isDestroyed && targetInputRef.current.focused
      ? targetInputRef.current.value
      : target;

  const applyPaste = (raw: string) => {
    if (props.active === false || !adding) return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (!clean) return;
    if (addField === 0) {
      if (!insertTextAtCursor(aliasInputRef.current, clean)) setAlias((s) => `${s}${clean}`);
    } else {
      if (!insertTextAtCursor(targetInputRef.current, clean)) setTarget((s) => `${s}${clean}`);
    }
  };

  useTextPaste((raw) => {
    if (aliasInputRef.current?.focused || targetInputRef.current?.focused) return;
    applyPaste(raw);
  });

  useKeyboard((key) => {
    if (props.active === false) return;
    if (key.name === "escape") {
      key.preventDefault();
      if (adding) {
        setAdding(false);
        setError(null);
      } else {
        props.onClose();
      }
      return;
    }

    if (adding) {
      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPaste(clip);
        return;
      }
      if (key.name === "tab" || key.name === "up" || key.name === "down") {
        key.preventDefault();
        setAddField((f) => (f === 0 ? 1 : 0));
        return;
      }
      if (key.name === "return" && !busy) {
        key.preventDefault();
        const liveAlias = getLiveAlias().trim();
        const liveTarget = getLiveTarget().trim();
        if (!liveAlias || !liveTarget) {
          setError("Both alias and SSH target (user@host) are required.");
          return;
        }
        setBusy(true);
        setError(null);
        void props
          .onAddHost({
            alias: liveAlias,
            target: liveTarget,
            addedAt: new Date().toISOString(),
          })
          .then(() => {
            setAdding(false);
            setAlias("");
            setTarget("");
            setBusy(false);
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
            setBusy(false);
          });
        return;
      }
      const activeRef = addField === 0 ? aliasInputRef.current : targetInputRef.current;
      if (!activeRef?.focused) {
        if (key.name === "backspace") {
          if (addField === 0) setAlias((s) => s.slice(0, -1));
          else setTarget((s) => s.slice(0, -1));
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          if (addField === 0) setAlias((s) => `${s}${key.sequence}`);
          else setTarget((s) => `${s}${key.sequence}`);
        }
      }
      return;
    }

    if (key.name === "up" || key.sequence === "k") {
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (key.name === "down" || key.sequence === "j") {
      setSelectedIdx((i) => Math.min(Math.max(0, props.hosts.length - 1), i + 1));
    } else if (key.sequence === "a" || key.sequence === "+" || key.name === "+") {
      setAdding(true);
    } else if (key.sequence === "x") {
      const sel = props.hosts[selectedIdx];
      if (sel && sel.alias !== "local") {
        void props.onRemoveHost(sel.alias).catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
        });
      }
    }
  });

  const frameW = dialogWidth(columns, 96, 50);
  const width = props.embedded ? (props.width ?? Math.max(20, columns - 30)) : frameW - DIALOG_CHROME_COLS;
  const availH = props.embedded
    ? (props.height ?? rows - 4)
    : dialogHeight(rows, props.height ?? rows, 10) - DIALOG_CHROME_ROWS;
  const reserved = (props.embedded ? 2 : 0) + 2 + (adding ? 4 : 0) + (error ? 2 : 0);
  const viewport = Math.max(1, availH - reserved);
  const clampedIdx = Math.min(selectedIdx, Math.max(0, props.hosts.length - 1));
  const start = windowStart(props.hosts.length, viewport, clampedIdx);
  const visible = props.hosts.slice(start, start + viewport);

  return (
    <DialogFrame title="Hosts (Local & SSH)" width={frameW} embedded={props.embedded}>
      {visible.map((h, i) => {
        const idx = start + i;
        const active = idx === clampedIdx && !adding;
        const dotColor = h.status === "connected" ? T.working : h.status === "connecting" ? T.warn : T.danger;
        const avail = h.harnesses
          .filter((p) => p.available)
          .map((p) => p.id)
          .join(", ");
        const meta = `${h.status}${h.rttMs !== undefined ? ` · ${h.rttMs}ms` : ""}${avail ? ` · ${avail}` : ""}`;
        const left = `${h.alias} (${h.target})`;
        const metaW = Math.max(0, Math.min(displayWidth(meta), width - 6 - Math.min(displayWidth(left), 24)));
        return (
          <ListRow key={h.alias} selected={active}>
            <box flexDirection="row" justifyContent="space-between" height={1}>
              <text wrapMode="none" height={1}>
                <span fg={dotColor}>● </span>
                <span fg={active ? T.ink : T.dim}>{truncateToWidth(left, Math.max(4, width - 6 - metaW))}</span>
              </text>
              <text fg={T.muted} wrapMode="none" height={1}>
                {truncateToWidth(meta, metaW)}
              </text>
            </box>
          </ListRow>
        );
      })}

      {adding ? (
        <box flexDirection="column" marginTop={1} flexShrink={0}>
          <text fg={T.ink} wrapMode="none" height={1}>
            <b>Add remote SSH host</b>
          </text>
          <InputFieldRow
            label="Alias"
            labelWidth={10}
            value={alias}
            onChange={setAlias}
            focused={props.active !== false && addField === 0}
            placeholder="(e.g. mini)"
            inputRef={aliasInputRef}
          />
          <InputFieldRow
            label="Target"
            labelWidth={10}
            value={target}
            onChange={setTarget}
            focused={props.active !== false && addField === 1}
            placeholder="(e.g. user@mini.tailnet)"
            inputRef={targetInputRef}
          />
        </box>
      ) : null}

      <ErrorLine text={error} />

      {props.embedded ? <box flexGrow={1} /> : null}
      <DialogFooter
        width={width}
        busy={busy}
        busyLabel="Bootstrapping…"
        hints={
          adding
            ? [
                { key: "tab", label: "switch field", priority: 1 },
                { key: "↵", label: "add", priority: 3 },
                { key: "esc", label: "cancel", priority: 2 },
              ]
            : [
                { key: "↑↓", label: "select", priority: 1 },
                { key: "a", label: "add SSH host", priority: 4 },
                { key: "x", label: "remove", priority: 3 },
                { key: "esc", label: props.embedded ? "sections" : "close", priority: 5 },
              ]
        }
      />
    </DialogFrame>
  );
}
