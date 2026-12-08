import { useState } from "react";
import type { AssistantStateSnapshot } from "../../shared/protocol.js";
import type { Hq2TuiBackend } from "../App.js";
import { ConsentDialog } from "./ConsentDialog.js";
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
  const [edited, setEdited] = useState(false);
  const codeEdit = consent.kind === "assistant-code-edit";
  const current = codeEdit ? assistant?.pendingCodeEditRequest : assistant?.pendingBugReportRequest;
  const pending = current?.id === consent.request.id;
  const choices = codeEdit
    ? [{ key: "y", label: "Approve once" }, { key: "a", label: "Approve for session" }, { key: "n", label: "Deny" }]
    : [{ key: "y", label: "Submit to GitHub" }, ...(editDraft ? [{ key: "e", label: "View/edit draft" }] : []), { key: "n", label: "Cancel" }];

  async function choose(key: string) {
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
  }

  const details = codeEdit
    ? [consent.request.sourceRepoPath, "", consent.request.reason]
    : [
        `GitHub repository: ${consent.request.repo}`,
        `Draft: ${consent.request.filePath}`,
        "",
        ...(edited ? ["Submission will use the draft saved on disk."] : [consent.request.title, "", consent.request.body]),
      ];
  return (
    <ConsentDialog
      title={codeEdit ? "Review assistant code edit" : "Review assistant bug report"}
      details={details.join("\n")}
      choices={choices}
      pending={pending}
      columns={columns}
      rows={rows}
      onChoose={choose}
      onClose={onClose}
    />
  );
}
