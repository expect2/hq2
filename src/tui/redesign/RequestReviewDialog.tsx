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

export interface ProposedPermissionEdit {
  filePath: string;
  oldText?: string;
  newText: string;
}

/**
 * Extracts proposed file edits from a pending permission interaction ONLY when
 * the request genuinely carries file edit content (e.g. Edit/Write tool input).
 * Returns null for shell/DB commands so "View proposed edit" is omitted cleanly (Design §7 Step 4).
 */
export function extractProposedEditFromInteraction(
  interaction: PendingInteraction,
): ProposedPermissionEdit | null {
  if (interaction.kind !== "permission") return null;
  if (interaction.proposedEdit?.filePath) {
    return interaction.proposedEdit;
  }
  const detail = interaction.detail?.trim();
  if (!detail || !detail.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as Record<string, unknown>;
  const filePath =
    (typeof rec.file_path === "string" && rec.file_path.trim()) ||
    (typeof rec.path === "string" && rec.path.trim()) ||
    (typeof rec.target_file === "string" && rec.target_file.trim()) ||
    "";
  if (!filePath) return null;

  if (typeof rec.new_string === "string") {
    return {
      filePath,
      oldText: typeof rec.old_string === "string" ? rec.old_string : "",
      newText: rec.new_string,
    };
  }
  if (typeof rec.replacement === "string") {
    return {
      filePath,
      oldText: typeof rec.target === "string" ? rec.target : "",
      newText: rec.replacement,
    };
  }
  if (typeof rec.content === "string") {
    return {
      filePath,
      oldText: undefined,
      newText: rec.content,
    };
  }
  return null;
}

export interface RequestReviewDialogProps {
  request: FrozenPermissionRequest;
  /** Live session state to detect if the request was already answered or withdrawn elsewhere. */
  stillPending: boolean;
  liveSession?: AgentSession;
  columns: number;
  rows: number;
  onRespond: (choice: RequestReviewResponseChoice) => Promise<void>;
  onOpenProposedEdit?: (edit: ProposedPermissionEdit) => Promise<void>;
  onLeavePending: () => void;
}

/**
 * Shared Request Review dialog (spec §3.7 & reviews 471, 482):
 * - Opened identically from Conversation, Activity, or Agent session.
 * - Freezes (host, sessionId, requestId) on open; detects answered/withdrawn races.
 * - Permission mode: no button has focus on arrival (`focusedIdx = -1`) so incoming Enter never approves!
 * - Question mode (`interaction.kind === "question"`): preserves an independent answer/choice per question,
 *   stepping through multi-question prompts without copying one answer into other question IDs.
 */
export function RequestReviewDialog({
  request,
  stillPending,
  columns,
  rows,
  onRespond,
  onOpenProposedEdit,
  onLeavePending,
}: RequestReviewDialogProps) {
  const isQuestion = request.interaction.kind === "question";
  const proposedEdit = extractProposedEditFromInteraction(request.interaction);
  const questions = request.interaction.questions ?? [];
  const hasMultipleQuestions = questions.length > 1;

  // Deliberately -1 on arrival for permissions so no choice is pre-selected (spec §3.7 & §4 Rule 4)
  const [focusedIdx, setFocusedIdx] = useState(-1);
  const [questionIdx, setQuestionIdx] = useState(0);
  const [answersById, setAnswersById] = useState<Record<string, string>>({});
  const [answerText, setAnswerText] = useState("");
  const [questionFocus, setQuestionFocus] = useState<"input" | "option">("input");
  const [optionIdx, setOptionIdx] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const activeQuestion = questions[Math.min(questionIdx, Math.max(0, questions.length - 1))];
  const activeQuestionId = activeQuestion?.id ?? request.interaction.id;

  // Preset choices strictly for the active question (from structured `activeQuestion.options` or `interaction.options`)
  const questionOptions: Array<{ id: string; label: string; description?: string }> =
    activeQuestion?.options && activeQuestion.options.length > 0
      ? activeQuestion.options.map((o, idx) => ({
          id: `opt_${idx}`,
          label: o.label,
          description: o.description,
        }))
      : questions.length === 0
        ? (request.interaction.options ?? []).map((o) => ({
            id: o.id,
            label: o.label,
            description: o.description,
          }))
        : [];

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

  const switchToQuestion = (nextIdx: number, updatedAnswers?: Record<string, string>) => {
    if (questions.length === 0) return;
    const clamped = Math.max(0, Math.min(questions.length - 1, nextIdx));
    const map = updatedAnswers ?? {
      ...answersById,
      ...(answerText.trim() ? { [activeQuestionId]: answerText } : {}),
    };
    setAnswersById(map);
    setQuestionIdx(clamped);
    const nextQ = questions[clamped]!;
    setAnswerText(map[nextQ.id] ?? "");
    setQuestionFocus("input");
    setOptionIdx(0);
    setErrorMsg(null);
  };

  const submitQuestionStep = async (value: string, optionId?: string) => {
    if (submitting) return;
    if (!stillPending) {
      onLeavePending();
      return;
    }
    const clean = value.trim();
    if (!clean) {
      setErrorMsg("Type an answer or select an option before continuing.");
      return;
    }

    const nextAnswersMap: Record<string, string> = {
      ...answersById,
      [activeQuestionId]: clean,
    };

    // Multi-question prompt: save this question's independent answer and advance to the next question!
    if (hasMultipleQuestions && questionIdx < questions.length - 1) {
      switchToQuestion(questionIdx + 1, nextAnswersMap);
      return;
    }

    // Final step: submit ONLY the answers the user actually gave per question ID (never duplicate across IDs; review 482)!
    const answers: Record<string, string[]> = {};
    if (questions.length > 0) {
      for (const q of questions) {
        const val = nextAnswersMap[q.id]?.trim();
        if (val) {
          answers[q.id] = [val];
        }
      }
    } else {
      answers[request.interaction.id] = [clean];
    }
    const summaryComment = Object.values(answers)
      .map((arr) => arr.join(", "))
      .join("; ");

    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onRespond({
        optionId: hasMultipleQuestions ? undefined : optionId,
        decision: "allow",
        comment: summaryComment,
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
      if (key.name === "tab" && key.shift && hasMultipleQuestions && questionIdx > 0) {
        key.preventDefault();
        key.stopPropagation();
        switchToQuestion(questionIdx - 1);
        return;
      }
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
            void submitQuestionStep(chosen.label, chosen.id);
          }
          return;
        }
      }
      if (questionFocus === "input" && (key.name === "return" || key.name === "kpenter")) {
        key.preventDefault();
        key.stopPropagation();
        void submitQuestionStep(answerText);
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
    ? activeQuestion
      ? activeQuestion.header
        ? `${activeQuestion.header}: ${activeQuestion.question}`
        : activeQuestion.question
      : request.interaction.detail || request.interaction.title
    : request.interaction.detail || request.interaction.title;
  const promptLines = wrapTextLines(promptText, Math.max(24, innerW - 2));

  const modalTitle = !isQuestion
    ? "Review permission"
    : hasMultipleQuestions
      ? `Answer question (${questionIdx + 1} of ${questions.length})`
      : "Answer question";

  const isFinalQuestion = !hasMultipleQuestions || questionIdx === questions.length - 1;

  return (
    <ModalOverlay
      title={modalTitle}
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

        {/* Multi-question progress bar (each question keeps its own independent answer) */}
        {isQuestion && hasMultipleQuestions ? (
          <box flexDirection="column">
            {questions.map((q, idx) => {
              const answered = answersById[q.id]?.trim();
              const isCurrent = idx === questionIdx;
              return (
                <text
                  key={q.id}
                  onMouseDown={() => switchToQuestion(idx)}
                >
                  <span fg={isCurrent ? T.focus : answered ? T.working : T.muted}>
                    {isCurrent ? "▸ " : answered ? "✓ " : "· "}
                  </span>
                  <span fg={isCurrent ? T.ink : T.dim}>
                    {isCurrent ? <b>{idx + 1}. {q.header || q.question}</b> : `${idx + 1}. ${q.header || q.question}`}
                  </span>
                  {answered ? <span fg={T.muted}>  → {answered}</span> : null}
                </text>
              );
            })}
          </box>
        ) : null}

        {/* Full unclipped command or active question text (scrollable) */}
        <scrollbox
          height={Math.min(Math.max(3, rows - 18), Math.max(3, promptLines.length + 1))}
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
                          void submitQuestionStep(opt.label, opt.id);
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
              <text fg={T.muted}>
                {hasMultipleQuestions
                  ? `Answer for question ${questionIdx + 1}:`
                  : "Your answer:"}
              </text>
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
                  placeholder={
                    isFinalQuestion
                      ? "Type your answer and press Enter…"
                      : "Type answer and press Enter for next question…"
                  }
                />
              </box>
            </box>

            <box flexDirection="row" gap={2}>
              {hasMultipleQuestions && questionIdx > 0 ? (
                <box
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={T.selection}
                  onMouseDown={() => switchToQuestion(questionIdx - 1)}
                >
                  <text fg={T.dim}>Back</text>
                </box>
              ) : null}
              <box
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={answerText.trim() ? T.working : T.selection}
                onMouseDown={() => void submitQuestionStep(answerText)}
              >
                <text fg={answerText.trim() ? T.paper : T.muted}>
                  <b>{isFinalQuestion ? "Send answer" : "Next question"}</b>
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
          /* Deliberate permission choice buttons (none pre-selected on arrival; explicitly stated per review 487 #1) */
          <box flexDirection="column" gap={1} marginTop={1}>
            {stillPending ? (
              <text fg={focusedIdx < 0 ? T.warn : T.muted}>
                {focusedIdx < 0
                  ? "Nothing is selected yet. Choose with Tab or ←→, then press Enter."
                  : `Selected: ${choices[focusedIdx]?.label ?? ""} — press Enter to confirm.`}
              </text>
            ) : null}
            <box flexDirection="row" gap={2}>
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
              {proposedEdit && onOpenProposedEdit ? (
                <box
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={T.elevated}
                  onMouseDown={() => void onOpenProposedEdit(proposedEdit)}
                >
                  <text fg={T.focus}>
                    <b>View proposed edit</b>
                  </text>
                </box>
              ) : null}
            </box>
          </box>
        )}

        <KeyHints
          hints={
            !stillPending
              ? [{ key: "Esc / Enter", label: "close" }]
              : isQuestion
                ? [
                    { key: "Enter", label: isFinalQuestion ? "send answer" : "next question" },
                    ...(hasMultipleQuestions && questionIdx > 0
                      ? [{ key: "Shift+Tab", label: "previous" }]
                      : []),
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
