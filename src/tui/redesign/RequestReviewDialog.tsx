import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import type { AgentSession, PendingInteraction, PermissionDecision } from "../../shared/protocol.js";
import { SingleLineInput } from "../TextInputBox.js";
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

export interface RequestReviewResponseChoice {
  optionId?: string;
  decision?: PermissionDecision;
  comment?: string;
  answers?: Record<string, string[]>;
}

export interface RequestReviewDialogProps {
  request: FrozenPermissionRequest;
  /** Live session state to detect if the request was already answered or withdrawn elsewhere. */
  stillPending: boolean;
  liveSession?: AgentSession;
  columns: number;
  rows: number;
  onRespond: (choice: RequestReviewResponseChoice) => Promise<void>;
  onLeavePending: () => void;
}

/**
 * Shared Request Review dialog (spec §3.7 & review 471):
 * - Opened identically from Conversation, Activity, or Agent session.
 * - Freezes (host, sessionId, requestId) on open; detects answered/withdrawn races.
 * - Permission mode: no button has focus on arrival (`focusedIdx = -1`) so incoming Enter never approves!
 * - Question mode (`interaction.kind === "question"`): shows question prompt(s), optional preset choices,
 *   and a free-text answer input; submits `{ answers, comment, decision: "allow" }`.
 */
export function RequestReviewDialog({
  request,
  stillPending,
  columns,
  rows,
  onRespond,
  onLeavePending,
}: RequestReviewDialogProps) {
  const isQuestion = request.interaction.kind === "question";
  const questions = request.interaction.questions ?? [];
  const primaryQuestion = questions[0];

  // Deliberately -1 on arrival for permissions so no choice is pre-selected (spec §3.7 & §4 Rule 4)
  const [focusedIdx, setFocusedIdx] = useState(-1);
  const [answerText, setAnswerText] = useState("");
  const [questionFocus, setQuestionFocus] = useState<"input" | "option">("input");
  const [optionIdx, setOptionIdx] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Preset choices for question interactions (from structured `questions[0].options` or `interaction.options`)
  const questionOptions: Array<{ id: string; label: string; description?: string }> =
    primaryQuestion?.options && primaryQuestion.options.length > 0
      ? primaryQuestion.options.map((o, idx) => ({
          id: `opt_${idx}`,
          label: o.label,
          description: o.description,
        }))
      : (request.interaction.options ?? []).map((o) => ({
          id: o.id,
          label: o.label,
          description: o.description,
        }));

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

  const submitQuestionAnswer = async (value: string, optionId?: string) => {
    if (submitting) return;
    if (!stillPending) {
      onLeavePending();
      return;
    }
    const clean = value.trim();
    if (!clean) {
      setErrorMsg("Type an answer or select an option before submitting.");
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    const answers: Record<string, string[]> = {};
    if (questions.length > 0) {
      for (const q of questions) {
        answers[q.id] = [clean];
      }
    } else {
      answers[request.interaction.id] = [clean];
    }
    try {
      await onRespond({
        optionId,
        decision: "allow",
        comment: clean,
        answers,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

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

    if (isQuestion) {
      if (key.name === "tab" && questionOptions.length > 0) {
        key.preventDefault();
        key.stopPropagation();
        setQuestionFocus((cur) => (cur === "input" ? "option" : "input"));
        return;
      }
      if (questionFocus === "option" && questionOptions.length > 0) {
        if (key.name === "up" || key.name === "left") {
          key.preventDefault();
          key.stopPropagation();
          setOptionIdx((i) => (i - 1 + questionOptions.length) % questionOptions.length);
          return;
        }
        if (key.name === "down" || key.name === "right") {
          key.preventDefault();
          key.stopPropagation();
          setOptionIdx((i) => (i + 1) % questionOptions.length);
          return;
        }
        if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          key.stopPropagation();
          const chosen = questionOptions[optionIdx];
          if (chosen) {
            void submitQuestionAnswer(chosen.label, chosen.id);
          }
          return;
        }
      }
      if (questionFocus === "input" && (key.name === "return" || key.name === "kpenter")) {
        key.preventDefault();
        key.stopPropagation();
        void submitQuestionAnswer(answerText);
        return;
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
  const promptText = isQuestion
    ? questions.length > 0
      ? questions
          .map((q) => (q.header ? `${q.header}: ${q.question}` : q.question))
          .join("\n\n")
      : request.interaction.detail || request.interaction.title
    : request.interaction.detail || request.interaction.title;
  const promptLines = wrapTextLines(promptText, Math.max(24, innerW - 2));

  return (
    <ModalOverlay
      title={isQuestion ? "Answer question" : "Review permission"}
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

        {/* Full unclipped command or question text (scrollable) */}
        <scrollbox
          height={Math.min(Math.max(4, rows - 16), Math.max(3, promptLines.length + 1))}
          width={innerW}
          backgroundColor={T.codeBg}
          paddingLeft={1}
          paddingRight={1}
        >
          <box flexDirection="column">
            {promptLines.map((line, idx) => (
              <text key={idx} fg={isQuestion ? T.ink : T.code}>
                {line}
              </text>
            ))}
          </box>
        </scrollbox>

        {errorMsg ? <text fg={T.danger}>{errorMsg}</text> : null}

        {isQuestion ? (
          <box flexDirection="column" gap={1}>
            {questionOptions.length > 0 ? (
              <box flexDirection="column">
                <text fg={T.muted}>Options (Tab to pick, or type below):</text>
                <box flexDirection="row" gap={1} flexWrap="wrap">
                  {questionOptions.map((opt, idx) => {
                    const sel = questionFocus === "option" && idx === optionIdx;
                    return (
                      <box
                        key={opt.id}
                        paddingLeft={1}
                        paddingRight={1}
                        backgroundColor={sel ? T.focus : T.selection}
                        onMouseDown={() => {
                          setQuestionFocus("option");
                          setOptionIdx(idx);
                          void submitQuestionAnswer(opt.label, opt.id);
                        }}
                      >
                        <text fg={sel ? T.paper : T.ink}>
                          {sel ? <b>{opt.label}</b> : opt.label}
                        </text>
                      </box>
                    );
                  })}
                </box>
              </box>
            ) : null}

            <box flexDirection="column">
              <text fg={T.muted}>Your answer:</text>
              <box
                border
                borderStyle="single"
                borderColor={questionFocus === "input" ? T.focus : T.border}
                paddingLeft={1}
                paddingRight={1}
              >
                <SingleLineInput
                  value={answerText}
                  onChange={setAnswerText}
                  focused={stillPending && questionFocus === "input"}
                  placeholder="Type your answer and press Enter…"
                />
              </box>
            </box>

            <box flexDirection="row" gap={2}>
              <box
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={answerText.trim() ? T.working : T.selection}
                onMouseDown={() => void submitQuestionAnswer(answerText)}
              >
                <text fg={answerText.trim() ? T.paper : T.muted}>
                  <b>Send answer</b>
                </text>
              </box>
              <box
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={T.selection}
                onMouseDown={onLeavePending}
              >
                <text fg={T.dim}>Leave pending</text>
              </box>
            </box>
          </box>
        ) : (
          /* Deliberate permission choice buttons (none pre-selected on arrival) */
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
        )}

        <KeyHints
          hints={
            !stillPending
              ? [{ key: "Esc / Enter", label: "close" }]
              : isQuestion
                ? [
                    { key: "Enter", label: "send answer" },
                    ...(questionOptions.length > 0
                      ? [{ key: "Tab", label: "switch options/input" }]
                      : []),
                    { key: "Esc", label: "leave pending" },
                  ]
                : [
                    { key: "Tab / ←→", label: "select choice" },
                    { key: "Enter", label: "confirm selected" },
                    { key: "Esc", label: "leave pending" },
                  ]
          }
          width={innerW}
        />
      </box>
    </ModalOverlay>
  );
}
