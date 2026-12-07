import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type { Team, TriStateToggle, UpdateTeamSettingsParams } from "../../shared/protocol.js";
import { useWindowSize } from "../session.js";
import {
  CycleValue,
  DIALOG_CHROME_COLS,
  DialogFooter,
  DialogFrame,
  dialogWidth,
  ErrorLine,
  FieldRow,
  Note,
} from "./dialog.js";

export interface TeamSettingsModalProps {
  team: Team;
  onSave(params: UpdateTeamSettingsParams): Promise<void>;
  onClose(): void;
}

const SUBAGENT_CYCLE: TriStateToggle[] = ["inherit", "on", "off"];

function formatTeamSubagentsLabel(value: TriStateToggle): string {
  if (value === "on") return "on";
  if (value === "off") return "off";
  return "default (on)";
}

function formatEphemeralSubagentsLabel(
  value: TriStateToggle,
  teamSubagents: TriStateToggle,
): string {
  if (value === "on") return "on";
  if (value === "off") return "off";
  const resolved = teamSubagents === "off" ? "off" : "on";
  return `default (matches team: ${resolved})`;
}

/**
 * Team Settings dialog: configures team-level subagents and whether ephemeral
 * agents spawned via `hq2 spawn` may use their harness's native subagents.
 */
export function TeamSettingsModal(props: TeamSettingsModalProps) {
  const { columns } = useWindowSize();
  const initSubIdx = Math.max(
    0,
    SUBAGENT_CYCLE.indexOf(props.team.subagents ?? "inherit"),
  );
  const initEphIdx = Math.max(
    0,
    SUBAGENT_CYCLE.indexOf(props.team.ephemeralSubagents ?? "inherit"),
  );

  const [focused, setFocused] = useState(0);
  const focusedRef = useRef(0);
  const [subIdx, setSubIdx] = useState(initSubIdx);
  const subIdxRef = useRef(initSubIdx);
  const [ephIdx, setEphIdx] = useState(initEphIdx);
  const ephIdxRef = useRef(initEphIdx);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const fieldCount = 2;

  const moveFocus = (next: number) => {
    const norm = ((next % fieldCount) + fieldCount) % fieldCount;
    focusedRef.current = norm;
    setFocused(norm);
  };

  const cycleSub = (delta: number) => {
    const norm = ((subIdxRef.current + delta) % SUBAGENT_CYCLE.length + SUBAGENT_CYCLE.length) % SUBAGENT_CYCLE.length;
    subIdxRef.current = norm;
    setSubIdx(norm);
  };

  const cycleEph = (delta: number) => {
    const norm = ((ephIdxRef.current + delta) % SUBAGENT_CYCLE.length + SUBAGENT_CYCLE.length) % SUBAGENT_CYCLE.length;
    ephIdxRef.current = norm;
    setEphIdx(norm);
  };

  useKeyboard((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    if (key.name === "up" || key.sequence === "k") {
      key.preventDefault();
      moveFocus(focusedRef.current - 1);
      return;
    }
    if (key.name === "down" || key.name === "tab" || key.sequence === "j") {
      key.preventDefault();
      moveFocus(focusedRef.current + 1);
      return;
    }
    if (key.name === "left") {
      key.preventDefault();
      if (focusedRef.current === 0) cycleSub(-1);
      else cycleEph(-1);
      return;
    }
    if (key.name === "right" || key.name === "space") {
      key.preventDefault();
      if (focusedRef.current === 0) cycleSub(1);
      else cycleEph(1);
      return;
    }
    if ((key.name === "return" || key.name === "kpenter") && !submittingRef.current) {
      key.preventDefault();
      submittingRef.current = true;
      setSubmitting(true);
      setError(null);
      const subagents = SUBAGENT_CYCLE[subIdxRef.current] ?? "inherit";
      const ephemeralSubagents = SUBAGENT_CYCLE[ephIdxRef.current] ?? "inherit";
      void props
        .onSave({
          target: props.team.id,
          subagents,
          ephemeralSubagents,
        })
        .then(() => props.onClose())
        .catch((err) => {
          submittingRef.current = false;
          setSubmitting(false);
          setError(err instanceof Error ? err.message : String(err));
        });
    }
  });

  const subagents = SUBAGENT_CYCLE[subIdx] ?? "inherit";
  const ephemeralSubagents = SUBAGENT_CYCLE[ephIdx] ?? "inherit";
  const frameW = dialogWidth(columns, 90, 58);
  const innerW = frameW - DIALOG_CHROME_COLS;
  const labelW = 36;
  const valueW = Math.max(12, innerW - labelW - 2);

  return (
    <DialogFrame title={`Team Settings → #${props.team.name}`} width={frameW}>
      <FieldRow label="Subagents" labelWidth={labelW} focused={focused === 0}>
        <CycleValue
          value={formatTeamSubagentsLabel(subagents)}
          focused={focused === 0}
          width={valueW}
        />
      </FieldRow>
      <FieldRow label="Ephemeral agents may use subagents" labelWidth={labelW} focused={focused === 1}>
        <CycleValue
          value={formatEphemeralSubagentsLabel(ephemeralSubagents, subagents)}
          focused={focused === 1}
          width={valueW}
        />
      </FieldRow>

      <Note
        text="Enforced by harness flags and stated in each ephemeral agent's prompt. Ephemeral agents can never run hq2 spawn."
        width={innerW}
      />

      <ErrorLine text={error} />

      <DialogFooter
        width={innerW}
        busy={submitting}
        busyLabel="Saving team settings…"
        hints={[
          { key: "↑↓", label: "move", priority: 2 },
          { key: "←→", label: "toggle", priority: 3 },
          { key: "↵", label: "save", priority: 4 },
          { key: "esc", label: "cancel", priority: 1 },
        ]}
      />
    </DialogFrame>
  );
}
