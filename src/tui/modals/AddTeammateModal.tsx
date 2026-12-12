import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type {
  HarnessId,
  HarnessProbeResult,
  HostRuntimeState,
  PermissionMode,
  Team,
  TeamAddMemberParams,
} from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { insertTextAtCursor } from "../TextInputBox.js";
import {
  CycleValue,
  DIALOG_CHROME_COLS,
  DialogFooter,
  DialogFrame,
  dialogWidth,
  ErrorLine,
  FieldRow,
  InputFieldRow,
} from "./dialog.js";

export interface AddTeammateModalProps {
  team: Team;
  suggestedRoles?: string[];
  hosts: HostRuntimeState[];
  availableHarnesses: HarnessId[];
  harnesses?: HarnessProbeResult[];
  defaultHarness?: HarnessId;
  onAdd(params: TeamAddMemberParams): Promise<void>;
  onClose(): void;
}

const PERM_CYCLE: PermissionMode[] = ["auto", "accept-edits", "plan", "bypass", "inherit"];

export function AddTeammateModal(props: AddTeammateModalProps) {
  const app = useApp();
  const { columns } = useWindowSize();
  const hostAliases = props.hosts.map((h) => h.alias);
  const roleChoices: Array<string | null> =
    props.suggestedRoles && props.suggestedRoles.length > 0
      ? [null, ...props.suggestedRoles]
      : [];
  const hasRoles = roleChoices.length > 0;
  const fieldCount = hasRoles ? 5 : 4;

  const [name, setName] = useState("");
  const nameRef = useRef("");
  const nameInputRef = useRef<InputRenderable | null>(null);
  const [roleIdx, setRoleIdx] = useState(0);
  const roleIdxRef = useRef(0);
  const [harnessIdx, setHarnessIdx] = useState(0);
  const [hostIdx, setHostIdx] = useState(0);
  const [permIdx, setPermIdx] = useState(0);
  const [focused, setFocused] = useState(0);
  const focusedRef = useRef(0);
  const [submitting, setSubmitting] = useState(false);
  // Set synchronously when adding starts: two Enters in one input burst must not add two teammates.
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const host = hostAliases[hostIdx % Math.max(hostAliases.length, 1)] ?? "local";
  const selectedHostState = props.hosts.find((h) => h.alias === host);
  const isRemoteHost = host !== "local";
  const effectiveProbes: HarnessProbeResult[] | undefined = isRemoteHost
    ? selectedHostState?.harnesses
    : props.harnesses && props.harnesses.length > 0
      ? props.harnesses
      : selectedHostState?.harnesses;
  const hasProbeInfo = Array.isArray(effectiveProbes) && effectiveProbes.length > 0;
  const probeById = new Map((effectiveProbes ?? []).map((p) => [p.id, p]));
  const rawInstalled: HarnessId[] = hasProbeInfo
    ? effectiveProbes!.filter((h) => h.available).map((h) => h.id)
    : isRemoteHost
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

  const updateFocused = (next: number) => {
    const normalized = ((next % fieldCount) + fieldCount) % fieldCount;
    focusedRef.current = normalized;
    setFocused(normalized);
  };
  const updateName = (next: string) => {
    nameRef.current = next;
    setName(next);
  };
  const updateRoleIdx = (next: number) => {
    if (!hasRoles) return;
    const normalized = ((next % roleChoices.length) + roleChoices.length) % roleChoices.length;
    roleIdxRef.current = normalized;
    setRoleIdx(normalized);
  };

  const selectedRole = hasRoles ? (roleChoices[roleIdx % roleChoices.length] ?? null) : null;
  const harness = harnesses[harnessIdx % harnesses.length] ?? "claude";
  const permissions = PERM_CYCLE[permIdx % PERM_CYCLE.length] ?? "auto";

  const roleFieldIdx = hasRoles ? 1 : -1;
  const harnessFieldIdx = hasRoles ? 2 : 1;
  const hostFieldIdx = hasRoles ? 3 : 2;
  const permFieldIdx = hasRoles ? 4 : 3;

  const getLiveName = () =>
    nameInputRef.current && !nameInputRef.current.isDestroyed && nameInputRef.current.focused
      ? nameInputRef.current.value
      : nameRef.current;

  const applyPaste = (raw: string) => {
    if (focusedRef.current !== 0) return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (!clean) return;
    if (!insertTextAtCursor(nameInputRef.current, clean)) {
      updateName(`${getLiveName()}${clean}`);
    }
  };

  useTextPaste((raw) => {
    if (nameInputRef.current?.focused) return;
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
    if (key.name === "up") {
      key.preventDefault();
      updateFocused(focusedRef.current - 1);
      return;
    }
    if (key.name === "down" || key.name === "tab") {
      key.preventDefault();
      updateFocused(focusedRef.current + 1);
      return;
    }
    if (submittingRef.current) {
      key.preventDefault();
      return;
    }
    if (key.name === "return") {
      key.preventDefault();
      if (!installedSet.has(harness) && (hasProbeInfo || noInstalledHarnesses)) {
        const p = probeById.get(harness);
        const name = p?.name ?? harness;
        const hint = p?.installHint ?? `install "${p?.binary ?? harness}" and add it to PATH`;
        const hostSuffix = isRemoteHost ? ` on host "${host}"` : "";
        setError(`${name} isn’t installed${hostSuffix} — install with: ${hint}`);
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      setError(null);
      const chosenRole = hasRoles ? (roleChoices[roleIdxRef.current % roleChoices.length] ?? null) : null;
      void props
        .onAdd({
          teamId: props.team.id,
          name: getLiveName().trim() || undefined,
          role: chosenRole ?? undefined,
          harness,
          host,
          settings: { permissions },
        })
        .then(() => props.onClose())
        .catch((err) => {
          submittingRef.current = false;
          setError(err instanceof Error ? err.message : String(err));
          setSubmitting(false);
        });
      return;
    }

    const curFocused = focusedRef.current;
    if (curFocused === 0) {
      if (!nameInputRef.current?.focused) {
        if (key.name === "backspace") updateName(getLiveName().slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          updateName(`${getLiveName()}${key.sequence}`);
        }
      }
    } else if (curFocused === roleFieldIdx) {
      if (key.name === "left") updateRoleIdx(roleIdxRef.current - 1);
      if (key.name === "right" || key.name === "space") updateRoleIdx(roleIdxRef.current + 1);
    } else if (curFocused === harnessFieldIdx) {
      if (key.name === "left") setHarnessIdx((i) => (i - 1 + harnesses.length) % harnesses.length);
      if (key.name === "right" || key.name === "space") setHarnessIdx((i) => (i + 1) % harnesses.length);
    } else if (curFocused === hostFieldIdx) {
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
    } else if (curFocused === permFieldIdx) {
      if (key.name === "left") setPermIdx((i) => (i - 1 + PERM_CYCLE.length) % PERM_CYCLE.length);
      if (key.name === "right" || key.name === "space") setPermIdx((i) => (i + 1) % PERM_CYCLE.length);
    }
  });

  const frameW = dialogWidth(columns, 84, 50);
  const innerW = frameW - DIALOG_CHROME_COLS;
  const labelW = 14;
  const valueW = Math.max(8, innerW - labelW - 2);

  return (
    <DialogFrame
      title={`Add Teammate → ${props.team.name}${props.team.templateName ? ` (${props.team.templateName})` : ""}`}
      width={frameW}
    >
      <InputFieldRow
        label="Name"
        labelWidth={labelW}
        value={name}
        onChange={updateName}
        focused={focused === 0}
        placeholder="(leave blank for musician callsign)"
        inputRef={nameInputRef}
      />
      {hasRoles ? (
        <FieldRow label="Role" labelWidth={labelW} focused={focused === roleFieldIdx}>
          <CycleValue value={selectedRole ?? "none (fluid)"} focused={focused === roleFieldIdx} width={valueW} />
        </FieldRow>
      ) : null}
      <FieldRow label="Harness" labelWidth={labelW} focused={focused === harnessFieldIdx}>
        <CycleValue
          value={harness}
          note={installedSet.has(harness) ? "(installed)" : "(not installed)"}
          focused={focused === harnessFieldIdx}
          width={valueW}
        />
      </FieldRow>
      {noInstalledHarnesses ? (
        <box marginBottom={1} flexShrink={0}>
          <text fg={T.warn}>
            {truncateToWidth(
              isRemoteHost
                ? `No coding CLIs detected on host "${host}" — install claude, codex, agy, or grok there first.`
                : "No coding CLIs detected on PATH — install claude, codex, agy, or grok first.",
              innerW,
            )}
          </text>
        </box>
      ) : null}
      <FieldRow label="Host" labelWidth={labelW} focused={focused === hostFieldIdx}>
        <CycleValue value={host} focused={focused === hostFieldIdx} width={valueW} />
      </FieldRow>
      <FieldRow label="Permissions" labelWidth={labelW} focused={focused === permFieldIdx}>
        <CycleValue value={permissions} focused={focused === permFieldIdx} width={valueW} />
      </FieldRow>

      <ErrorLine text={error} />

      <DialogFooter
        width={innerW}
        busy={submitting}
        busyLabel="Adding the teammate…"
        hints={[
          { key: "↑↓", label: "move", priority: 2 },
          { key: "←→", label: "cycle", priority: 1 },
          { key: "↵", label: "add teammate", priority: 4 },
          { key: "esc", label: "cancel", priority: 3 },
        ]}
      />
    </DialogFrame>
  );
}
