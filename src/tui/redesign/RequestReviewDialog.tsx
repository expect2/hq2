import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type {
  AgentSession,
  PendingInteraction,
  PermissionDecision,
  SessionTranscriptSnapshot,
} from "../../shared/protocol.js";
import { SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { ModalOverlay } from "../ui/ModalOverlay.js";
import { KeyHints } from "../ui/KeyHints.js";
import { wrapTextLines } from "../text-wrap.js";
import { NOTHING_CHOSEN_LINE, permissionChoiceLabel } from "./request-wording.js";
import { usesPersistentAcp } from "./model.js";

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
  /** The live session's transcript, which says whether it runs persistent ACP. */
  liveTranscript?: SessionTranscriptSnapshot;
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
  liveSession,
  liveTranscript,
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
  // Set synchronously at the moment of the first submit: two Enters in one input burst arrive before React
  // re-renders, so `submitting` state alone would let the second one answer the same request again.
  const submittingRef = useRef(false);
  const promptScrollRef = useRef<ScrollBoxRenderable | null>(null);

  /** Sends one response at most; a failure releases the guard so the human can try again. */
  const sendOnce = async (choice: RequestReviewResponseChoice) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onRespond(choice);
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      const why = err instanceof Error ? err.message : String(err);
      setErrorMsg(`Your answer was not sent (${why}). Press Enter to try again.`);
    }
  };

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
  // The choices in a row, in plain words. Leaving the request waiting is Esc, not a choice in the row.
  const choices: Array<{
    id: string;
    label: string;
    tone: "working" | "danger" | "default";
    optionId?: string;
    decision?: PermissionDecision;
  }> =
    rawOptions.length > 0
      ? rawOptions.map((o) => ({
          id: o.id,
          // ACP options can differ in scope even when they map to the same hq2 decision
          // (grok's reject-once vs reject-always, "don't ask again for bash commands"): keep them.
          label: liveSession && usesPersistentAcp(liveSession, liveTranscript) ? o.label : permissionChoiceLabel(o.decision, o.label),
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
          { id: "allow", label: "Approve once", tone: "working" as const, decision: "allow" as const },
          { id: "deny", label: "Refuse", tone: "danger" as const, decision: "deny" as const },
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
    if (submittingRef.current) return;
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

    await sendOnce({
      optionId: hasMultipleQuestions ? undefined : optionId,
      decision: "allow",
      comment: summaryComment,
      answers,
    });
  };

  const activate = async (idx: number) => {
    if (submittingRef.current) return;
    const ch = choices[idx];
    if (!ch) return;
    if (!stillPending) {
      onLeavePending();
      return;
    }
    await sendOnce({ optionId: ch.optionId, decision: ch.decision });
  };

  /** Scrolls the request text inside the card; the choices and hints below it stay where they are. */
  const scrollPrompt = (how: "pageup" | "pagedown" | "home" | "end") => {
    const sb = promptScrollRef.current;
    if (!sb || sb.isDestroyed) return;
    const page = Math.max(1, sb.viewport.height - 1);
    if (how === "pageup") sb.scrollBy(-page);
    else if (how === "pagedown") sb.scrollBy(page);
    else if (how === "home") sb.scrollTo(0);
    else sb.scrollTo(Infinity);
  };

  useKeyboard((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      key.stopPropagation();
      onLeavePending();
      return;
    }
    if (key.name === "pageup" || key.name === "pagedown") {
      key.preventDefault();
      key.stopPropagation();
      scrollPrompt(key.name);
      return;
    }
    // Home/End read the request too, except while typing an answer (there they move the caret).
    if (
      (key.name === "home" || key.name === "end") &&
      !(isQuestion && questionFocus === "input" && answerText.length > 0)
    ) {
      key.preventDefault();
      key.stopPropagation();
      scrollPrompt(key.name);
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
    // While the answer is being sent, the card is settled: further keys (Enter above all) do nothing.
    if (submittingRef.current) {
      if (key.name === "return" || key.name === "kpenter" || key.name === "tab" || key.name === "up" || key.name === "down" || key.name === "left" || key.name === "right") {
        key.preventDefault();
        key.stopPropagation();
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
      // Up/Down walk the list: the options in order, then the free-text box (and around again).
      if (questionOptions.length > 0 && (key.name === "up" || key.name === "down")) {
        key.preventDefault();
        key.stopPropagation();
        const n = questionOptions.length;
        // Positions 0..n-1 are the options, n is the text box.
        const pos = questionFocus === "input" ? n : optionIdx;
        const next = key.name === "down" ? (pos + 1) % (n + 1) : (pos - 1 + n + 1) % (n + 1);
        if (next === n) {
          setQuestionFocus("input");
        } else {
          setQuestionFocus("option");
          setOptionIdx(next);
        }
        return;
      }
      if (questionFocus === "option" && questionOptions.length > 0) {
        if (key.name === "left") {
          key.preventDefault();
          key.stopPropagation();
          setOptionIdx((i) => (i - 1 + questionOptions.length) % questionOptions.length);
          return;
        }
        if (key.name === "right") {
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
  const wrapW = Math.max(24, innerW - 2);
  const interaction = request.interaction;

  // What the agent wants to run, in full: the command, or the tool and what it acts on.
  const toolName = interaction.toolName?.trim();
  const rawDetail = interaction.detail?.trim();
  const runText = rawDetail
    ? toolName && toolName !== rawDetail && !/^(bash|shell|exec|command)$/i.test(toolName)
      ? `${toolName} ${rawDetail}`
      : rawDetail
    : null;
  const promptText = isQuestion
    ? activeQuestion
      ? activeQuestion.header && activeQuestion.header !== activeQuestion.question
        ? `${activeQuestion.header}: ${activeQuestion.question}`
        : activeQuestion.question
      : interaction.detail || interaction.title
    : (runText ?? interaction.title);
  const promptLines = wrapTextLines(promptText, wrapW);
  const whereLine = `in ${request.cwd || "an unknown folder"}${
    request.host && request.host !== "local" ? ` on ${request.host}` : ""
  }`;

  const modalTitle = isQuestion
    ? hasMultipleQuestions
      ? `${request.agentName} asks you a question (${questionIdx + 1} of ${questions.length})`
      : `${request.agentName} asks you a question`
    : `${request.agentName} asks permission`;

  const isFinalQuestion = !hasMultipleQuestions || questionIdx === questions.length - 1;

  // The request text gets the rows the rest of the card leaves free, so the choices and the hint row always stay
  // on screen at the bottom of the card and the text scrolls above them.
  const fixedRows =
    2 /* frame borders */ +
    2 /* status line (sending / error) and its gap */ +
    1 /* gap below the request */ +
    2 /* gap and hint row */ +
    (stillPending ? 0 : 4) +
    (isQuestion
      ? (hasMultipleQuestions ? questions.length + 1 : 0) +
        (questionOptions.length > 0 ? questionOptions.length + 1 : 0) +
        6 /* label, input box, "goes to" line, gap */ +
        2 /* "nothing chosen" line and its gap */ +
        1 /* Send / Leave row */
      : (runText ? 1 : 0) + 1 /* where */ + 3 /* choices, gap, status line */);
  const promptRoom = Math.max(3, rows - 2 - fixedRows);
  const promptHeight = Math.max(1, Math.min(promptRoom, promptLines.length));
  const promptOverflows = promptLines.length > promptHeight;
  const readRestHint = promptOverflows ? [{ key: "PgUp/PgDn", label: "read the rest" }] : [];
  const statusLine = submitting
    ? { fg: T.working, text: "Sending your answer…" }
    : errorMsg
      ? { fg: T.danger, text: errorMsg }
      : null;

  return (
    <ModalOverlay
      title={modalTitle}
      width={modalW}
      tone={stillPending ? "warn" : "neutral"}
      // The card's own hint row says what Esc does here; the frame repeats nothing.
      closeHint=""
    >
      <box flexDirection="column" gap={1}>
        {!stillPending ? (
          <box padding={1} backgroundColor={T.selection}>
            <text fg={T.warn}>
              This request was already answered or withdrawn. Nothing will be sent to another request.
            </text>
          </box>
        ) : null}

        {/* Multi-question progress (each question keeps its own independent answer) */}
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
                  {answered ? <span fg={T.muted}>  answered: {answered}</span> : null}
                </text>
              );
            })}
          </box>
        ) : null}

        {/* The request in full: the whole command or question, wrapped, never cut (scrolls when very long) */}
        <box flexDirection="column">
          {!isQuestion && runText ? <text fg={T.muted}>Run:</text> : null}
          <scrollbox
            ref={promptScrollRef}
            height={promptHeight}
            width={innerW}
            backgroundColor={isQuestion ? T.paper : T.codeBg}
            paddingLeft={1}
            paddingRight={1}
          >
            <box flexDirection="column">
              {promptLines.map((line, idx) => (
                <text key={idx} fg={isQuestion || !runText ? T.ink : T.code}>
                  {line}
                </text>
              ))}
            </box>
          </scrollbox>
          {!isQuestion ? <text fg={T.dim}>{whereLine}</text> : null}
        </box>

        {statusLine ? <text fg={statusLine.fg}>{statusLine.text}</text> : null}

        {isQuestion ? (
          <box flexDirection="column" gap={1}>
            {questionOptions.length > 0 ? (
              <box flexDirection="column">
                {questionOptions.map((opt, idx) => {
                  const sel = questionFocus === "option" && idx === optionIdx;
                  return (
                    <box
                      key={opt.id}
                      backgroundColor={sel ? T.selection : undefined}
                      onMouseDown={() => {
                        setQuestionFocus("option");
                        setOptionIdx(idx);
                        void submitQuestionStep(opt.label, opt.id);
                      }}
                    >
                      <text>
                        <span fg={T.focus}>{sel ? "▸ " : "  "}</span>
                        <span fg={sel ? T.ink : T.dim}>{sel ? <b>{opt.label}</b> : opt.label}</span>
                        {opt.description ? <span fg={T.muted}>{`  ${opt.description}`}</span> : null}
                      </text>
                    </box>
                  );
                })}
              </box>
            ) : null}

            <box flexDirection="column">
              <text fg={T.muted}>
                {questionOptions.length > 0 ? "Or type your own answer:" : "Your answer:"}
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
                  focused={stillPending && !submitting && questionFocus === "input"}
                  placeholder={
                    isFinalQuestion
                      ? "Type your answer and press Enter…"
                      : "Type your answer and press Enter for the next question…"
                  }
                />
              </box>
              <text fg={T.muted}>{`Your answer goes to ${request.agentName} only.`}</text>
            </box>

            {stillPending && !submitting && questionOptions.length > 0 && questionFocus === "input" && !answerText.trim() ? (
              <text fg={T.warn}>Nothing is chosen yet. Choose with ↑ ↓ or type an answer, then press Enter.</text>
            ) : null}

            <box flexDirection="row" gap={3}>
              {hasMultipleQuestions && questionIdx > 0 ? (
                <text fg={T.dim} onMouseDown={() => switchToQuestion(questionIdx - 1)}>
                  Back
                </text>
              ) : null}
              <text
                fg={answerText.trim() ? T.ink : T.muted}
                onMouseDown={() => void submitQuestionStep(answerText)}
              >
                <b>{isFinalQuestion ? "Send answer" : "Next question"}</b>
              </text>
              <text fg={T.dim} onMouseDown={onLeavePending}>
                Leave it waiting
              </text>
            </box>
          </box>
        ) : (
          /* Deliberate permission choices (none lit on arrival, so a stray Enter approves nothing) */
          <box flexDirection="column" gap={1}>
            <box flexDirection="row" gap={2} flexWrap="wrap">
              {choices.map((ch, idx) => {
                const sel = idx === focusedIdx;
                const fg = ch.tone === "working" ? T.working : ch.tone === "danger" ? T.danger : T.dim;
                return (
                  <box
                    key={ch.id}
                    paddingRight={1}
                    backgroundColor={sel ? T.selection : undefined}
                    onMouseDown={() => {
                      setFocusedIdx(idx);
                      void activate(idx);
                    }}
                  >
                    <text>
                      <span fg={T.focus}>{sel ? "▸ " : "  "}</span>
                      <span fg={sel ? T.ink : fg}>{sel ? <b>{ch.label}</b> : ch.label}</span>
                    </text>
                  </box>
                );
              })}
              {proposedEdit && onOpenProposedEdit ? (
                <box paddingLeft={1} paddingRight={1} onMouseDown={() => void onOpenProposedEdit(proposedEdit)}>
                  <text fg={T.focus}>View proposed edit</text>
                </box>
              ) : null}
            </box>
            {stillPending && !submitting ? (
              <text fg={focusedIdx < 0 ? T.warn : T.muted}>
                {focusedIdx < 0
                  ? NOTHING_CHOSEN_LINE
                  : `Enter confirms your choice: ${choices[focusedIdx]?.label ?? ""}.`}
              </text>
            ) : null}
          </box>
        )}

        <KeyHints
          hints={
            !stillPending
              ? [{ key: "Esc", label: "close" }]
              : submitting
                ? [...readRestHint, { key: "Esc", label: "close" }]
                : isQuestion
                  ? [
                      ...(questionOptions.length > 0 ? [{ key: "↑ ↓", label: "choose" }] : []),
                      {
                        key: "Enter",
                        label: promptOverflows
                          ? isFinalQuestion
                            ? "send"
                            : "next"
                          : isFinalQuestion
                            ? "send your answer"
                            : "next question",
                      },
                      ...readRestHint,
                      { key: "Esc", label: promptOverflows ? "leave waiting" : "leave it waiting" },
                    ]
                  : [
                      { key: "← →", label: "choose" },
                      { key: "Enter", label: promptOverflows ? "confirm" : "confirm your choice" },
                      ...readRestHint,
                      { key: "Esc", label: promptOverflows ? "leave waiting" : "leave it waiting" },
                    ]
          }
          width={innerW}
        />
      </box>
    </ModalOverlay>
  );
}
