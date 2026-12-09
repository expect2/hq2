import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useMemo, useRef, useState } from "react";
import {
  DEFAULT_MAX_HELPERS_PER_AGENT,
  EFFORT_LEVELS,
  MAX_MAX_HELPERS_PER_AGENT,
  MIN_MAX_HELPERS_PER_AGENT,
  type AgentSession,
  type EphemeralEffortSetting,
  type HarnessId,
  type Team,
  type TriStateToggle,
  type UpdateTeamSettingsParams,
} from "../../shared/protocol.js";
import { useWindowSize } from "../session.js";
import {
  CycleValue,
  DIALOG_CHROME_COLS,
  DialogFooter,
  DialogFrame,
  dialogWidth,
  ErrorLine,
  FieldRow,
  InputFieldRow,
  Note,
} from "./dialog.js";

export interface TeamSettingsModalProps {
  team: Team;
  /** Distinct harnesses of persistent members in this team (enables per-harness helper model rows). */
  teamHarnesses?: HarnessId[];
  /** Number of currently active (`state !== "done"`) helpers in this team pool. */
  activeHelpersCount?: number;
  /** Effective global setting for Antigravity hq2 MCP tool auto-approval (default: true). */
  globalAgyAutoApproveHq2Tools?: boolean;
  /** Persistent team members (enables manual point person selector when `onSetPointPerson` is provided). */
  teamMembers?: AgentSession[];
  /** Current manual point person override session ID for this team (undefined = auto ranking). */
  pointPersonOverrideId?: string;
  /** Available cooperation-model template names (enables cooperation mode selector). */
  availableTemplates?: string[];
  onSetPointPerson?(sessionId: string | null): Promise<void>;
  onUpdateTeamTemplate?(templateName: string | null): Promise<void>;
  onUpdateTeamContext?(context: string): Promise<void>;
  onSave(params: UpdateTeamSettingsParams): Promise<void>;
  onClose(): void;
}

const SUBAGENT_CYCLE: TriStateToggle[] = ["inherit", "on", "off"];
const MAX_HELPERS_CYCLE: Array<number | null> = [
  null,
  ...Array.from(
    { length: MAX_MAX_HELPERS_PER_AGENT - MIN_MAX_HELPERS_PER_AGENT + 1 },
    (_, i) => MIN_MAX_HELPERS_PER_AGENT + i,
  ),
];
const EFFORT_CYCLE: EphemeralEffortSetting[] = ["inherit", ...EFFORT_LEVELS];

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

function formatMaxHelpersLabel(value: number | null): string {
  return value === null ? `default (${DEFAULT_MAX_HELPERS_PER_AGENT})` : String(value);
}

function formatEphemeralEffortLabel(value: EphemeralEffortSetting): string {
  return value === "inherit" ? "inherit (starter)" : value;
}

function formatAgyAutoApproveLabel(
  value: TriStateToggle,
  globalEnabled: boolean,
): string {
  if (value === "on") return "on";
  if (value === "off") return "off";
  return `default (matches global: ${globalEnabled ? "on" : "off"})`;
}

/**
 * Team Settings dialog: configures team-level subagents and helper defaults
 * (subagents, per-team limit, reasoning effort, and per-harness model overrides).
 */
export function TeamSettingsModal(props: TeamSettingsModalProps) {
  const { columns } = useWindowSize();
  const harnesses = useMemo(() => {
    const ordered: HarnessId[] = [];
    const seen = new Set<string>();
    for (const h of [
      ...(props.teamHarnesses ?? []),
      ...(Object.keys(props.team.ephemeralModels ?? {}) as HarnessId[]),
    ]) {
      if (h && !seen.has(h)) {
        seen.add(h);
        ordered.push(h);
      }
    }
    return ordered;
  }, [props.teamHarnesses, props.team.ephemeralModels]);

  const initSubIdx = Math.max(
    0,
    SUBAGENT_CYCLE.indexOf(props.team.subagents ?? "inherit"),
  );
  const initEphIdx = Math.max(
    0,
    SUBAGENT_CYCLE.indexOf(props.team.ephemeralSubagents ?? "inherit"),
  );
  const initMaxIdx = Math.max(
    0,
    MAX_HELPERS_CYCLE.indexOf(props.team.ephemeralMaxPerTeam ?? props.team.ephemeralMaxPerAgent ?? null),
  );
  const initEffIdx = Math.max(
    0,
    EFFORT_CYCLE.indexOf(props.team.ephemeralEffort ?? "inherit"),
  );
  const initAgyIdx = Math.max(
    0,
    SUBAGENT_CYCLE.indexOf(props.team.agyAutoApproveHq2Tools ?? "inherit"),
  );
  const initModels: Record<string, string> = {};
  for (const h of harnesses) {
    initModels[h] = props.team.ephemeralModels?.[h] ?? "";
  }

  const [focused, setFocused] = useState(0);
  const focusedRef = useRef(0);
  const [subIdx, setSubIdx] = useState(initSubIdx);
  const subIdxRef = useRef(initSubIdx);
  const [ephIdx, setEphIdx] = useState(initEphIdx);
  const ephIdxRef = useRef(initEphIdx);
  const [maxIdx, setMaxIdx] = useState(initMaxIdx);
  const maxIdxRef = useRef(initMaxIdx);
  const [effIdx, setEffIdx] = useState(initEffIdx);
  const effIdxRef = useRef(initEffIdx);
  const [agyIdx, setAgyIdx] = useState(initAgyIdx);
  const agyIdxRef = useRef(initAgyIdx);
  const [modelValues, setModelValues] = useState<Record<string, string>>(initModels);
  const modelValuesRef = useRef<Record<string, string>>(initModels);
  const inputRefs = useRef<Record<string, { current: InputRenderable | null }>>({});
  const getInputRef = (h: string) => {
    if (!inputRefs.current[h]) {
      inputRefs.current[h] = { current: null };
    }
    return inputRefs.current[h]!;
  };
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  // Optional trailing fields (always placed AFTER `harnesses` so existing indices 0..4+harnesses never shift).
  const hasPointPersonField = Boolean(props.onSetPointPerson);
  const pointPersonChoices = useMemo<Array<{ id: string | null; label: string }>>(() => {
    const members = props.teamMembers ?? [];
    return [
      { id: null, label: "auto (ranking)" },
      ...members.map((m) => ({ id: m.id, label: m.name })),
    ];
  }, [props.teamMembers]);
  const initPpIdx = Math.max(
    0,
    pointPersonChoices.findIndex((c) => c.id === (props.pointPersonOverrideId ?? null)),
  );
  const [ppIdx, setPpIdx] = useState(initPpIdx);
  const ppIdxRef = useRef(initPpIdx);

  const hasTemplateField = Boolean(props.onUpdateTeamTemplate);
  const templateChoices = useMemo<Array<string | null>>(() => {
    const names = Array.from(
      new Set([
        ...(props.availableTemplates ?? []),
        ...(props.team.templateName ? [props.team.templateName] : []),
      ]),
    );
    return [null, ...names];
  }, [props.availableTemplates, props.team.templateName]);
  const initTmplIdx = Math.max(
    0,
    templateChoices.indexOf(props.team.templateName ?? null),
  );
  const [tmplIdx, setTmplIdx] = useState(initTmplIdx);
  const tmplIdxRef = useRef(initTmplIdx);

  const hasContextField = Boolean(props.onUpdateTeamContext);
  const [contextText, setContextText] = useState(props.team.context ?? "");
  const contextTextRef = useRef(props.team.context ?? "");
  const contextInputRef = useRef<InputRenderable | null>(null);
  const getLiveContextText = () =>
    contextInputRef.current && !contextInputRef.current.isDestroyed && contextInputRef.current.focused
      ? contextInputRef.current.value
      : contextTextRef.current;

  const cyclerCount = 5;
  const ppRowIdx = hasPointPersonField ? cyclerCount + harnesses.length : -1;
  const tmplRowIdx = hasTemplateField ? cyclerCount + harnesses.length + (hasPointPersonField ? 1 : 0) : -1;
  const contextRowIdx = hasContextField
    ? cyclerCount + harnesses.length + (hasPointPersonField ? 1 : 0) + (hasTemplateField ? 1 : 0)
    : -1;
  const fieldCount =
    cyclerCount +
    harnesses.length +
    (hasPointPersonField ? 1 : 0) +
    (hasTemplateField ? 1 : 0) +
    (hasContextField ? 1 : 0);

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

  const cycleMax = (delta: number) => {
    const norm = ((maxIdxRef.current + delta) % MAX_HELPERS_CYCLE.length + MAX_HELPERS_CYCLE.length) % MAX_HELPERS_CYCLE.length;
    maxIdxRef.current = norm;
    setMaxIdx(norm);
  };

  const cycleEff = (delta: number) => {
    const norm = ((effIdxRef.current + delta) % EFFORT_CYCLE.length + EFFORT_CYCLE.length) % EFFORT_CYCLE.length;
    effIdxRef.current = norm;
    setEffIdx(norm);
  };

  const cycleAgy = (delta: number) => {
    const norm = ((agyIdxRef.current + delta) % SUBAGENT_CYCLE.length + SUBAGENT_CYCLE.length) % SUBAGENT_CYCLE.length;
    agyIdxRef.current = norm;
    setAgyIdx(norm);
  };

  const cyclePointPerson = (delta: number) => {
    const n = pointPersonChoices.length;
    if (n === 0) return;
    const norm = ((ppIdxRef.current + delta) % n + n) % n;
    ppIdxRef.current = norm;
    setPpIdx(norm);
  };

  const cycleTemplate = (delta: number) => {
    const n = templateChoices.length;
    if (n === 0) return;
    const norm = ((tmplIdxRef.current + delta) % n + n) % n;
    tmplIdxRef.current = norm;
    setTmplIdx(norm);
  };

  useKeyboard((key) => {
    const f = focusedRef.current;
    const isHarnessInput = f >= cyclerCount && f < cyclerCount + harnesses.length;
    const isContextInput = hasContextField && f === contextRowIdx;
    const onTextRow = isHarnessInput || isContextInput;
    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    if (key.name === "up" || (!onTextRow && key.sequence === "k")) {
      key.preventDefault();
      moveFocus(f - 1);
      return;
    }
    if (key.name === "down" || key.name === "tab" || (!onTextRow && key.sequence === "j")) {
      key.preventDefault();
      moveFocus(f + 1);
      return;
    }
    if (!onTextRow && key.name === "left") {
      key.preventDefault();
      if (f === 0) cycleSub(-1);
      else if (f === 1) cycleEph(-1);
      else if (f === 2) cycleMax(-1);
      else if (f === 3) cycleEff(-1);
      else if (f === 4) cycleAgy(-1);
      else if (hasPointPersonField && f === ppRowIdx) cyclePointPerson(-1);
      else if (hasTemplateField && f === tmplRowIdx) cycleTemplate(-1);
      return;
    }
    if (!onTextRow && (key.name === "right" || key.name === "space")) {
      key.preventDefault();
      if (f === 0) cycleSub(1);
      else if (f === 1) cycleEph(1);
      else if (f === 2) cycleMax(1);
      else if (f === 3) cycleEff(1);
      else if (f === 4) cycleAgy(1);
      else if (hasPointPersonField && f === ppRowIdx) cyclePointPerson(1);
      else if (hasTemplateField && f === tmplRowIdx) cycleTemplate(1);
      return;
    }
    if (isContextInput && !contextInputRef.current?.focused) {
      if (key.name === "backspace") {
        const next = getLiveContextText().slice(0, -1);
        contextTextRef.current = next;
        setContextText(next);
        return;
      }
      if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta && key.name !== "return" && key.name !== "kpenter") {
        const next = `${getLiveContextText()}${key.sequence}`;
        contextTextRef.current = next;
        setContextText(next);
        return;
      }
    }
    if ((key.name === "return" || key.name === "kpenter") && !submittingRef.current) {
      key.preventDefault();
      submittingRef.current = true;
      setSubmitting(true);
      setError(null);
      const subagents = SUBAGENT_CYCLE[subIdxRef.current] ?? "inherit";
      const ephemeralSubagents = SUBAGENT_CYCLE[ephIdxRef.current] ?? "inherit";
      const ephemeralMaxPerTeam = MAX_HELPERS_CYCLE[maxIdxRef.current] ?? null;
      const ephemeralEffort = EFFORT_CYCLE[effIdxRef.current] ?? "inherit";
      const agyAutoApproveHq2Tools = SUBAGENT_CYCLE[agyIdxRef.current] ?? "inherit";
      const initialAgy = props.team.agyAutoApproveHq2Tools ?? "inherit";
      const includeAgy =
        agyAutoApproveHq2Tools !== initialAgy || props.team.agyAutoApproveHq2Tools !== undefined;
      const ephemeralModels: Partial<Record<HarnessId, string | null>> = {};
      for (const h of harnesses) {
        const raw = (modelValuesRef.current[h] ?? "").trim();
        ephemeralModels[h] = raw ? raw : null;
      }
      const nextPointPersonId = pointPersonChoices[ppIdxRef.current]?.id ?? null;
      const prevPointPersonId = props.pointPersonOverrideId ?? null;
      const nextTemplateName = templateChoices[tmplIdxRef.current] ?? null;
      const prevTemplateName = props.team.templateName ?? null;
      const nextContext = getLiveContextText().trim();
      const prevContext = (props.team.context ?? "").trim();

      const run = async () => {
        await props.onSave({
          target: props.team.id,
          subagents,
          ephemeralSubagents,
          ephemeralMaxPerTeam,
          ephemeralEffort,
          ...(includeAgy ? { agyAutoApproveHq2Tools } : {}),
          ...(harnesses.length > 0 ? { ephemeralModels } : {}),
        });
        if (props.onSetPointPerson && nextPointPersonId !== prevPointPersonId) {
          await props.onSetPointPerson(nextPointPersonId);
        }
        if (props.onUpdateTeamTemplate && nextTemplateName !== prevTemplateName) {
          await props.onUpdateTeamTemplate(nextTemplateName);
        }
        if (props.onUpdateTeamContext && nextContext !== prevContext) {
          await props.onUpdateTeamContext(nextContext);
        }
      };

      void run()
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
  const ephemeralMaxPerTeam = MAX_HELPERS_CYCLE[maxIdx] ?? null;
  const effectiveMaxHelpers = ephemeralMaxPerTeam ?? DEFAULT_MAX_HELPERS_PER_AGENT;
  const activeHelpers = Math.max(0, Math.floor(props.activeHelpersCount ?? 0));
  const ephemeralEffort = EFFORT_CYCLE[effIdx] ?? "inherit";
  const agyAutoApproveHq2Tools = SUBAGENT_CYCLE[agyIdx] ?? "inherit";
  const globalAgyAutoApprove = props.globalAgyAutoApproveHq2Tools !== false;
  const frameW = dialogWidth(columns, 86, 54);
  const innerW = frameW - DIALOG_CHROME_COLS;
  const labelW = Math.min(31, Math.max(20, Math.floor(innerW * 0.5)));
  const valueW = Math.max(12, innerW - labelW - 2);
  const agyLabelW = Math.min(43, Math.max(labelW, innerW - 24));
  const agyValueW = Math.max(10, innerW - agyLabelW - 2);

  return (
    <DialogFrame title={`Team Settings → #${props.team.name}`} width={frameW}>
      <FieldRow label="Subagents" labelWidth={labelW} focused={focused === 0}>
        <CycleValue
          value={formatTeamSubagentsLabel(subagents)}
          focused={focused === 0}
          width={valueW}
        />
      </FieldRow>
      <FieldRow label="Helpers may use subagents" labelWidth={labelW} focused={focused === 1}>
        <CycleValue
          value={formatEphemeralSubagentsLabel(ephemeralSubagents, subagents)}
          focused={focused === 1}
          width={valueW}
        />
      </FieldRow>
      <FieldRow label="Helpers per team" labelWidth={labelW} focused={focused === 2}>
        <CycleValue
          value={formatMaxHelpersLabel(ephemeralMaxPerTeam)}
          note={`· ${activeHelpers} of ${effectiveMaxHelpers} active`}
          focused={focused === 2}
          width={valueW}
        />
      </FieldRow>
      <FieldRow label="Helper default effort" labelWidth={labelW} focused={focused === 3}>
        <CycleValue
          value={formatEphemeralEffortLabel(ephemeralEffort)}
          focused={focused === 3}
          width={valueW}
        />
      </FieldRow>
      <FieldRow
        label="Antigravity & Grok: post without asking"
        labelWidth={agyLabelW}
        focused={focused === 4}
      >
        <CycleValue
          value={formatAgyAutoApproveLabel(agyAutoApproveHq2Tools, globalAgyAutoApprove)}
          focused={focused === 4}
          width={agyValueW}
        />
      </FieldRow>
      {harnesses.length > 0 ? (
        harnesses.map((h, i) => {
          const rowIdx = cyclerCount + i;
          return (
            <InputFieldRow
              key={h}
              label={`Helper model (${h})`}
              labelWidth={labelW}
              focused={focused === rowIdx}
              value={modelValues[h] ?? ""}
              onChange={(next) => {
                const updated = { ...modelValuesRef.current, [h]: next };
                modelValuesRef.current = updated;
                setModelValues(updated);
              }}
              placeholder="inherit (starter)"
              inputRef={getInputRef(h)}
            />
          );
        })
      ) : (
        <Note
          text="Add an agent to this team to set per-harness helper models."
          width={innerW}
        />
      )}

      {hasPointPersonField ? (
        <FieldRow label="Manual point person" labelWidth={labelW} focused={focused === ppRowIdx}>
          <CycleValue
            value={pointPersonChoices[ppIdx]?.label ?? "auto (ranking)"}
            focused={focused === ppRowIdx}
            width={valueW}
          />
        </FieldRow>
      ) : null}
      {hasTemplateField ? (
        <FieldRow label="Cooperation mode" labelWidth={labelW} focused={focused === tmplRowIdx}>
          <CycleValue
            value={templateChoices[tmplIdx] ?? "none"}
            focused={focused === tmplRowIdx}
            width={valueW}
          />
        </FieldRow>
      ) : null}
      {hasContextField ? (
        <InputFieldRow
          label="Team context"
          labelWidth={labelW}
          focused={focused === contextRowIdx}
          value={contextText}
          onChange={(next) => {
            contextTextRef.current = next;
            setContextText(next);
          }}
          placeholder="(shared team instructions)"
          inputRef={contextInputRef}
        />
      ) : null}

      <Note
        text="Board replies, posts, messages and artifacts by Antigravity & Grok. Everything else still asks."
        width={innerW}
      />
      <Note
        text="For new helpers. An agent can still pick a model or effort per helper. Helpers can't start helpers."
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
