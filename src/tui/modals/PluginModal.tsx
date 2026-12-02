import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type { InstalledPluginStatus } from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste } from "../session.js";
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";

export interface PluginModalProps {
  plugins: InstalledPluginStatus[];
  embedded?: boolean;
  active?: boolean;
  onToggle(id: string, enabled: boolean): Promise<void>;
  onRemove(id: string): Promise<void>;
  onInstall(spec: string): Promise<void>;
  onClose(): void;
}

export function PluginModal(props: PluginModalProps) {
  const app = useApp();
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

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      {...(props.embedded
        ? { flexGrow: 1 }
        : { border: true, borderColor: T.border, padding: 1, width: "84%" })}
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={T.ink}>
          <b>Installed Plugins</b>
        </text>
        <text fg={T.dim}>[i] install · [Space] toggle · [x] remove · [Esc] close</text>
      </box>

      {props.plugins.length === 0 ? (
        <text fg={T.dim}>
          No plugins installed. Run `hq2 plugin install owner/repo` or press [i].
        </text>
      ) : (
        props.plugins.map((p, idx) => {
          const active = idx === selectedIdx && !installing;
          const color =
            p.state === "active" ? T.working : p.state === "error" ? T.danger : T.muted;
          const shaShort = p.commitSha ? p.commitSha.slice(0, 7) : p.linked ? "linked" : "local";
          return (
            <box
              key={p.id}
              flexDirection="row"
              justifyContent="space-between"
              backgroundColor={active ? T.selection : T.elevated}
              paddingLeft={1}
              paddingRight={1}
            >
              <text fg={active ? T.ink : T.dim}>
                <span fg={color}>●</span> {p.id} v{p.version} ({p.host})
              </text>
              <text fg={T.muted}>
                {shaShort}
                {p.contributes?.templates ? ` · tpl:${p.contributes.templates}` : ""}
                {p.contributes?.systemTemplates ? ` · sys:${p.contributes.systemTemplates}` : ""} · perms:{" "}
                {p.permissions.join(",") || "none"}
              </text>
            </box>
          );
        })
      )}

      {installing ? (
        <box flexDirection="column" marginTop={1} border borderColor={T.border} padding={1}>
          <text fg={T.ink}>Install Plugin (owner/repo[#ref] or ./local/path)</text>
          <box flexDirection="row" height={1}>
            <text fg={T.working} width={2} height={1} wrapMode="none">
              {"▸ "}
            </text>
            <SingleLineInput
              value={spec}
              onChange={setSpec}
              focused={props.active !== false && installing}
              placeholder="owner/repo or ./local/path"
              backgroundColor={T.elevated}
              focusedBackgroundColor={T.elevated}
              inputRef={specInputRef}
            />
          </box>
          <text fg={T.muted}>{busy ? "Installing..." : "Enter install · Esc cancel"}</text>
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
