import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type { Team } from "../../shared/protocol.js";
import type { TeamTemplate } from "../../shared/templates.js";
import { useWindowSize } from "../session.js";
import { truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { Scrollbar } from "../ui/Feedback.js";
import {
  DIALOG_CHROME_COLS,
  DIALOG_CHROME_ROWS,
  DialogFooter,
  DialogFrame,
  dialogWidth,
  ErrorLine,
  ListRow,
  windowStart,
} from "./dialog.js";

export interface TeamModeModalProps {
  team: Team;
  templates: TeamTemplate[];
  onSelect(templateName: string | null): Promise<void>;
  onClose(): void;
}

type ModeOption = {
  value: string | null;
  label: string;
  description: string;
  roles: string[];
};

export function TeamModeModal(props: TeamModeModalProps) {
  const { columns, rows } = useWindowSize();
  const options: ModeOption[] = [
    {
      value: null,
      label: "none",
      description: "Freeform — no cooperation model template (shared domain context only)",
      roles: [],
    },
    ...props.templates.map((tpl) => ({
      value: tpl.name,
      label: tpl.name,
      description: tpl.description || "Custom cooperation model",
      roles: tpl.suggestedRoles,
    })),
  ];

  const currentIdx = Math.max(
    0,
    options.findIndex((o) => o.value === (props.team.templateName ?? null)),
  );
  const [selectedIdx, setSelectedIdx] = useState(currentIdx);
  const selectedIdxRef = useRef(currentIdx);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateSelectedIdx = (next: number) => {
    const normalized = ((next % options.length) + options.length) % options.length;
    selectedIdxRef.current = normalized;
    setSelectedIdx(normalized);
  };

  useKeyboard((key) => {
    if (key.name === "escape") {
      props.onClose();
      return;
    }
    if (key.name === "up" || key.sequence === "k") {
      updateSelectedIdx(selectedIdxRef.current - 1);
      return;
    }
    if (key.name === "down" || key.sequence === "j") {
      updateSelectedIdx(selectedIdxRef.current + 1);
      return;
    }
    if (key.name === "return" && !submitting) {
      const chosen = options[selectedIdxRef.current];
      if (!chosen) return;
      setSubmitting(true);
      setError(null);
      void props
        .onSelect(chosen.value)
        .then(() => props.onClose())
        .catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
          setSubmitting(false);
        });
    }
  });

  const frameW = dialogWidth(columns, 100, 50);
  const innerW = frameW - DIALOG_CHROME_COLS;
  // Each option takes 2 rows; reserve footer (2) + error (2).
  const maxListRows = Math.max(2, rows - 2 - DIALOG_CHROME_ROWS - 2 - (error ? 3 : 0));
  const visibleCount = Math.max(1, Math.floor(maxListRows / 2));
  const start = windowStart(options.length, visibleCount, selectedIdx);
  const visible = options.slice(start, start + visibleCount);
  const scrollable = options.length > visibleCount;
  const textW = Math.max(8, innerW - 2 - (scrollable ? 2 : 0));

  return (
    <DialogFrame title={`Cooperation Model → ${props.team.name}`} width={frameW}>
      <box flexDirection="row" gap={1} flexShrink={0}>
        <box flexDirection="column" flexGrow={1}>
          {visible.map((opt, i) => {
            const idx = start + i;
            const isSel = idx === selectedIdx;
            const isCurrent = opt.value === (props.team.templateName ?? null);
            const roleHint = opt.roles.length > 0 ? ` · roles: ${opt.roles.join(", ")}` : "";
            const labelW = Math.min(textW, opt.label.length);
            return (
              <ListRow key={opt.label} selected={isSel} height={2}>
                <text wrapMode="none" height={1}>
                  <span fg={isSel ? T.ink : T.dim}>
                    <b>{truncateToWidth(opt.label, textW)}</b>
                  </span>
                  {isCurrent ? <span fg={T.focus}>{" ✓ current"}</span> : null}
                  {roleHint ? (
                    <span fg={T.muted}>{truncateToWidth(roleHint, Math.max(0, textW - labelW - (isCurrent ? 10 : 0)))}</span>
                  ) : null}
                </text>
                <text fg={isSel ? T.dim : T.muted} wrapMode="none" height={1}>
                  {truncateToWidth(opt.description, textW)}
                </text>
              </ListRow>
            );
          })}
        </box>
        <Scrollbar total={options.length} visible={visibleCount} offset={start} height={visibleCount * 2} />
      </box>

      <ErrorLine text={error} />

      <DialogFooter
        width={innerW}
        busy={submitting}
        busyLabel="Updating…"
        hints={[
          { key: "↑↓", label: "select", priority: 1 },
          { key: "↵", label: "switch model", priority: 3 },
          { key: "esc", label: "cancel", priority: 2 },
        ]}
      />
    </DialogFrame>
  );
}
