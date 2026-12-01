import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type { Team } from "../../shared/protocol.js";
import type { TeamTemplate } from "../../shared/templates.js";
import { T, truncate } from "../tokens.js";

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

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      padding={1}
      width="82%"
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={T.ink}>
          <b>Cooperation Model → {props.team.name}</b>
        </text>
        <text fg={T.dim}>[Esc] cancel</text>
      </box>

      <box flexDirection="column" gap={0}>
        {options.map((opt, idx) => {
          const isSel = idx === selectedIdx;
          const isCurrent = opt.value === (props.team.templateName ?? null);
          const roleHint = opt.roles.length > 0 ? ` · roles: ${opt.roles.join(", ")}` : "";
          return (
            <box
              key={opt.label}
              flexDirection="column"
              backgroundColor={isSel ? T.selection : T.elevated}
              paddingLeft={1}
              paddingRight={1}
            >
              <text fg={isSel ? T.ink : T.dim} wrapMode="none" height={1}>
                {isSel ? "▸ " : "  "}
                <b>{opt.label}</b>
                {isCurrent ? <span fg={T.working}> (current)</span> : null}
                {roleHint ? <span fg={T.muted}>{roleHint}</span> : null}
              </text>
              <text fg={isSel ? T.dim : T.muted} wrapMode="none" height={1}>
                {"    "}
                {truncate(opt.description, 88)}
              </text>
            </box>
          );
        })}
      </box>

      {error ? (
        <box marginTop={1}>
          <text fg={T.danger}>{error}</text>
        </box>
      ) : null}

      <box marginTop={1} flexDirection="row" justifyContent="space-between">
        <text fg={T.muted}>↑/↓ select · Enter apply (updates persistent rules & posts notice)</text>
        <text fg={submitting ? T.warn : T.working}>
          {submitting ? "Updating..." : "[Enter] Switch Model"}
        </text>
      </box>
    </box>
  );
}
