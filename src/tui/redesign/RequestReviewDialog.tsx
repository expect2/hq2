import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import type { AgentSession, PendingInteraction, PermissionDecision } from "../../shared/protocol.js";
import { T } from "../tokens.js";
import { ModalOverlay } from "../ui/ModalOverlay.js";
import { KeyHints } from "../ui/KeyHints.js";
import { wrapTextLines } from "../text-wrap.js";

export interface FrozenPermissionRequest {
  sessionId: string;
  host: string;
  agentName: string;
  cwd: string;
  interaction: PendingInteraction;
}

export interface RequestReviewDialogProps {
  request: FrozenPermissionRequest;
  /** Live session state to detect if the request was already answered or withdrawn elsewhere. */
  stillPending: boolean;
  liveSession?: AgentSession;
  columns: number;
  rows: number;
  onRespond: (choice: { optionId?: string; decision?: PermissionDecision }) => Promise<void>;
  onLeavePending: () => void;
}

/**
 * Shared Request Review dialog (spec §3.7):
 * - Opened identically from Conversation, Activity, or Agent session.
 * - Freezes (host, sessionId, requestId) on open; detects answered/withdrawn races.
 * - No button has focus on arrival (`focusedIdx = -1`) so incoming Enter never approves!
 */
export function RequestReviewDialog({
  request,
  stillPending,
  columns,
  rows,
  onRespond,
  onLeavePending,
}: RequestReviewDialogProps) {
  // Deliberately -1 on arrival so no choice is pre-selected (spec §3.7 & §4 Rule 4)
  const [focusedIdx, setFocusedIdx] = useState(-1);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const rawOptions = request.interaction.options ?? [];
  const choices: Array<{
    id: string;
    label: string;
    tone: "working" | "danger" | "default";
    optionId?: string;
    decision?: PermissionDecision;
    leavePending?: boolean;
  }> = [
    ...(rawOptions.length > 0
      ? rawOptions.map((o) => ({
          id: o.id,
          label: o.label,
          tone:
            o.decision === "deny"
              ? ("danger" as const)
              : o.decision === "allow" || o.decision === "allow_session" || o.decision === "allow_always"
                ? ("working" as const)
                : ("default" as const),
          optionId: o.id,
          decision: o.decision,
        }))
      : [
          { id: "allow", label: "Allow once", tone: "working" as const, decision: "allow" as const },
          { id: "deny", label: "Deny", tone: "danger" as const, decision: "deny" as const },
        ]),
    { id: "leave_pending", label: "Leave pending", tone: "default" as const, leavePending: true },
  ];

  const activate = async (idx: number) => {
    if (submitting) return;
    const ch = choices[idx];
    if (!ch) return;
    if (ch.leavePending || !stillPending) {
      onLeavePending();
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onRespond({ optionId: ch.optionId, decision: ch.decision });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  useKeyboard((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      key.stopPropagation();
      onLeavePending();
      return;
    }
    if (!stillPending) {
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        key.stopPropagation();
        onLeavePending();
      }
      return;
    }
    if (key.name === "tab" || key.name === "right" || key.name === "down") {
      key.preventDefault();
      key.stopPropagation();
      setFocusedIdx((cur) => (cur < 0 ? 0 : (cur + 1) % choices.length));
      return;
    }
    if (key.name === "left" || key.name === "up") {
      key.preventDefault();
      key.stopPropagation();
      setFocusedIdx((cur) => (cur < 0 ? choices.length - 1 : (cur - 1 + choices.length) % choices.length));
      return;
    }
    if (key.name === "return" || key.name === "kpenter") {
      key.preventDefault();
      key.stopPropagation();
      if (focusedIdx >= 0) {
        void activate(focusedIdx);
      }
    }
  });

  const modalW = Math.min(82, Math.max(54, columns - 6));
  const innerW = modalW - 4;
  const cmdText = request.interaction.detail || request.interaction.title;
  const cmdLines = wrapTextLines(cmdText, Math.max(24, innerW - 2));

  return (
    <ModalOverlay
      title="Review permission"
      width={modalW}
      tone={stillPending ? "warn" : "neutral"}
    >
      <box flexDirection="column" gap={1}>
        {/* Frozen provenance header */}
        <box flexDirection="column">
          <text>
            <span fg={T.muted}>Agent:   </span>
            <span fg={T.ink}>
              <b>{request.agentName}</b>
            </span>
            <span fg={T.muted}>   Machine: </span>
            <span fg={T.ink}>{request.host}</span>
          </text>
          <text>
            <span fg={T.muted}>Dir:     </span>
            <span fg={T.dim}>{request.cwd}</span>
          </text>
          {request.interaction.toolName ? (
            <text>
              <span fg={T.muted}>Tool:    </span>
              <span fg={T.dim}>{request.interaction.toolName}</span>
            </text>
          ) : null}
        </box>

        {!stillPending ? (
          <box padding={1} backgroundColor={T.selection}>
            <text fg={T.warn}>
              This request was already answered or withdrawn. Nothing will be sent to another request.
            </text>
          </box>
        ) : null}

        {/* Full unclipped command (scrollable) */}
        <scrollbox
          height={Math.min(10, Math.max(3, cmdLines.length + 1))}
          width={innerW}
          backgroundColor={T.codeBg}
          paddingLeft={1}
          paddingRight={1}
        >
          <box flexDirection="column">
            {cmdLines.map((line, idx) => (
              <text key={idx} fg={T.code}>
                {line}
              </text>
            ))}
          </box>
        </scrollbox>

        {errorMsg ? <text fg={T.danger}>{errorMsg}</text> : null}

        {/* Deliberate choice buttons (none pre-selected on arrival) */}
        <box flexDirection="row" gap={2} marginTop={1}>
          {choices.map((ch, idx) => {
            const sel = idx === focusedIdx;
            const fg = sel
              ? T.paper
              : ch.tone === "working"
                ? T.working
                : ch.tone === "danger"
                  ? T.danger
                  : T.dim;
            const bg = sel
              ? ch.tone === "working"
                ? T.working
                : ch.tone === "danger"
                  ? T.danger
                  : T.focus
              : T.selection;
            return (
              <box
                key={ch.id}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={bg}
                onMouseDown={() => {
                  setFocusedIdx(idx);
                  void activate(idx);
                }}
              >
                <text fg={fg}>{sel ? <b>{ch.label}</b> : ch.label}</text>
              </box>
            );
          })}
        </box>

        <KeyHints
          hints={
            stillPending
              ? [
                  { key: "Tab / ←→", label: "select choice" },
                  { key: "Enter", label: "confirm selected" },
                  { key: "Esc", label: "leave pending" },
                ]
              : [{ key: "Esc / Enter", label: "close" }]
          }
          width={innerW}
        />
      </box>
    </ModalOverlay>
  );
}
