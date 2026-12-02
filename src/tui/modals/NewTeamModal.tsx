import { homedir } from "node:os";
import { join } from "node:path";
import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type {
  CreateSessionParams,
  CreateTeamParams,
  HarnessId,
  HostRuntimeState,
  PermissionMode,
  Team,
} from "../../shared/protocol.js";
import type { TeamTemplate } from "../../shared/templates.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste } from "../session.js";
import {
  insertTextAtCursor,
  isCursorAtEndOfLine,
  SingleLineInput,
} from "../TextInputBox.js";
import { T } from "../tokens.js";

export interface NewTeamModalProps {
  cwd: string;
  templates: TeamTemplate[];
  teams?: Team[];
  hosts: HostRuntimeState[];
  availableHarnesses: HarnessId[];
  onCreateTeam(params: CreateTeamParams): Promise<void>;
  onCreateSession(params: CreateSessionParams): Promise<void>;
  onEditTemplate?(name: string): Promise<void>;
  onEditContextInEditor?(initialText: string, teamNameHint: string): Promise<string | null>;
  onClose(): void;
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
  const harnesses = props.availableHarnesses.length > 0 ? props.availableHarnesses : ["claude", "agy", "grok", "codex"];
  const teamsWithContext = (props.teams ?? []).filter((t) => Boolean(t.context?.trim()));
  const startChoices: TeamStartChoice[] = [
    { kind: "none" },
    ...teamsWithContext.map((team): TeamStartChoice => ({ kind: "copy-team", team })),
    ...props.templates.map((template): TeamStartChoice => ({ kind: "template", template })),
  ];
  const hostAliases = props.hosts.map((h) => h.alias);

  const [mode, setMode] = useState<"team" | "solo">("team");
  const [sourceIdx, setSourceIdx] = useState(0);
  const [teamName, setTeamName] = useState("");
  const [dirText, setDirText] = useState(props.cwd);
  const [taskText, setTaskText] = useState("");
  const [contextText, setContextText] = useState("");
  const [contextEditedManually, setContextEditedManually] = useState(false);
  const [harnessIdx, setHarnessIdx] = useState(0);
  const [hostIdx, setHostIdx] = useState(0);
  const [permIdx, setPermIdx] = useState(0);
  const [focusedField, setFocusedField] = useState<number>(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const teamNameInputRef = useRef<InputRenderable | null>(null);
  const dirInputRef = useRef<InputRenderable | null>(null);
  const taskInputRef = useRef<InputRenderable | null>(null);
  const contextInputRef = useRef<InputRenderable | null>(null);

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
  const selectedHost = hostAliases[hostIdx % Math.max(hostAliases.length, 1)] ?? "local";
  const selectedPerm = PERM_CYCLE[permIdx % PERM_CYCLE.length] ?? "auto";

  const hasTemplate = selectedTemplate !== null;
  const contextFieldIdx = hasTemplate ? 4 : 3;
  const fieldCount = mode === "team" ? (hasTemplate ? 5 : 4) : 5;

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
  };

  const submit = async () => {
    if (submitting) return;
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
          slots: [],
        });
        props.onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    } else {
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
      } else if (focusedField === 2) {
        const clean = sanitizePastedText(raw, { singleLine: true });
        if (clean && !insertTextAtCursor(dirInputRef.current, clean)) {
          setDirText((s) => `${s}${clean}`);
        }
      } else if (hasTemplate && focusedField === 3) {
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
      if (focusedField === 0) {
        if (!teamNameInputRef.current?.focused) {
          if (key.name === "backspace") setTeamName((s) => s.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            setTeamName((s) => `${s}${key.sequence}`);
          }
        }
      } else if (focusedField === 1) {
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
      } else if (focusedField === 2) {
        if (!dirInputRef.current?.focused) {
          if (key.name === "backspace") setDirText((s) => s.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            setDirText((s) => `${s}${key.sequence}`);
          }
        }
      } else if (hasTemplate && focusedField === 3) {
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
        if (key.name === "left") setHostIdx((i) => (i - 1 + Math.max(hostAliases.length, 1)) % Math.max(hostAliases.length, 1));
        if (key.name === "right" || key.name === "space") setHostIdx((i) => (i + 1) % Math.max(hostAliases.length, 1));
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

  const sourceDisplay =
    selectedChoice.kind === "template"
      ? `◀ ${selectedChoice.template.name} ▶ (${selectedChoice.template.taskRequirement === "optional" ? "standing / optional task" : "task required"})`
      : selectedChoice.kind === "copy-team"
        ? `◀ copy: ${selectedChoice.team.name} ▶ (team context)`
        : "◀ none ▶ (no template)";
  const taskRequired = selectedTemplate?.taskRequirement === "required";
  const contextLines = contextText.split("\n");
  const contextDisplay = contextText
    ? contextLines.length > 1
      ? `${contextLines[0]!.slice(0, 44)} (+${contextLines.length - 1} lines · Ctrl+E edit)`
      : contextText
    : props.onEditContextInEditor
      ? "(optional shared context — type or Ctrl+E for $EDITOR)"
      : "(optional shared context for team members...)";

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      padding={1}
      width="80%"
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={T.ink}>
          <b>{mode === "team" ? "New Team" : "New Standalone Session"}</b>
        </text>
        <text fg={T.dim}>[Tab] switch mode · [Esc] cancel</text>
      </box>

      {mode === "team" ? (
        <box flexDirection="column" gap={0}>
          <InputFieldRow
            focused={focusedField === 0}
            label="Team Name"
            value={teamName}
            onChange={setTeamName}
            placeholder="(type team name...)"
            inputRef={teamNameInputRef}
          />
          <FieldRow
            focused={focusedField === 1}
            label="Cooperation"
            value={sourceDisplay}
          />
          {selectedTemplate?.description ? (
            <box paddingLeft={1}>
              <text fg={T.muted}>{"  "}{selectedTemplate.description}</text>
            </box>
          ) : null}
          <InputFieldRow
            focused={focusedField === 2}
            label="Directory"
            value={dirText}
            onChange={setDirText}
            placeholder="/path/to/repo"
            inputRef={dirInputRef}
          />
          {hasTemplate ? (
            <InputFieldRow
              focused={focusedField === 3}
              label="Focus / Task"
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
              value={contextDisplay}
            />
          ) : (
            <InputFieldRow
              focused={focusedField === contextFieldIdx}
              label="Domain Context"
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
          <box marginTop={1} paddingLeft={1}>
            <text fg={T.muted}>
              Switch cooperation model anytime with [c] or edit domain context with [e] on the team row.
            </text>
          </box>
        </box>
      ) : (
        <box flexDirection="column" gap={0}>
          <FieldRow focused={focusedField === 0} label="Harness" value={`◀ ${selectedHarness} ▶`} />
          <FieldRow focused={focusedField === 1} label="Host" value={`◀ ${selectedHost} ▶`} />
          <FieldRow focused={focusedField === 2} label="Permissions" value={`◀ ${selectedPerm} ▶`} />
          <InputFieldRow
            focused={focusedField === 3}
            label="Directory"
            value={dirText}
            onChange={setDirText}
            placeholder="/path/to/repo"
            inputRef={dirInputRef}
          />
          <InputFieldRow
            focused={focusedField === 4}
            label="Prompt"
            value={taskText}
            onChange={setTaskText}
            placeholder="(optional initial prompt)"
            inputRef={taskInputRef}
          />
        </box>
      )}

      {error ? (
        <box marginTop={1}>
          <text fg={T.danger}>{error}</text>
        </box>
      ) : null}

      <box marginTop={1} flexDirection="row" justifyContent="space-between">
        <text fg={T.muted}>
          ↑/↓ move · ←/→ cycle
          {mode === "team" && focusedField === 1 && selectedTemplate && props.onEditTemplate
            ? " · [e] edit template"
            : ""}
          {mode === "team" && focusedField === contextFieldIdx && props.onEditContextInEditor
            ? " · [Ctrl+E] $EDITOR"
            : ""}{" "}
          · Enter {mode === "team" ? "next/create" : "launch"}
        </text>
        <text fg={submitting ? T.warn : T.working}>
          {submitting
            ? mode === "team"
              ? "Creating..."
              : "Launching..."
            : mode === "team"
              ? "[Enter] Create Team"
              : "[Enter] Launch"}
        </text>
      </box>
    </box>
  );
}

function FieldRow(props: { focused: boolean; label: string; value: string }) {
  return (
    <box
      flexDirection="row"
      backgroundColor={props.focused ? T.selection : T.elevated}
      paddingLeft={1}
      paddingRight={1}
    >
      <text fg={props.focused ? T.ink : T.dim} width={18}>
        {props.focused ? "▸ " : "  "}
        {props.label}
      </text>
      <text fg={props.focused ? T.ink : T.dim}>{props.value}</text>
    </box>
  );
}

function InputFieldRow(props: {
  focused: boolean;
  label: string;
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  inputRef: React.MutableRefObject<InputRenderable | null>;
}) {
  return (
    <box
      flexDirection="row"
      backgroundColor={props.focused ? T.selection : T.elevated}
      paddingLeft={1}
      paddingRight={1}
      height={1}
    >
      <text fg={props.focused ? T.ink : T.dim} width={18} height={1} wrapMode="none">
        {props.focused ? "▸ " : "  "}
        {props.label}
      </text>
      <SingleLineInput
        value={props.value}
        onChange={props.onChange}
        focused={props.focused}
        placeholder={props.placeholder}
        backgroundColor={T.elevated}
        focusedBackgroundColor={T.selection}
        inputRef={props.inputRef}
      />
    </box>
  );
}
