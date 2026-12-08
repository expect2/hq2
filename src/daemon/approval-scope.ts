import type {
  InteractionOption,
  PendingInteraction,
  SingleActionApprovalClassification,
} from "../shared/protocol.js";

const BROAD_OPTION_SCOPE_RE =
  /session|turn|always|forever|workspace|all\s+future|permanent|persistently/i;
const BROAD_INTERACTION_TEXT_RE =
  /\b(?:for\s+this\s+(?:turn|session)|this\s+(?:turn|session)|turn[- ]wide|session[- ]wide|all\s+future|always\s+allow|allow\s+always|grant\s+additional\s+permissions|entire\s+workspace|workspace[- ]wide)\b/i;

export const BROADER_SCOPE_APPROVAL_NOTE =
  "Broader scope approval — decide in hq2 Activity";
export const INCOMPLETE_FILE_CHANGE_APPROVAL_NOTE =
  "File change details are incomplete for phone review — decide in hq2 Activity";

const FILE_MODIFICATION_TOOL_RE =
  /\b(?:file\s*change|edit|write|patch|apply_patch|multiedit|notebookedit)\b/i;
const FILE_MODIFICATION_TITLE_RE = /approve\s+file\s+changes?/i;
const FILE_WRITE_TOOL_RE = /\b(?:write|write_file|create_file)\b/i;
const MULTI_EDIT_TOOL_RE = /\bmultiedit\b/i;

function isFileModificationInteraction(interaction: PendingInteraction): boolean {
  return (
    FILE_MODIFICATION_TOOL_RE.test(interaction.toolName ?? "") ||
    FILE_MODIFICATION_TITLE_RE.test(interaction.title ?? "")
  );
}

function hasCompleteProposedEdit(interaction: PendingInteraction): boolean {
  const edit = interaction.proposedEdit;
  if (!edit || typeof edit.filePath !== "string" || !edit.filePath.trim()) {
    return false;
  }
  if (edit.edits !== undefined) {
    if (!Array.isArray(edit.edits) || edit.edits.length === 0) {
      return false;
    }
    return edit.edits.every(
      (entry) =>
        Boolean(entry) &&
        typeof entry.newText === "string" &&
        typeof entry.oldText === "string",
    );
  }
  if (MULTI_EDIT_TOOL_RE.test(interaction.toolName ?? "")) {
    return false;
  }
  if (typeof edit.newText !== "string") {
    return false;
  }
  return FILE_WRITE_TOOL_RE.test(interaction.toolName ?? "") || typeof edit.oldText === "string";
}

function isSafeOneTimeAllowOption(o: InteractionOption): boolean {
  const nativeKind = o.nativeKind?.trim().toLowerCase();
  if (nativeKind && nativeKind !== "allow_once") {
    return false;
  }
  const decision = o.decision as string | undefined;
  if (decision !== "allow" && decision !== "allow_once") {
    return false;
  }
  const optionText = `${o.id} ${o.label} ${o.description ?? ""}`;
  return !BROAD_OPTION_SCOPE_RE.test(optionText);
}

function isSafeOneTimeDenyOption(o: InteractionOption): boolean {
  if (o.decision !== "deny") return false;
  const nativeKind = o.nativeKind?.trim().toLowerCase();
  if (nativeKind && nativeKind !== "reject_once" && nativeKind !== "deny_once") {
    return false;
  }
  const optionText = `${o.id} ${o.label} ${o.description ?? ""}`;
  return !BROAD_OPTION_SCOPE_RE.test(optionText);
}

/**
 * Fail-closed classifier for single-action plugin approvals.
 *
 * Returns `eligible: true` ONLY when:
 * 1. `interaction.kind === "permission"` (never questions or unknown kinds),
 * 2. Neither `title` nor `detail` indicates a broader turn/session/always/workspace grant,
 * 3. `interaction.options` contains an explicit single-action allow option
 *    (`nativeKind === "allow_once"` / `decision === "allow_once"`, or safe `decision === "allow"`),
 * 4. `interaction.options` contains a verified one-time denial option
 *    (`nativeKind === "reject_once"` / `"deny_once"`, or safe `decision === "deny"` not matching persistent/always scope).
 */
export function classifySingleActionApproval(
  interaction: PendingInteraction,
): SingleActionApprovalClassification {
  if (interaction.kind !== "permission") {
    return { eligible: false };
  }

  const options = Array.isArray(interaction.options) ? interaction.options : [];

  const safeDenyOptions = options.filter(isSafeOneTimeDenyOption);
  const preferredDeny =
    safeDenyOptions.find((o) => {
      const nk = o.nativeKind?.trim().toLowerCase();
      return nk === "reject_once" || nk === "deny_once";
    }) ?? safeDenyOptions[0];
  const denyOptionId = preferredDeny?.id;
  const hasAnyDeny = options.some((o) => o.decision === "deny");

  const titleDetail = [interaction.title, interaction.detail].filter(Boolean).join("\n");
  if (BROAD_INTERACTION_TEXT_RE.test(titleDetail)) {
    return {
      eligible: false,
      ...(denyOptionId ? { denyOptionId } : {}),
      scopeNote: BROADER_SCOPE_APPROVAL_NOTE,
    };
  }

  const safeAllowOptions = options.filter(isSafeOneTimeAllowOption);
  const allowOnceOption =
    safeAllowOptions.find((o) => o.nativeKind?.trim().toLowerCase() === "allow_once") ??
    safeAllowOptions.find((o) => (o.decision as string | undefined) === "allow_once") ??
    safeAllowOptions[0];

  if (!allowOnceOption) {
    const hasBroaderAllow = options.some(
      (o) =>
        o.decision === "allow" ||
        o.decision === "allow_session" ||
        o.decision === "allow_always",
    );
    return {
      eligible: false,
      ...(denyOptionId ? { denyOptionId } : {}),
      ...(hasBroaderAllow ? { scopeNote: BROADER_SCOPE_APPROVAL_NOTE } : {}),
    };
  }

  if (!denyOptionId) {
    return {
      eligible: false,
      ...(hasAnyDeny ? { scopeNote: BROADER_SCOPE_APPROVAL_NOTE } : {}),
    };
  }

  if (isFileModificationInteraction(interaction) && !hasCompleteProposedEdit(interaction)) {
    return {
      eligible: false,
      denyOptionId,
      scopeNote: INCOMPLETE_FILE_CHANGE_APPROVAL_NOTE,
    };
  }

  return {
    eligible: true,
    allowOnceOptionId: allowOnceOption.id,
    denyOptionId,
  };
}
