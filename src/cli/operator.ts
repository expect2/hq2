const ALWAYS_BLOCKED_IN_ANY_SESSION = new Set([
  "tui",
  "attach",
  "down",
  "uninstall",
  "update",
  "teleport",
  "analytics on",
  "analytics off",
  "analytics clear",
  "config ide2-bin",
  "config viewer-surface",
  "config pair-human",
  "config slack-channels",
  "config plugin-approvals",
  "internal install-boot",
  "page url",
  "page open",
  "prompt edit",
  "prompt reset",
]);

export function assertNotBlockedInAgentSession(
  commandLabel: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const agentSessionId =
    env.HQ2_SESSION_ID?.trim() || env.HQ2_BOARD_PROFILE?.trim();
  const sessionKind = env.HQ2_SESSION_KIND?.trim().toLowerCase();
  const isAssistant = sessionKind === "assistant";
  const isWork = sessionKind === "work";
  if (!agentSessionId && !isAssistant && !isWork) return;
  if (isAssistant && !ALWAYS_BLOCKED_IN_ANY_SESSION.has(commandLabel)) {
    return;
  }
  throw new Error(
    isAssistant
      ? `Refused to run \`hq2 ${commandLabel}\` from inside the hq2 Assistant session.`
      : `Refused to run \`hq2 ${commandLabel}\` from inside an agent session ($HQ2_SESSION_ID=${agentSessionId || sessionKind}). Lifecycle & host configuration commands are reserved for the human operator.`,
  );
}
