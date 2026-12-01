import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import type { HostConfig, HostRuntimeState } from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste } from "../session.js";
import { T } from "../tokens.js";

export interface HostModalProps {
  hosts: HostRuntimeState[];
  embedded?: boolean;
  active?: boolean;
  onAddHost(host: HostConfig): Promise<void>;
  onRemoveHost(alias: string): Promise<void>;
  onClose(): void;
}

export function HostModal(props: HostModalProps) {
  const app = useApp();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [adding, setAdding] = useState(false);
  const [alias, setAlias] = useState("");
  const [target, setTarget] = useState("");
  const [addField, setAddField] = useState<0 | 1>(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyPaste = (raw: string) => {
    if (props.active === false || !adding) return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (!clean) return;
    if (addField === 0) setAlias((s) => `${s}${clean}`);
    else setTarget((s) => `${s}${clean}`);
  };

  useTextPaste((raw) => {
    applyPaste(raw);
  });

  useKeyboard((key) => {
    if (props.active === false) return;
    if (key.name === "escape") {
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
        const clip = app.pasteText();
        if (clip) applyPaste(clip);
        return;
      }
      if (key.name === "tab" || key.name === "up" || key.name === "down") {
        setAddField((f) => (f === 0 ? 1 : 0));
        return;
      }
      if (key.name === "return" && !busy) {
        if (!alias.trim() || !target.trim()) {
          setError("Both alias and SSH target (user@host) are required.");
          return;
        }
        setBusy(true);
        setError(null);
        void props
          .onAddHost({
            alias: alias.trim(),
            target: target.trim(),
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
      if (key.name === "backspace") {
        if (addField === 0) setAlias((s) => s.slice(0, -1));
        else setTarget((s) => s.slice(0, -1));
      } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
        if (addField === 0) setAlias((s) => `${s}${key.sequence}`);
        else setTarget((s) => `${s}${key.sequence}`);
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

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      {...(props.embedded
        ? { flexGrow: 1 }
        : { border: true, borderColor: T.border, padding: 1, width: "80%" })}
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={T.ink}>
          <b>Hosts (Local & SSH)</b>
        </text>
        <text fg={T.dim}>[a] add SSH host · [x] remove · [Esc] close</text>
      </box>

      {props.hosts.map((h, idx) => {
        const active = idx === selectedIdx && !adding;
        const dotColor =
          h.status === "connected" ? T.working : h.status === "connecting" ? T.warn : T.danger;
        const avail = h.harnesses
          .filter((p) => p.available)
          .map((p) => p.id)
          .join(", ");
        return (
          <box
            key={h.alias}
            flexDirection="row"
            justifyContent="space-between"
            backgroundColor={active ? T.selection : T.elevated}
            paddingLeft={1}
            paddingRight={1}
          >
            <text fg={active ? T.ink : T.dim}>
              <span fg={dotColor}>●</span> {h.alias} ({h.target})
            </text>
            <text fg={T.muted}>
              {h.status}
              {h.rttMs !== undefined ? ` · ${h.rttMs}ms` : ""}
              {avail ? ` · ${avail}` : ""}
            </text>
          </box>
        );
      })}

      {adding ? (
        <box flexDirection="column" marginTop={1} border borderColor={T.border} padding={1}>
          <text fg={T.ink}>Add Remote SSH Host</text>
          <text fg={addField === 0 ? T.ink : T.dim}>
            {addField === 0 ? "▸ " : "  "}Alias: {alias || "(e.g. mini)"}
          </text>
          <text fg={addField === 1 ? T.ink : T.dim}>
            {addField === 1 ? "▸ " : "  "}Target: {target || "(e.g. user@mini.tailnet)"}
          </text>
          <text fg={T.muted}>{busy ? "Bootstrapping..." : "Tab switch · Enter add"}</text>
        </box>
      ) : null}

      {error ? (
        <box marginTop={1}>
          <text fg={T.danger}>{error}</text>
        </box>
      ) : null}
    </box>
  );
}
