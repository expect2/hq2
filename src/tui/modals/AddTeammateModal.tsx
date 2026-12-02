import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type {
  HarnessId,
  HostRuntimeState,
  PermissionMode,
  Team,
  TeamAddMemberParams,
} from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste } from "../session.js";
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";

export interface AddTeammateModalProps {
  team: Team;
  suggestedRoles?: string[];
  hosts: HostRuntimeState[];
  availableHarnesses: HarnessId[];
  onAdd(params: TeamAddMemberParams): Promise<void>;
  onClose(): void;
}

const PERM_CYCLE: PermissionMode[] = ["auto", "accept-edits", "plan", "bypass", "inherit"];

export function AddTeammateModal(props: AddTeammateModalProps) {
  const app = useApp();
  const harnesses = props.availableHarnesses.length > 0 ? props.availableHarnesses : ["claude", "agy", "grok", "codex"];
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
  const [error, setError] = useState<string | null>(null);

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
  const host = hostAliases[hostIdx % Math.max(hostAliases.length, 1)] ?? "local";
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
    if (key.name === "return" && !submitting) {
      key.preventDefault();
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
      if (key.name === "left") setHostIdx((i) => (i - 1 + Math.max(hostAliases.length, 1)) % Math.max(hostAliases.length, 1));
      if (key.name === "right" || key.name === "space") setHostIdx((i) => (i + 1) % Math.max(hostAliases.length, 1));
    } else if (curFocused === permFieldIdx) {
      if (key.name === "left") setPermIdx((i) => (i - 1 + PERM_CYCLE.length) % PERM_CYCLE.length);
      if (key.name === "right" || key.name === "space") setPermIdx((i) => (i + 1) % PERM_CYCLE.length);
    }
  });

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      padding={1}
      width="74%"
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={T.ink}>
          <b>
            Add Teammate → {props.team.name}
            {props.team.templateName ? ` (${props.team.templateName})` : ""}
          </b>
        </text>
        <text fg={T.dim}>[Esc] cancel</text>
      </box>

      <box flexDirection="row" backgroundColor={focused === 0 ? T.selection : T.elevated} paddingLeft={1} height={1}>
        <text fg={focused === 0 ? T.ink : T.dim} width={15} height={1} wrapMode="none">
          {focused === 0 ? "▸ " : "  "}Name:
        </text>
        <SingleLineInput
          value={name}
          onChange={updateName}
          focused={focused === 0}
          placeholder="(leave blank for musician callsign)"
          backgroundColor={T.elevated}
          focusedBackgroundColor={T.selection}
          inputRef={nameInputRef}
        />
      </box>
      {hasRoles ? (
        <box backgroundColor={focused === roleFieldIdx ? T.selection : T.elevated} paddingLeft={1}>
          <text fg={focused === roleFieldIdx ? T.ink : T.dim}>
            {focused === roleFieldIdx ? "▸ " : "  "}Role:        ◀ {selectedRole ?? "none (fluid)"} ▶
          </text>
        </box>
      ) : null}
      <box backgroundColor={focused === harnessFieldIdx ? T.selection : T.elevated} paddingLeft={1}>
        <text fg={focused === harnessFieldIdx ? T.ink : T.dim}>
          {focused === harnessFieldIdx ? "▸ " : "  "}Harness:     ◀ {harness} ▶
        </text>
      </box>
      <box backgroundColor={focused === hostFieldIdx ? T.selection : T.elevated} paddingLeft={1}>
        <text fg={focused === hostFieldIdx ? T.ink : T.dim}>
          {focused === hostFieldIdx ? "▸ " : "  "}Host:        ◀ {host} ▶
        </text>
      </box>
      <box backgroundColor={focused === permFieldIdx ? T.selection : T.elevated} paddingLeft={1}>
        <text fg={focused === permFieldIdx ? T.ink : T.dim}>
          {focused === permFieldIdx ? "▸ " : "  "}Permissions: ◀ {permissions} ▶
        </text>
      </box>

      {error ? (
        <box marginTop={1}>
          <text fg={T.danger}>{error}</text>
        </box>
      ) : null}

      <box marginTop={1} flexDirection="row" justifyContent="space-between">
        <text fg={T.muted}>↑/↓ move · ←/→ cycle · Enter spawn</text>
        <text fg={submitting ? T.warn : T.working}>
          {submitting ? "Spawning..." : "[Enter] Add Teammate"}
        </text>
      </box>
    </box>
  );
}
