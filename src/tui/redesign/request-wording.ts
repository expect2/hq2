import type { PendingInteraction, PermissionDecision } from "../../shared/protocol.js";

/** One gold line announcing what an agent asks of the human, in plain words. */
export function requestAnnouncement(agentName: string, kind: PendingInteraction["kind"]): string {
  return kind === "question" ? `${agentName} asks you a question` : `${agentName} asks your permission`;
}

/** The line that tells the human what to do when a thread asks them for a decision. */
export function decisionAsksYouLine(author: string): string {
  return `${author} asks you for a decision. Your reply here is the answer.`;
}

/**
 * What opens a waiting request, true for the way Ctrl+] behaves in WorkspaceApp:
 * with exactly one waiting request it opens that request; with several it shows the list of them.
 * When the request's own row is lit (or the agent view has the keyboard), Enter opens it.
 */
export function requestOpenHint(opts: { enterOpens: boolean; waitingCount?: number }): string {
  if (opts.enterOpens) return "Enter opens the request";
  const n = opts.waitingCount ?? 1;
  return n > 1 ? `Ctrl+] shows the ${n} waiting requests` : "Ctrl+] opens the request";
}

/** Plain-word label for a permission choice. Unknown decisions keep the harness's own label. */
export function permissionChoiceLabel(decision: PermissionDecision | undefined, fallback: string): string {
  switch (decision) {
    case "allow":
      // A harness may grant permissions for the rest of a turn under this same decision.
      if (/^(?:allow|approve) for this turn$/i.test(fallback)) return "Approve for this turn";
      return !fallback || /^allow(?: once)?$/i.test(fallback) ? "Approve once" : fallback;
    case "allow_session":
      return "Approve for this session";
    case "allow_always":
      return "Always approve";
    case "deny":
      return "Refuse";
    default:
      return fallback;
  }
}

export const NOTHING_CHOSEN_LINE = "Nothing is chosen yet. Choose with ← →, then press Enter.";
