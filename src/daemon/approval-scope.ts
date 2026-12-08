import type {
  InteractionOption,
  PendingInteraction,
  SingleActionApprovalClassification,
} from "../shared/protocol.js";

const BROAD_OPTION_SCOPE_RE =
  /session|turn|always|forever|workspace|all\s+future|permanent|persistently/i;
const BROAD_NATIVE_DENY_KIND_RE = /always|session|turn|forever|permanent/i;
const BROAD_INTERACTION_TEXT_RE =
  /\b(?:for\s+this\s+(?:turn|session)|this\s+(?:turn|session)|turn[- ]wide|session[- ]wide|all\s+future|always\s+allow|allow\s+always|grant\s+additional\s+permissions|entire\s+workspace|workspace[- ]wide)\b/i;

export const BROADER_SCOPE_APPROVAL_NOTE =
  "Broader scope approval — decide in hq2 Activity";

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
  if (nativeKind && BROAD_NATIVE_DENY_KIND_RE.test(nativeKind)) {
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

  return {
    eligible: true,
    allowOnceOptionId: allowOnceOption.id,
    denyOptionId,
  };
}
