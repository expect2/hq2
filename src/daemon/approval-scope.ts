import type {
  PendingInteraction,
  SingleActionApprovalClassification,
} from "../shared/protocol.js";

const BROAD_OPTION_SCOPE_RE = /session|turn|always|forever|workspace|all\s+future/i;
const BROAD_INTERACTION_TEXT_RE =
  /\b(?:for\s+this\s+(?:turn|session)|this\s+(?:turn|session)|turn[- ]wide|session[- ]wide|all\s+future|always\s+allow|allow\s+always|grant\s+additional\s+permissions|entire\s+workspace|workspace[- ]wide)\b/i;

export const BROADER_SCOPE_APPROVAL_NOTE =
  "Broader scope approval — decide in hq2 Activity";

/**
 * Fail-closed classifier for single-action plugin approvals.
 *
 * Returns `eligible: true` ONLY when:
 * 1. `interaction.kind === "permission"` (never questions or unknown kinds),
 * 2. Neither `title` nor `detail` indicates a broader turn/session/always/workspace grant,
 * 3. `interaction.options` contains an explicit single-action allow option
 *    (`decision === "allow_once"` OR (`decision === "allow"` without broad-scope wording in id/label/description)),
 * 4. `interaction.options` contains an explicit `deny` option (`decision === "deny"`).
 */
export function classifySingleActionApproval(
  interaction: PendingInteraction,
): SingleActionApprovalClassification {
  if (interaction.kind !== "permission") {
    return { eligible: false };
  }

  const options = Array.isArray(interaction.options) ? interaction.options : [];
  const denyOption = options.find((o) => o.decision === "deny");
  const denyOptionId = denyOption?.id;

  const titleDetail = [interaction.title, interaction.detail].filter(Boolean).join("\n");
  if (BROAD_INTERACTION_TEXT_RE.test(titleDetail)) {
    return {
      eligible: false,
      ...(denyOptionId ? { denyOptionId } : {}),
      scopeNote: BROADER_SCOPE_APPROVAL_NOTE,
    };
  }

  const allowOnceOption =
    options.find((o) => (o.decision as string | undefined) === "allow_once") ??
    options.find((o) => {
      if (o.decision !== "allow") return false;
      const optionText = `${o.id} ${o.label} ${o.description ?? ""}`;
      return !BROAD_OPTION_SCOPE_RE.test(optionText);
    });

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
    return { eligible: false };
  }

  return {
    eligible: true,
    allowOnceOptionId: allowOnceOption.id,
    denyOptionId,
  };
}
