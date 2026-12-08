import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import { T } from "../tokens.js";
import { ModalOverlay } from "../ui/ModalOverlay.js";

interface ConsentDialogProps {
  title: string;
  details: string;
  choices: { key: string; label: string }[];
  pending: boolean;
  columns: number;
  rows: number;
  onChoose: (key: string) => Promise<void>;
  onClose: () => void;
}

export function ConsentDialog({ title, details, choices, pending, columns, rows, onChoose, onClose }: ConsentDialogProps) {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  const scroll = useRef<ScrollBoxRenderable | null>(null);
  async function choose(key: string) {
    if (!pending || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await onChoose(key);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  useKeyboard((key) => {
    if (key.ctrl || key.meta) return;
    key.preventDefault();
    key.stopPropagation();
    if (key.name === "escape" && !inFlight.current) onClose();
    else if (key.name === "pageup" || key.name === "pagedown") {
      const pane = scroll.current;
      if (pane && !pane.isDestroyed) pane.scrollBy((key.name === "pageup" ? -1 : 1) * Math.max(1, pane.viewport.height - 1));
    } else if (choices.some((choice) => choice.key === key.sequence)) void choose(key.sequence);
  });

  const width = Math.min(82, columns - 4);
  return (
    <ModalOverlay title={title} width={width}
      closeHint="" tone={pending ? "warn" : "neutral"}
      footerHints={[{ key: "PgUp/PgDn", label: "scroll" }, { key: "esc", label: pending ? "leave pending" : "close" }]}>
      <scrollbox ref={scroll} maxHeight={Math.max(4, rows - 11)}>
        <text fg={T.ink} wrapMode="word">{details}</text>
      </scrollbox>
      {error ? <text fg={T.danger}>{error}</text> : null}
      {busy ? <text fg={T.dim}>Working…</text> : !pending ? <text fg={T.warn}>This request has expired or was replaced.</text> : (
        <box flexDirection="row" flexWrap="wrap" gap={2} marginTop={1}>
          {choices.map(({ key, label }) => (
            <text key={key} onMouseDown={() => void choose(key)}>
              <span fg={T.focus}>{key}</span> <span fg={T.ink}>{label}</span>
            </text>
          ))}
        </box>
      )}
    </ModalOverlay>
  );
}
