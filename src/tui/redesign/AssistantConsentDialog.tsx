import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type { AssistantStateSnapshot } from "../../shared/protocol.js";
import type { Hq2TuiBackend } from "../App.js";
import { T } from "../tokens.js";
import { ModalOverlay } from "../ui/ModalOverlay.js";
import type { AssistantConsentRequest } from "./model.js";

interface Props {
  consent: AssistantConsentRequest;
  assistant?: AssistantStateSnapshot;
  backend: Pick<Hq2TuiBackend, "respondAssistantCodeEdit" | "respondAssistantBugReport">;
  editDraft?: (path: string) => Promise<void>;
  columns: number;
  rows: number;
  onClose: () => void;
  onDone: (message: string, level: "info" | "error") => void;
}

export function AssistantConsentDialog({ consent, assistant, backend, editDraft, columns, rows, onClose, onDone }: Props) {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  const [edited, setEdited] = useState(false);
  const scroll = useRef<ScrollBoxRenderable | null>(null);
  const codeEdit = consent.kind === "assistant-code-edit";
  const current = codeEdit ? assistant?.pendingCodeEditRequest : assistant?.pendingBugReportRequest;
  const pending = current?.id === consent.request.id;
  const choices = codeEdit
    ? [{ key: "y", label: "Approve once" }, { key: "a", label: "Approve for session" }, { key: "n", label: "Deny" }]
    : [{ key: "y", label: "Submit to GitHub" }, ...(editDraft ? [{ key: "e", label: "View/edit draft" }] : []), { key: "n", label: "Cancel" }];

  async function choose(key: string) {
    if (!pending || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (codeEdit) {
        if (!backend.respondAssistantCodeEdit) throw new Error("Code-edit review is unavailable.");
        const decision = key === "y" ? "once" : key === "a" ? "session" : "deny";
        await backend.respondAssistantCodeEdit(decision, undefined, consent.request.id);
        const notice = {
          deny: "Denied the code edit.",
          once: "Authorized the code edit for this task.",
          session: "Authorized code edits for this session.",
        };
        onDone(notice[decision], "info");
      } else {
        const report = consent.request;
        if (key === "e" && editDraft) {
          await editDraft(report.filePath);
          setEdited(true);
          return;
        }
        if (!backend.respondAssistantBugReport) throw new Error("Bug-report review is unavailable.");
        const decision = key === "y" ? "submit" : "cancel";
        const { result } = await backend.respondAssistantBugReport(decision, report.id);
        if (decision === "cancel") onDone("Canceled the bug report. The draft is saved locally.", "info");
        else if (result) onDone(result.message, result.ok ? "info" : "error");
        else throw new Error("The daemon did not confirm bug-report submission.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  useKeyboard((key) => {
    if (key.ctrl || key.meta) return;
    key.preventDefault();
    key.stopPropagation();
    if (key.name === "escape" && !inFlight.current) onClose();
    else if (key.name === "pageup" || key.name === "pagedown") {
      const pane = scroll.current;
      if (pane && !pane.isDestroyed) pane.scrollBy((key.name === "pageup" ? -1 : 1) * Math.max(1, pane.viewport.height - 1));
    } else if (choices.some((choice) => choice.key === key.sequence)) void choose(key.sequence);
  });

  const details = codeEdit
    ? [consent.request.sourceRepoPath, "", consent.request.reason]
    : [
        `GitHub repository: ${consent.request.repo}`,
        `Draft: ${consent.request.filePath}`,
        "",
        ...(edited ? ["Submission will use the draft saved on disk."] : [consent.request.title, "", consent.request.body]),
      ];
  const width = Math.min(82, columns - 4);
  return (
    <ModalOverlay title={codeEdit ? "Review assistant code edit" : "Review assistant bug report"} width={width}
      closeHint="" tone={pending ? "warn" : "neutral"}
      footerHints={[{ key: "PgUp/PgDn", label: "scroll" }, { key: "esc", label: pending ? "leave pending" : "close" }]}>
      <scrollbox ref={scroll} maxHeight={Math.max(4, rows - 11)}>
        <text fg={T.ink} wrapMode="word">{details.join("\n")}</text>
      </scrollbox>
      {error ? <text fg={T.danger}>{error}</text> : null}
      {busy ? <text fg={T.dim}>Working…</text> : !pending ? <text fg={T.warn}>This request has expired or was replaced.</text> : (
        <box flexDirection="row" flexWrap="wrap" gap={2} marginTop={1}>
          {choices.map(({ key, label }) => (
            <text key={key} onMouseDown={() => void choose(key)}>
              <span fg={T.focus}>{key}</span> <span fg={T.ink}>{label}</span>
            </text>
          ))}
        </box>
      )}
    </ModalOverlay>
  );
}
