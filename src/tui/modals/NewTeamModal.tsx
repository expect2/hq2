import { homedir } from "node:os";
import { join } from "node:path";
import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type {
  CreateSessionParams,
  CreateTeamParams,
  HarnessId,
  HarnessProbeResult,
  HostRuntimeState,
  PermissionMode,
  Team,
} from "../../shared/protocol.js";
import type { TeamTemplate } from "../../shared/templates.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { truncateToWidth } from "../text-wrap.js";
import { insertTextAtCursor, isCursorAtEndOfLine } from "../TextInputBox.js";
import { T } from "../tokens.js";
import type { KeyHint } from "../ui/KeyHints.js";
import { Tabs } from "../ui/Tabs.js";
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

export interface NewTeamModalProps {
  cwd: string;
  initialMode?: "team" | "solo";
  templates: TeamTemplate[];
  teams?: Team[];
  hosts: HostRuntimeState[];
  availableHarnesses: HarnessId[];
  /** Full probe results (installed + missing) so the modal can distinguish installed vs uninstalled CLIs. */
  harnesses?: HarnessProbeResult[];
  /** Preferred default harness when installed. */
  defaultHarness?: HarnessId;
  onCreateTeam(params: CreateTeamParams): Promise<void>;
  onCreateSession(params: CreateSessionParams): Promise<void>;
  onEditTemplate?(name: string): Promise<void>;
  onEditContextInEditor?(initialText: string, teamNameHint: string): Promise<string | null>;
  /**
   * Shows "Agents" and "Agent kind" right under the team name so a new team starts with its agents (default two).
   * Without it the team is created empty, as before.
   */
  withAgents?: boolean;
  onClose(): void;
}

/** Most agents a team can be created with in one go. */
const MAX_NEW_TEAM_AGENTS = 8;
/** How many agents a new team gets unless the human changes it (or the chosen template suggests roles). */
export const DEFAULT_NEW_TEAM_AGENTS = 2;

/** The agents a new team starts with: `count` agents of one kind, or of every kind in turn ("mixed"). */
export function buildNewTeamSlots(
  count: number,
  kind: HarnessId | "mixed",
  harnesses: readonly HarnessId[],
  roles: readonly string[] = [],
): CreateTeamParams["slots"] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => {
    const harness = kind === "mixed" ? (harnesses[i % Math.max(1, harnesses.length)] ?? "claude") : kind;
    const role = roles[i];
    return role ? { harness, role } : { harness };
  });
}

type TeamStartChoice =
  | { kind: "none" }
  | { kind: "copy-team"; team: Team }
  | { kind: "template"; template: TeamTemplate };

const PERM_CYCLE: PermissionMode[] = ["auto", "accept-edits", "plan", "bypass", "inherit"];

function expandUserPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

export function NewTeamModal(props: NewTeamModalProps) {
  const app = useApp();
  const { columns } = useWindowSize();
  const teamsWithContext = (props.teams ?? []).filter((t) => Boolean(t.context?.trim()));
  const startChoices: TeamStartChoice[] = [
    { kind: "none" },
    ...teamsWithContext.map((team): TeamStartChoice => ({ kind: "copy-team", team })),
    ...props.templates.map((template): TeamStartChoice => ({ kind: "template", template })),
  ];
  const hostAliases = props.hosts.map((h) => h.alias);

  const [mode, setMode] = useState<"team" | "solo">(props.initialMode ?? "team");
  const [sourceIdx, setSourceIdx] = useState(0);
  const [teamName, setTeamName] = useState("");
  const [dirText, setDirText] = useState(props.cwd);
  const [taskText, setTaskText] = useState("");
  const [contextText, setContextText] = useState("");
  const [contextEditedManually, setContextEditedManually] = useState(false);
  const [harnessIdx, setHarnessIdx] = useState(0);
  const [hostIdx, setHostIdx] = useState(0);
  const [permIdx, setPermIdx] = useState(0);
  const [agentCount, setAgentCount] = useState(DEFAULT_NEW_TEAM_AGENTS);
  const [agentCountTouched, setAgentCountTouched] = useState(false);
  const [agentKindIdx, setAgentKindIdx] = useState(0);
  const [focusedField, setFocusedField] = useState<number>(0);
  const [submitting, setSubmitting] = useState(false);
  // Set synchronously when creation starts: two Enters in one input burst must not create twice.
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const teamNameInputRef = useRef<InputRenderable | null>(null);
  const dirInputRef = useRef<InputRenderable | null>(null);
  const taskInputRef = useRef<InputRenderable | null>(null);
  const contextInputRef = useRef<InputRenderable | null>(null);

  const selectedHost = hostAliases[hostIdx % Math.max(hostAliases.length, 1)] ?? "local";
  const selectedHostState = props.hosts.find((h) => h.alias === selectedHost);
  const isRemoteSoloHost = mode === "solo" && selectedHost !== "local";
  const effectiveProbes: HarnessProbeResult[] | undefined = isRemoteSoloHost
    ? selectedHostState?.harnesses
    : props.harnesses && props.harnesses.length > 0
      ? props.harnesses
      : selectedHostState?.harnesses;
  const hasProbeInfo = Array.isArray(effectiveProbes) && effectiveProbes.length > 0;
  const probeById = new Map((effectiveProbes ?? []).map((p) => [p.id, p]));
  const rawInstalled: HarnessId[] = hasProbeInfo
    ? effectiveProbes!.filter((h) => h.available).map((h) => h.id)
    : isRemoteSoloHost
      ? []
      : props.availableHarnesses;
  const installedHarnesses: HarnessId[] =
    props.defaultHarness && rawInstalled.includes(props.defaultHarness)
      ? [props.defaultHarness, ...rawInstalled.filter((id) => id !== props.defaultHarness)]
      : rawInstalled;
  const installedSet = new Set<HarnessId>(installedHarnesses);
  const missingHarnesses: HarnessId[] = hasProbeInfo
    ? effectiveProbes!.filter((h) => !h.available).map((h) => h.id)
    : [];
  const harnesses: HarnessId[] =
    installedHarnesses.length > 0 || missingHarnesses.length > 0
      ? [...installedHarnesses, ...missingHarnesses]
      : ["claude", "agy", "grok", "codex"];
  const noInstalledHarnesses = installedHarnesses.length === 0;
  const formatMissingCliErr = (id: HarnessId): string => {
    const p = probeById.get(id);
    const name = p?.name ?? id;
    const hint = p?.installHint ?? `install "${p?.binary ?? id}" and add it to PATH`;
    const hostSuffix = isRemoteSoloHost ? ` on host "${selectedHost}"` : "";
    return `${name} isn’t installed${hostSuffix} — install with: ${hint}`;
  };

  const getLiveTeamName = () =>
    teamNameInputRef.current && !teamNameInputRef.current.isDestroyed && teamNameInputRef.current.focused
      ? teamNameInputRef.current.value
      : teamName;
  const getLiveDirText = () =>
    dirInputRef.current && !dirInputRef.current.isDestroyed && dirInputRef.current.focused
      ? dirInputRef.current.value
      : dirText;
  const getLiveTaskText = () =>
    taskInputRef.current && !taskInputRef.current.isDestroyed && taskInputRef.current.focused
      ? taskInputRef.current.value
      : taskText;
  const getLiveContextText = () =>
    contextInputRef.current && !contextInputRef.current.isDestroyed && contextInputRef.current.focused
      ? contextInputRef.current.value
      : contextText;

  const selectedChoice = startChoices[sourceIdx % startChoices.length] ?? { kind: "none" as const };
  const selectedTemplate = selectedChoice.kind === "template" ? selectedChoice.template : null;
  const selectedHarness = harnesses[harnessIdx % harnesses.length] ?? "claude";
  const selectedPerm = PERM_CYCLE[permIdx % PERM_CYCLE.length] ?? "auto";

  const hasTemplate = selectedTemplate !== null;
  // Team fields: name, [agents, agent kind], cooperation, directory, [task], context.
  const withAgents = Boolean(props.withAgents);
  const mixPool = installedHarnesses.length > 1 ? installedHarnesses : [];
  const agentKinds: Array<HarnessId | "mixed"> =
    mixPool.length > 1 ? [...harnesses, "mixed"] : [...harnesses];
  const selectedAgentKind = agentKinds[agentKindIdx % agentKinds.length] ?? "claude";
  const fieldShift = withAgents ? 2 : 0;
  const agentsFieldIdx = withAgents ? 1 : -1;
  const agentKindFieldIdx = withAgents ? 2 : -1;
  const coopFieldIdx = 1 + fieldShift;
  const dirFieldIdx = 2 + fieldShift;
  const taskFieldIdx = hasTemplate ? 3 + fieldShift : -1;
  const contextFieldIdx = (hasTemplate ? 4 : 3) + fieldShift;
  const fieldCount = mode === "team" ? contextFieldIdx + 1 : 5;

  const selectSourceIdx = (nextIdx: number) => {
    const normalized = ((nextIdx % startChoices.length) + startChoices.length) % startChoices.length;
    setSourceIdx(normalized);
    if (!contextEditedManually) {
      const nextChoice = startChoices[normalized];
      if (nextChoice?.kind === "copy-team") {
        setContextText(nextChoice.team.context?.trim() ?? "");
      } else {
        setContextText("");
      }
    }
    // A template that names roles suggests one agent per role, unless the human already chose a number.
    if (withAgents && !agentCountTouched) {
      const nextChoice = startChoices[normalized];
      const roles = nextChoice?.kind === "template" ? nextChoice.template.suggestedRoles : [];
      setAgentCount(roles.length > 0 ? Math.min(MAX_NEW_TEAM_AGENTS, roles.length) : DEFAULT_NEW_TEAM_AGENTS);
    }
  };

  const submit = async () => {
    if (submittingRef.current) return;
    setError(null);
    const liveDir = getLiveDirText();
    const liveTeamName = getLiveTeamName();
    const liveTask = getLiveTaskText();
    const liveContext = getLiveContextText();
    const effectiveCwd = expandUserPath(liveDir) || props.cwd;
    if (mode === "team") {
      if (!liveTeamName.trim()) {
        setError("Team name is required.");
        return;
      }
      if (selectedTemplate?.taskRequirement === "required" && !liveTask.trim()) {
        setError(`Template "${selectedTemplate.name}" requires a task prompt.`);
        return;
      }
      if (withAgents && agentCount > 0 && selectedAgentKind !== "mixed" && !installedSet.has(selectedAgentKind) && (hasProbeInfo || noInstalledHarnesses)) {
        setError(formatMissingCliErr(selectedAgentKind));
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      try {
        const finalContext =
          liveContext.trim() ||
          (selectedChoice.kind === "copy-team" ? selectedChoice.team.context?.trim() : undefined) ||
          undefined;
        await props.onCreateTeam({
          name: liveTeamName.trim(),
          templateName: selectedTemplate?.name,
          task: hasTemplate ? liveTask.trim() || undefined : undefined,
          context: finalContext,
          cwd: effectiveCwd,
          slots: withAgents
            ? buildNewTeamSlots(
                agentCount,
                selectedAgentKind,
                mixPool.length > 0 ? mixPool : harnesses,
                selectedTemplate?.suggestedRoles ?? [],
              )
            : [],
        });
        props.onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    } else {
      if (!installedSet.has(selectedHarness) && (hasProbeInfo || noInstalledHarnesses)) {
        setError(formatMissingCliErr(selectedHarness));
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      try {
        await props.onCreateSession({
          harness: selectedHarness,
          host: selectedHost,
          cwd: effectiveCwd,
          prompt: liveTask.trim() || undefined,
          settings: { permissions: selectedPerm },
        });
        props.onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const applyPaste = (raw: string) => {
    if (mode === "team") {
      if (focusedField === 0) {
        const clean = sanitizePastedText(raw, { singleLine: true });
        if (clean && !insertTextAtCursor(teamNameInputRef.current, clean)) {
          setTeamName((s) => `${s}${clean}`);
        }
      } else if (focusedField === dirFieldIdx) {
        const clean = sanitizePastedText(raw, { singleLine: true });
        if (clean && !insertTextAtCursor(dirInputRef.current, clean)) {
          setDirText((s) => `${s}${clean}`);
        }
      } else if (hasTemplate && focusedField === taskFieldIdx) {
        const clean = sanitizePastedText(raw, { singleLine: true });
        if (clean && !insertTextAtCursor(taskInputRef.current, clean)) {
          setTaskText((s) => `${s}${clean}`);
        }
      } else if (focusedField === contextFieldIdx) {
        const clean = sanitizePastedText(raw);
        if (clean) {
          setContextEditedManually(true);
          if (!clean.includes("\n") && insertTextAtCursor(contextInputRef.current, clean)) return;
          setContextText((s) => `${s}${clean}`);
        }
      }
    } else {
      if (focusedField === 3) {
        const clean = sanitizePastedText(raw, { singleLine: true });
        if (clean && !insertTextAtCursor(dirInputRef.current, clean)) {
          setDirText((s) => `${s}${clean}`);
        }
      } else if (focusedField === 4) {
        const clean = sanitizePastedText(raw, { singleLine: true });
        if (clean && !insertTextAtCursor(taskInputRef.current, clean)) {
          setTaskText((s) => `${s}${clean}`);
        }
      }
    }
  };

  useTextPaste((raw) => {
    if (
      teamNameInputRef.current?.focused ||
      dirInputRef.current?.focused ||
      taskInputRef.current?.focused ||
      contextInputRef.current?.focused
    ) {
      return;
    }
    applyPaste(raw);
  });

  useKeyboard((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    // While creating, the form is settled: Enter (and every other key) does nothing until the call returns.
    if (submittingRef.current) {
      key.preventDefault();
      return;
    }
    if (key.ctrl && key.name === "v") {
      key.preventDefault();
      const clip = app.pasteText();
      if (clip) applyPaste(clip);
      return;
    }
    if (key.name === "tab") {
      key.preventDefault();
      setMode((m) => (m === "team" ? "solo" : "team"));
      setFocusedField(0);
      setError(null);
      return;
    }
    if (key.name === "up") {
      key.preventDefault();
      setFocusedField((f) => (f - 1 + fieldCount) % fieldCount);
      return;
    }
    if (key.name === "down") {
      key.preventDefault();
      setFocusedField((f) => (f + 1) % fieldCount);
      return;
    }
    if (key.name === "return") {
      key.preventDefault();
      if (focusedField === fieldCount - 1 || key.ctrl) {
        void submit();
      } else {
        setFocusedField((f) => (f + 1) % fieldCount);
      }
      return;
    }

    if (mode === "team") {
      // Without template: 0: teamName, 1: startFrom, 2: directory, 3: context
      // With template:    0: teamName, 1: startFrom, 2: directory, 3: task, 4: context
      // With `withAgents`, "agents" and "agent kind" come right after the name and shift the rest by two.
      if (focusedField === agentsFieldIdx) {
        if (key.name === "left" || key.name === "right" || key.name === "space") {
          setAgentCountTouched(true);
          setAgentCount((n) =>
            key.name === "left" ? Math.max(0, n - 1) : Math.min(MAX_NEW_TEAM_AGENTS, n + 1),
          );
        } else if (key.sequence && /^[0-9]$/.test(key.sequence)) {
          setAgentCountTouched(true);
          setAgentCount(Math.min(MAX_NEW_TEAM_AGENTS, Number(key.sequence)));
        }
      } else if (focusedField === agentKindFieldIdx) {
        if (key.name === "left") setAgentKindIdx((i) => (i - 1 + agentKinds.length) % agentKinds.length);
        if (key.name === "right" || key.name === "space") setAgentKindIdx((i) => (i + 1) % agentKinds.length);
      } else if (focusedField === 0) {
        if (!teamNameInputRef.current?.focused) {
          if (key.name === "backspace") setTeamName((s) => s.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            setTeamName((s) => `${s}${key.sequence}`);
          }
        }
      } else if (focusedField === coopFieldIdx) {
        if (key.name === "left") {
          selectSourceIdx(sourceIdx - 1);
        }
        if (key.name === "right" || key.name === "space") {
          selectSourceIdx(sourceIdx + 1);
        }
        if (key.sequence === "e" && selectedTemplate && props.onEditTemplate) {
          void props.onEditTemplate(selectedTemplate.name).catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
          });
        }
      } else if (focusedField === dirFieldIdx) {
        if (!dirInputRef.current?.focused) {
          if (key.name === "backspace") setDirText((s) => s.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            setDirText((s) => `${s}${key.sequence}`);
          }
        }
      } else if (hasTemplate && focusedField === taskFieldIdx) {
        if (!taskInputRef.current?.focused) {
          if (key.name === "backspace") setTaskText((s) => s.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            setTaskText((s) => `${s}${key.sequence}`);
          }
        }
      } else if (focusedField === contextFieldIdx) {
        if (key.ctrl && key.name === "e" && props.onEditContextInEditor) {
          if (contextInputRef.current?.focused && !isCursorAtEndOfLine(contextInputRef.current)) {
            return;
          }
          key.preventDefault();
          void props
            .onEditContextInEditor(getLiveContextText(), getLiveTeamName().trim() || "team")
            .then((edited) => {
              if (edited !== null) {
                setContextText(edited);
                setContextEditedManually(true);
              }
            })
            .catch((err) => {
              setError(err instanceof Error ? err.message : String(err));
            });
          return;
        }
        if (!contextInputRef.current?.focused) {
          if (key.name === "backspace") {
            setContextText((s) => s.slice(0, -1));
            setContextEditedManually(true);
          } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            setContextText((s) => `${s}${key.sequence}`);
            setContextEditedManually(true);
          }
        }
      }
    } else {
      // solo: 0: harness, 1: host, 2: permissions, 3: directory, 4: prompt
      if (focusedField === 0) {
        if (key.name === "left") setHarnessIdx((i) => (i - 1 + harnesses.length) % harnesses.length);
        if (key.name === "right" || key.name === "space") setHarnessIdx((i) => (i + 1) % harnesses.length);
      } else if (focusedField === 1) {
        if (key.name === "left") {
          setHostIdx((i) => (i - 1 + Math.max(hostAliases.length, 1)) % Math.max(hostAliases.length, 1));
          setHarnessIdx(0);
          setError(null);
        }
        if (key.name === "right" || key.name === "space") {
          setHostIdx((i) => (i + 1) % Math.max(hostAliases.length, 1));
          setHarnessIdx(0);
          setError(null);
        }
      } else if (focusedField === 2) {
        if (key.name === "left") setPermIdx((i) => (i - 1 + PERM_CYCLE.length) % PERM_CYCLE.length);
        if (key.name === "right" || key.name === "space") setPermIdx((i) => (i + 1) % PERM_CYCLE.length);
      } else if (focusedField === 3) {
        if (!dirInputRef.current?.focused) {
          if (key.name === "backspace") setDirText((s) => s.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            setDirText((s) => `${s}${key.sequence}`);
          }
        }
      } else if (focusedField === 4) {
        if (!taskInputRef.current?.focused) {
          if (key.name === "backspace") setTaskText((s) => s.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            setTaskText((s) => `${s}${key.sequence}`);
          }
        }
      }
    }
  });

  const sourceValue =
    selectedChoice.kind === "template"
      ? selectedChoice.template.name
      : selectedChoice.kind === "copy-team"
        ? `copy: ${selectedChoice.team.name}`
        : "none";
  const sourceNote =
    selectedChoice.kind === "template"
      ? `(${selectedChoice.template.taskRequirement === "optional" ? "standing / optional task" : "task required"})`
      : selectedChoice.kind === "copy-team"
        ? "(team context)"
        : "(no template)";
  const taskRequired = selectedTemplate?.taskRequirement === "required";
  const contextLines = contextText.split("\n");
  const contextDisplay = contextText
    ? contextLines.length > 1
      ? `${contextLines[0]!.slice(0, 44)} (+${contextLines.length - 1} lines · Ctrl+E edit)`
      : contextText
    : props.onEditContextInEditor
      ? "(optional shared context — type or Ctrl+E for $EDITOR)"
      : "(optional shared context for team members...)";

  const frameW = dialogWidth(columns, 96, 50);
  const innerW = frameW - DIALOG_CHROME_COLS;
  const labelW = 16;
  const valueW = Math.max(8, innerW - labelW - 2);

  const hints: KeyHint[] = [
    { key: "tab", label: "team/solo", priority: 2 },
    { key: "↑↓", label: "move", priority: 3 },
    { key: "←→", label: "cycle", priority: 1 },
  ];
  if (mode === "team" && focusedField === coopFieldIdx && selectedTemplate && props.onEditTemplate) {
    hints.push({ key: "e", label: "edit template", priority: 4 });
  }
  if (mode === "team" && focusedField === contextFieldIdx && props.onEditContextInEditor) {
    hints.push({ key: "Ctrl+E", label: "$EDITOR", priority: 4 });
  }
  hints.push(
    {
      key: "↵",
      label: focusedField === fieldCount - 1 ? (mode === "team" ? "create team" : "launch") : "next",
      priority: 6,
    },
    { key: "esc", label: "cancel", priority: 5 },
  );

  return (
    <DialogFrame title={mode === "team" ? "New Team" : "New Standalone Session"} width={frameW}>
      <box height={1} marginBottom={1} flexShrink={0}>
        <Tabs
          tabs={[
            { id: "team", label: "Team" },
            { id: "solo", label: "Standalone session", shortLabel: "Solo" },
          ]}
          activeId={mode}
          width={innerW}
        />
      </box>

      {mode === "team" ? (
        <box flexDirection="column" flexShrink={0}>
          <InputFieldRow
            focused={focusedField === 0}
            label="Team Name"
            labelWidth={labelW}
            value={teamName}
            onChange={setTeamName}
            placeholder="(type team name...)"
            inputRef={teamNameInputRef}
          />
          {withAgents ? (
            <>
              <FieldRow focused={focusedField === agentsFieldIdx} label="Agents" labelWidth={labelW}>
                <CycleValue
                  value={`${agentCount} ${agentCount === 1 ? "agent" : "agents"}`}
                  note={agentCount === 0 ? "(an empty team: add agents later)" : "(started with the team)"}
                  focused={focusedField === agentsFieldIdx}
                  width={valueW}
                />
              </FieldRow>
              <FieldRow focused={focusedField === agentKindFieldIdx} label="Agent kind" labelWidth={labelW}>
                <CycleValue
                  value={
                    selectedAgentKind === "mixed"
                      ? `mixed (${mixPool.join(", ")})`
                      : selectedAgentKind
                  }
                  note={
                    selectedAgentKind === "mixed"
                      ? "(installed)"
                      : installedSet.has(selectedAgentKind)
                        ? "(installed)"
                        : "(not installed)"
                  }
                  focused={focusedField === agentKindFieldIdx}
                  width={valueW}
                />
              </FieldRow>
              {noInstalledHarnesses ? (
                <box marginBottom={1} flexShrink={0}>
                  <text fg={T.warn}>
                    {truncateToWidth(
                      "No coding CLIs detected on PATH — install claude, codex, agy, or grok first.",
                      innerW,
                    )}
                  </text>
                </box>
              ) : null}
            </>
          ) : null}
          <FieldRow focused={focusedField === coopFieldIdx} label="Cooperation" labelWidth={labelW}>
            <CycleValue value={sourceValue} note={sourceNote} focused={focusedField === coopFieldIdx} width={valueW} />
          </FieldRow>
          {selectedTemplate?.description ? (
            <box flexDirection="row" height={1}>
              <text width={2 + labelW} height={1} wrapMode="none">
                {" "}
              </text>
              <text fg={T.muted} height={1} wrapMode="none">
                {truncateToWidth(selectedTemplate.description, valueW)}
              </text>
            </box>
          ) : null}
          <InputFieldRow
            focused={focusedField === dirFieldIdx}
            label="Directory"
            labelWidth={labelW}
            value={dirText}
            onChange={setDirText}
            placeholder="/path/to/repo"
            inputRef={dirInputRef}
          />
          {hasTemplate ? (
            <InputFieldRow
              focused={focusedField === taskFieldIdx}
              label="Focus / Task"
              labelWidth={labelW}
              value={taskText}
              onChange={setTaskText}
              placeholder={taskRequired ? "(required goal prompt...)" : "(optional focus / goal...)"}
              inputRef={taskInputRef}
            />
          ) : null}
          {contextLines.length > 1 ? (
            <FieldRow
              focused={focusedField === contextFieldIdx}
              label="Domain Context"
              labelWidth={labelW}
              value={contextDisplay}
              valueWidth={valueW}
            />
          ) : (
            <InputFieldRow
              focused={focusedField === contextFieldIdx}
              label="Domain Context"
              labelWidth={labelW}
              value={contextText}
              onChange={(next) => {
                setContextText(next);
                setContextEditedManually(true);
              }}
              placeholder={
                props.onEditContextInEditor
                  ? "(optional shared context — type or Ctrl+E for $EDITOR)"
                  : "(optional shared context for team members...)"
              }
              inputRef={contextInputRef}
            />
          )}
          <box marginTop={1} flexShrink={0}>
            <Note
              width={innerW}
              text={
                withAgents
                  ? "Later: a on the team in the list adds an agent."
                  : "Later: c switches the cooperation model and e edits domain context on the team row."
              }
            />
          </box>
        </box>
      ) : (
        <box flexDirection="column" flexShrink={0}>
          <FieldRow focused={focusedField === 0} label="Harness" labelWidth={labelW}>
            <CycleValue
              value={selectedHarness}
              note={installedSet.has(selectedHarness) ? "(installed)" : "(not installed)"}
              focused={focusedField === 0}
              width={valueW}
            />
          </FieldRow>
          {noInstalledHarnesses ? (
            <box marginBottom={1} flexShrink={0}>
              <text fg={T.warn}>
                {truncateToWidth(
                  isRemoteSoloHost
                    ? `No coding CLIs detected on host "${selectedHost}" — install claude, codex, agy, or grok there first.`
                    : "No coding CLIs detected on PATH — install claude, codex, agy, or grok first.",
                  innerW,
                )}
              </text>
            </box>
          ) : null}
          <FieldRow focused={focusedField === 1} label="Host" labelWidth={labelW}>
            <CycleValue value={selectedHost} focused={focusedField === 1} width={valueW} />
          </FieldRow>
          <FieldRow focused={focusedField === 2} label="Permissions" labelWidth={labelW}>
            <CycleValue value={selectedPerm} focused={focusedField === 2} width={valueW} />
          </FieldRow>
          <InputFieldRow
            focused={focusedField === 3}
            label="Directory"
            labelWidth={labelW}
            value={dirText}
            onChange={setDirText}
            placeholder="/path/to/repo"
            inputRef={dirInputRef}
          />
          <InputFieldRow
            focused={focusedField === 4}
            label="Prompt"
            labelWidth={labelW}
            value={taskText}
            onChange={setTaskText}
            placeholder="(optional initial prompt)"
            inputRef={taskInputRef}
          />
        </box>
      )}

      <ErrorLine text={error} />

      <DialogFooter
        width={innerW}
        busy={submitting}
        busyLabel={mode === "team" ? "Creating the team…" : "Starting the agent…"}
        hints={hints}
      />
    </DialogFrame>
  );
}
