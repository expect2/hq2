import type {
  AgentSession,
  AssistantBugReportRequest,
  AssistantCodeEditRequest,
  PendingInteraction,
  PendingNotificationAuthRequest,
} from "../../shared/protocol.js";

/**
 * The ONE source of truth for "which human request, if any, is on screen and may be answered by a
 * single key right now". Rendering (which card the Agents preview / full-screen `SessionView` /
 * `AssistantView` draws), approval arming (the `APPROVAL_ARM_MS` timer), keyboard dispatch and the
 * footer's "card pending" hint all consume the value returned here — so the card the operator
 * sees is always exactly the request a key answers.
 *
 * Priority (defined only here):
 *   Agents tab (the agent conversation actually rendered):
 *     1. `notification-auth` — the agent asked to notify the human
 *     2. `interaction`       — structured permission / question card (`pendingInteraction`)
 *     3. `raw-waiting`       — `waiting_for_input` without a card (raw `1` / `y` / `a` / `n` passthrough)
 *   Assistant tab (configured Assistant view):
 *     1. `assistant-code-edit`  — code-edit authorization
 *     2. `assistant-bug-report` — bug-report review
 *     3. `interaction`          — the Assistant's own structured card
 *   Anything else (Board, plugin views, Agents list-only / welcome / team overview) → none.
 */

export type ActiveRequestKind =
  | "assistant-code-edit"
  | "assistant-bug-report"
  | "interaction"
  | "notification-auth"
  | "raw-waiting";

export type ActiveRequest =
  | { kind: "assistant-code-edit"; key: string; request: AssistantCodeEditRequest }
  | { kind: "assistant-bug-report"; key: string; request: AssistantBugReportRequest }
  | {
      kind: "interaction";
      key: string;
      /** Whose conversation the card belongs to. */
      scope: "agent" | "assistant";
      sessionId: string;
      session: AgentSession;
      interaction: PendingInteraction;
      /** A typed note + Enter in the composer answers this card (deny-with-note / free-text answer). */
      acceptsNote: boolean;
    }
  | {
      kind: "notification-auth";
      key: string;
      sessionId: string;
      session: AgentSession;
      request: PendingNotificationAuthRequest;
    }
  | { kind: "raw-waiting"; key: string; sessionId: string; session: AgentSession };

export interface ActiveRequestAgentsInput {
  /** Session open in the full-screen `SessionView` (wins over the list / preview). */
  fullScreenSession: AgentSession | null;
  /** Agent selected in the sidebar (null when a team row / nothing is selected). */
  selectedSession: AgentSession | null;
  /** Narrow single-pane layout (< `NARROW_LAYOUT_COLUMNS`): only ONE of list / conversation shows. */
  narrowLayout: boolean;
  /** Agents-tab pane focus. In the narrow layout `list` means the conversation is NOT rendered. */
  paneFocus: "list" | "conversation";
  /** The empty-state welcome pane replaces the Agents panes. */
  welcomeShown?: boolean;
  /** The full-screen view shows the "attach queued" card instead of any request card. */
  attachQueued?: boolean;
  /** `pendingInteraction` of the rendered agent's transcript (must belong to that agent). */
  interaction: PendingInteraction | null | undefined;
  /**
   * `sessionId` of the transcript `interaction` came from. The resolver REFUSES an interaction whose
   * transcript belongs to another session than the rendered agent (e.g. a cached transcript while
   * the new one is still loading) — missing ids are treated as a mismatch.
   */
  interactionSessionId: string | null | undefined;
  /** All pending notification-authorization requests (filtered to the rendered agent here). */
  notificationAuthRequests: readonly PendingNotificationAuthRequest[] | null | undefined;
}

export interface ActiveRequestAssistantInput {
  /** The Assistant is configured (otherwise the setup screen renders, no cards). */
  configured: boolean;
  session: AgentSession | null | undefined;
  codeEdit: AssistantCodeEditRequest | null | undefined;
  bugReport: AssistantBugReportRequest | null | undefined;
  /** `pendingInteraction` of the Assistant transcript. */
  interaction: PendingInteraction | null | undefined;
  /** `sessionId` of that transcript (must equal `session.id`, otherwise the card is refused). */
  interactionSessionId: string | null | undefined;
}

export interface ActiveRequestInput {
  activeTab: "agents" | "board" | "assistant" | "plugin";
  /** Any overlay (modal, Help, Settings, palette, delete / handoff dialog) is open. */
  overlayOpen: boolean;
  agents?: ActiveRequestAgentsInput;
  assistant?: ActiveRequestAssistantInput;
}

/** Whether a structured card accepts a typed note + Enter as its answer. */
export function interactionAcceptsNote(interaction: PendingInteraction): boolean {
  return interaction.kind === "question" || interaction.allowComment !== false;
}

/** The agent whose conversation (preview or full-screen) is actually on screen, if any. */
export function resolveRenderedAgent(
  agents: ActiveRequestAgentsInput,
): { session: AgentSession; surface: "full-screen" | "preview" } | null {
  if (agents.fullScreenSession) return { session: agents.fullScreenSession, surface: "full-screen" };
  if (agents.welcomeShown) return null;
  if (agents.narrowLayout && agents.paneFocus === "list") return null;
  if (agents.selectedSession) return { session: agents.selectedSession, surface: "preview" };
  return null;
}

function agentRequest(agents: ActiveRequestAgentsInput): ActiveRequest | null {
  const rendered = resolveRenderedAgent(agents);
  if (!rendered) return null;
  if (rendered.surface === "full-screen" && agents.attachQueued) return null;
  const session = rendered.session;
  const notify = agents.notificationAuthRequests?.find((r) => r.sessionId === session.id);
  if (notify) {
    return {
      kind: "notification-auth",
      key: `notification-auth:${session.id}:${notify.id}`,
      sessionId: session.id,
      session,
      request: notify,
    };
  }
  if (agents.interaction && agents.interactionSessionId === session.id) {
    return {
      kind: "interaction",
      key: `interaction:agent:${session.id}:${agents.interaction.id}`,
      scope: "agent",
      sessionId: session.id,
      session,
      interaction: agents.interaction,
      acceptsNote: interactionAcceptsNote(agents.interaction),
    };
  }
  if (session.status === "waiting_for_input") {
    // The prompt text is part of the identity: a new prompt re-arms even without leaving the state.
    return {
      kind: "raw-waiting",
      key: `raw-waiting:${session.id}:${session.statusDetail ?? ""}`,
      sessionId: session.id,
      session,
    };
  }
  return null;
}

function assistantRequest(asst: ActiveRequestAssistantInput): ActiveRequest | null {
  if (!asst.configured) return null;
  if (asst.codeEdit) {
    return { kind: "assistant-code-edit", key: `assistant-code-edit:${asst.codeEdit.id}`, request: asst.codeEdit };
  }
  if (asst.bugReport) {
    return { kind: "assistant-bug-report", key: `assistant-bug-report:${asst.bugReport.id}`, request: asst.bugReport };
  }
  if (asst.interaction && asst.session && asst.interactionSessionId === asst.session.id) {
    return {
      kind: "interaction",
      key: `interaction:assistant:${asst.session.id}:${asst.interaction.id}`,
      scope: "assistant",
      sessionId: asst.session.id,
      session: asst.session,
      interaction: asst.interaction,
      acceptsNote: interactionAcceptsNote(asst.interaction),
    };
  }
  return null;
}

/**
 * The request card currently DRAWN on screen (ignores overlays: content keeps rendering, dimmed,
 * beneath an overlay). Views render exactly this; nothing else may draw an answerable card.
 */
export function resolveDisplayedRequest(
  input: Omit<ActiveRequestInput, "overlayOpen"> & { overlayOpen?: boolean },
): ActiveRequest | null {
  if (input.activeTab === "agents") return input.agents ? agentRequest(input.agents) : null;
  if (input.activeTab === "assistant") return input.assistant ? assistantRequest(input.assistant) : null;
  return null;
}

/**
 * The request that is displayed AND may be answered by keys right now: the displayed request,
 * unless an overlay owns the keyboard (then nothing is answerable and the arming timer resets).
 */
export function resolveActiveRequest(input: ActiveRequestInput): ActiveRequest | null {
  if (input.overlayOpen) return null;
  return resolveDisplayedRequest(input);
}

/** Single-key answers each request kind accepts (used by dispatch; `e` = view/edit bug draft is not an answer). */
export function isRequestAnswerKey(request: ActiveRequest, sequence: string | undefined, keyName?: string): boolean {
  const seq = sequence ?? "";
  switch (request.kind) {
    case "assistant-code-edit":
      return /^[yYaAnN]$/.test(seq) || keyName === "escape";
    case "assistant-bug-report":
      return /^[yYnN]$/.test(seq) || keyName === "escape";
    case "interaction": {
      if (/^[1-9]$/.test(seq) && Number.parseInt(seq, 10) <= request.interaction.options.length) return true;
      return request.interaction.kind === "permission" && /^[yanYAN]$/.test(seq);
    }
    case "notification-auth":
      return /^[ynYN]$/.test(seq);
    case "raw-waiting":
      return seq === "1" || seq === "y" || seq === "a" || seq === "n";
  }
}
