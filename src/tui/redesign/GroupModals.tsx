import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import type { AgentSession, DaemonSnapshot, Team } from "../../shared/protocol.js";
import {
  normalizeCriteriaOrder,
  resolveConversationPointPerson,
  type ModelFamily,
  type PointPersonCriterion,
  type PointPersonRankingConfig,
} from "../../shared/workspace.js";
import { SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { KeyHints } from "../ui/KeyHints.js";
import { ModalOverlay } from "../ui/ModalOverlay.js";

// =========================================================================
// 1. New Group Modal (spec §3.4 — pick name + teams/agents/hq2)
// =========================================================================

export interface NewGroupModalProps {
  snapshot: DaemonSnapshot;
  columns: number;
  rows: number;
  onCreate: (params: {
    name: string;
    memberTeamIds: string[];
    memberSessionIds: string[];
    includesAssistant: boolean;
  }) => Promise<void>;
  onClose: () => void;
}

type GroupPickRow =
  | { kind: "team"; id: string; label: string; detail: string }
  | { kind: "session"; id: string; label: string; detail: string }
  | { kind: "assistant"; id: "assistant"; label: string; detail: string };

export function NewGroupModal({
  snapshot,
  columns,
  rows,
  onCreate,
  onClose,
}: NewGroupModalProps) {
  const [name, setName] = useState("");
  const [step, setStep] = useState<"name" | "members">("name");
  const [cursor, setCursor] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const pickRows: GroupPickRow[] = [
    ...snapshot.teams.map((t: Team) => ({
      kind: "team" as const,
      id: `team:${t.id}`,
      label: `#${t.name}`,
      detail: `team (${snapshot.sessions.filter((s) => s.teamId === t.id && s.kind !== "assistant" && s.kind !== "work").length} agents)`,
    })),
    ...snapshot.sessions
      .filter((s: AgentSession) => s.kind !== "assistant" && s.kind !== "work")
      .map((s: AgentSession) => ({
        kind: "session" as const,
        id: `session:${s.id}`,
        label: s.name,
        detail: `${s.teamId ? "member" : "standalone"} · ${s.host}`,
      })),
    { kind: "assistant" as const, id: "assistant" as const, label: "hq2", detail: "assistant" },
  ];

  const toggleRow = (row: GroupPickRow) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(row.id)) next.delete(row.id);
      else next.add(row.id);
      return next;
    });
  };

  const submit = async () => {
    if (submitting) return;
    if (!name.trim()) {
      setError("Enter a group name first.");
      setStep("name");
      return;
    }
    if (selectedIds.size === 0) {
      setError("Pick at least one team or agent.");
      return;
    }
    const memberTeamIds: string[] = [];
    const memberSessionIds: string[] = [];
    let includesAssistant = false;
    for (const id of selectedIds) {
      if (id.startsWith("team:")) memberTeamIds.push(id.slice(5));
      else if (id.startsWith("session:")) memberSessionIds.push(id.slice(8));
      else if (id === "assistant") includesAssistant = true;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({ name: name.trim(), memberTeamIds, memberSessionIds, includesAssistant });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  useKeyboard((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      key.stopPropagation();
      onClose();
      return;
    }
    if (key.name === "tab") {
      key.preventDefault();
      key.stopPropagation();
      setStep((s) => (s === "name" ? "members" : "name"));
      return;
    }
    if (step === "name") {
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        key.stopPropagation();
        if (name.trim()) setStep("members");
        else setError("Enter a group name first.");
      }
      return;
    }
    // step === "members"
    if (key.name === "up") {
      key.preventDefault();
      key.stopPropagation();
      setCursor((c) => (pickRows.length ? (c - 1 + pickRows.length) % pickRows.length : 0));
      return;
    }
    if (key.name === "down") {
      key.preventDefault();
      key.stopPropagation();
      setCursor((c) => (pickRows.length ? (c + 1) % pickRows.length : 0));
      return;
    }
    if (key.name === "space") {
      key.preventDefault();
      key.stopPropagation();
      const row = pickRows[cursor];
      if (row) toggleRow(row);
      return;
    }
    if (key.name === "return" || key.name === "kpenter") {
      key.preventDefault();
      key.stopPropagation();
      void submit();
    }
  });

  const modalW = Math.min(70, Math.max(50, columns - 6));
  const innerW = modalW - 4;

  return (
    <ModalOverlay title="New group" width={modalW}>
      <box flexDirection="column" gap={1}>
        <text fg={T.dim}>Name:</text>
        <SingleLineInput
          value={name}
          onChange={setName}
          focused={step === "name"}
          placeholder="e.g. staging-incident"
          width={innerW}
        />

        <text fg={T.dim}>
          Members ({selectedIds.size} selected — picking a team adds its agents):
        </text>
        <scrollbox height={Math.min(10, Math.max(4, pickRows.length))} width={innerW} backgroundColor={T.pane}>
          <box flexDirection="column">
            {pickRows.map((row, idx) => {
              const checked = selectedIds.has(row.id);
              const isSel = step === "members" && idx === cursor;
              return (
                <box
                  key={row.id}
                  height={1}
                  backgroundColor={isSel ? T.selection : T.pane}
                  flexDirection="row"
                  justifyContent="space-between"
                  paddingLeft={1}
                  paddingRight={1}
                  onMouseDown={() => {
                    setStep("members");
                    setCursor(idx);
                    toggleRow(row);
                  }}
                >
                  <text>
                    <span fg={checked ? T.working : T.muted}>{checked ? "☑ " : "☐ "}</span>
                    <span fg={isSel || checked ? T.ink : T.dim}>{row.label}</span>
                  </text>
                  <text fg={T.muted}>{row.detail}</text>
                </box>
              );
            })}
          </box>
        </scrollbox>

        {error ? <text fg={T.danger}>{error}</text> : null}

        <KeyHints
          hints={
            step === "name"
              ? [
                  { key: "Enter / Tab", label: "pick members" },
                  { key: "Esc", label: "cancel" },
                ]
              : [
                  { key: "Space", label: "toggle member" },
                  { key: "Enter", label: "create group" },
                  { key: "Tab", label: "edit name" },
                  { key: "Esc", label: "cancel" },
                ]
          }
          width={innerW}
        />
      </box>
    </ModalOverlay>
  );
}

// =========================================================================
// 2. Remove Group Confirmation (spec §3.4 — NOTHING pre-selected!)
// =========================================================================

export interface RemoveGroupConfirmProps {
  groupName: string;
  columns: number;
  rows: number;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}

export function RemoveGroupConfirm({
  groupName,
  columns,
  rows,
  onConfirm,
  onCancel,
}: RemoveGroupConfirmProps) {
  // Deliberately -1 on arrival so nothing is selected for you (spec §3.4)
  const [focusedIdx, setFocusedIdx] = useState(-1);
  const [submitting, setSubmitting] = useState(false);

  const runChoice = async (idx: number) => {
    if (submitting) return;
    if (idx === 0) {
      onCancel();
      return;
    }
    if (idx === 1) {
      setSubmitting(true);
      await onConfirm();
    }
  };

  useKeyboard((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      key.stopPropagation();
      onCancel();
      return;
    }
    if (key.name === "tab" || key.name === "left" || key.name === "right") {
      key.preventDefault();
      key.stopPropagation();
      setFocusedIdx((cur) => (cur < 0 ? 0 : cur === 0 ? 1 : 0));
      return;
    }
    if (key.name === "return" || key.name === "kpenter") {
      key.preventDefault();
      key.stopPropagation();
      if (focusedIdx >= 0) void runChoice(focusedIdx);
    }
  });

  const modalW = Math.min(64, Math.max(48, columns - 8));
  const innerW = modalW - 4;

  return (
    <ModalOverlay title="Remove group" width={modalW} tone="danger">
      <box flexDirection="column" gap={1}>
        <text fg={T.ink}>
          Remove group <b>{groupName}</b>?
        </text>
        <text fg={T.dim}>
          Stops delivering its messages and clears queued replies. Member agents, their teams, and published artifacts stay untouched.
        </text>
        <box flexDirection="row" gap={2} marginTop={1}>
          <box
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={focusedIdx === 0 ? T.focus : T.selection}
            onMouseDown={() => onCancel()}
          >
            <text fg={focusedIdx === 0 ? T.paper : T.dim}>Cancel</text>
          </box>
          <box
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={focusedIdx === 1 ? T.danger : T.selection}
            onMouseDown={() => void runChoice(1)}
          >
            <text fg={focusedIdx === 1 ? T.paper : T.danger}>Remove group</text>
          </box>
        </box>
        <KeyHints
          hints={[
            { key: "Tab / ←→", label: "select" },
            { key: "Enter", label: "confirm" },
            { key: "Esc", label: "cancel" },
          ]}
          width={innerW}
        />
      </box>
    </ModalOverlay>
  );
}

// =========================================================================
// 3. Point Person Ranking Settings Modal (spec §3.5 / Meir #426, #433, #436)
// =========================================================================

export interface PointPersonRankingModalProps {
  ranking: PointPersonRankingConfig;
  rosterPreviewSessions?: readonly import("../../shared/protocol.js").AgentSession[];
  columns: number;
  rows: number;
  onSave: (next: PointPersonRankingConfig) => Promise<void>;
  onClose: () => void;
}

const CRITERIA_PRESETS: PointPersonCriterion[][] = [
  ["family", "size", "effort"],
  ["size", "effort", "family"],
  ["effort", "size", "family"],
  ["family", "effort", "size"],
  ["size", "family", "effort"],
  ["effort", "family", "size"],
];

const CRITERION_LABELS: Record<PointPersonCriterion, string> = {
  family: "Family",
  size: "Smaller model",
  effort: "Lower thinking",
};

export function PointPersonRankingModal({
  ranking,
  rosterPreviewSessions = [],
  columns,
  rows,
  onSave,
  onClose,
}: PointPersonRankingModalProps) {
  const initialOrder = normalizeCriteriaOrder(ranking);
  const [presetIdx, setPresetIdx] = useState(() => {
    const idx = CRITERIA_PRESETS.findIndex((p) => p.join(",") === initialOrder.join(","));
    return idx >= 0 ? idx : 0;
  });
  const [familyOrder, setFamilyOrder] = useState<ModelFamily[]>([...ranking.familyOrder]);
  const [cursor, setCursor] = useState(0);

  const criteriaOrder = CRITERIA_PRESETS[presetIdx]!;
  const primaryOrder = criteriaOrder[0] === "size" ? "size-first" : "family-first";

  const cycleCriteria = (dir: 1 | -1 = 1) => {
    setPresetIdx((i) => (i + dir + CRITERIA_PRESETS.length) % CRITERIA_PRESETS.length);
  };
  const rotateFamilies = () => {
    setFamilyOrder((prev) => (prev.length > 1 ? [...prev.slice(1), prev[0]!] : prev));
  };

  const draftRanking: PointPersonRankingConfig = {
    primaryOrder,
    criteriaOrder,
    familyOrder,
    smallModelPatterns: ranking.smallModelPatterns,
  };
  const previewWinner = resolveConversationPointPerson({
    conversationId: "preview",
    participants: rosterPreviewSessions,
    ranking: draftRanking,
  });

  useKeyboard((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      key.stopPropagation();
      onClose();
      return;
    }
    if (key.name === "up" || key.name === "down" || key.name === "tab") {
      key.preventDefault();
      key.stopPropagation();
      setCursor((c) => (c === 0 ? 1 : 0));
      return;
    }
    if (key.name === "space" || key.name === "left" || key.name === "right") {
      key.preventDefault();
      key.stopPropagation();
      if (cursor === 0) {
        cycleCriteria(key.name === "left" ? -1 : 1);
      } else {
        rotateFamilies();
      }
      return;
    }
    if (key.name === "return" || key.name === "kpenter") {
      key.preventDefault();
      key.stopPropagation();
      void onSave(draftRanking);
    }
  });

  const modalW = Math.min(72, Math.max(54, columns - 6));
  const innerW = modalW - 4;

  return (
    <ModalOverlay title="Point person ranking" width={modalW}>
      <box flexDirection="column" gap={1}>
        <text fg={T.dim}>
          Chooses the default point person from conversation members (you can always override per conversation).
        </text>
        <box
          height={1}
          paddingLeft={1}
          backgroundColor={cursor === 0 ? T.selection : T.elevated}
          flexDirection="row"
          justifyContent="space-between"
          onMouseDown={() => {
            setCursor(0);
            cycleCriteria(1);
          }}
        >
          <text fg={T.ink}>Criteria order:</text>
          <text fg={T.focus}>
            <b>{criteriaOrder.map((c) => CRITERION_LABELS[c]).join(" → ")}</b>
          </text>
        </box>
        <box
          height={1}
          paddingLeft={1}
          backgroundColor={cursor === 1 ? T.selection : T.elevated}
          flexDirection="row"
          justifyContent="space-between"
          onMouseDown={() => {
            setCursor(1);
            rotateFamilies();
          }}
        >
          <text fg={T.ink}>Family order:</text>
          <text fg={T.focus}>
            <b>{familyOrder.join(" → ")}</b>
          </text>
        </box>
        {previewWinner ? (
          <text fg={T.dim}>
            Roster preview: <span fg={T.ink}><b>{previewWinner.name}</b></span> ({previewWinner.model || previewWinner.settings.model || "unknown"}) answers by default
          </text>
        ) : null}
        <text fg={T.muted}>
          Small-model tokens: {ranking.smallModelPatterns.join(", ")}
        </text>
        <KeyHints
          hints={[
            { key: "↑/↓", label: "select" },
            { key: "Space / ←→", label: "change" },
            { key: "Enter", label: "save" },
            { key: "Esc", label: "cancel" },
          ]}
          width={innerW}
        />
      </box>
    </ModalOverlay>
  );
}
