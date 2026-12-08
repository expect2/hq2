/**
 * Structural types for the first-party `plugins/slack` daemon plugin.
 * Kept self-contained inside `plugins/slack/` so the plugin bundles cleanly
 * with zero relative imports outside its directory and zero `node_modules`.
 */

export interface SlackInteractionOption {
  id: string;
  label: string;
  description?: string;
  decision?: "allow" | "allow_session" | "allow_always" | "deny";
  nativeKind?: string;
}

export interface SlackProposedEditItem {
  oldText?: string;
  newText: string;
  replaceAll?: boolean;
}

export interface SlackProposedEdit {
  filePath?: string;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
  edits?: SlackProposedEditItem[];
}

export interface SlackPendingInteraction {
  id: string;
  kind: "permission" | "question";
  toolName?: string;
  title: string;
  detail?: string;
  proposedEdit?: SlackProposedEdit;
  options: SlackInteractionOption[];
  allowComment?: boolean;
  requestedAt: string;
}

export interface SlackPendingInteractionItem {
  sessionId: string;
  agentName: string;
  teamId?: string;
  teamName?: string;
  host: string;
  interaction: SlackPendingInteraction;
  singleActionEligible: boolean;
  scopeNote?: string;
}

export interface SlackPluginApprovalConfig {
  enabled: boolean;
  teamIds?: string[];
}

export interface SlackPluginApprovalResponse {
  status:
    | "answered"
    | "already_answered"
    | "withdrawn"
    | "off"
    | "scope_too_broad"
    | "not_allowed"
    | "not_found";
  reason?: string;
}

export interface SlackTokens {
  botToken?: string;
  appToken?: string;
}

export interface SlackChannelMapping {
  slackChannel: string;
  boardChannel: string;
}

export interface ApprovalCardSummary {
  agentName: string;
  teamName?: string;
  host: string;
  toolName?: string;
  kind: "permission" | "question";
  title: string;
  detail?: string;
  proposedEdit?: SlackProposedEdit;
  proposedEditPath?: string;
  singleActionEligible: boolean;
  scopeNote?: string;
  requestedAt?: string;
}

export interface ActiveApprovalCard {
  key: string;
  channel: string;
  ts: string;
  sessionId: string;
  interactionId: string;
  host: string;
  teamId?: string;
  summary: ApprovalCardSummary;
  /** True only when the rendered Slack card actually offered Allow once / Deny buttons. */
  actionable?: boolean;
  paused?: boolean;
  /** Terminal status waiting to be persisted to Slack after a transient `chat.update` failure. */
  pendingTerminalStatus?: string;
  createdAt: string;
}

export interface SlackPluginConfig {
  slackUserId?: string;
  dmChannelId?: string;
  /** Slack user ID that `dmChannelId` was opened for, preventing stale cache writes across re-pairing. */
  dmChannelUserId?: string;
  connector?: string;
  boardName?: string;
  boardScope?: string;
  channelMappings: SlackChannelMapping[];
  digestEnabled: boolean;
  digestTime?: string; // "HH:MM" (24-hour local time)
  lastDigestDate?: string; // "YYYY-MM-DD"
  activeCards: Record<string, ActiveApprovalCard>;
  /** Bounded `${channel}:${ts} -> statusLine` map so duplicate/stale button taps settle cleanly without dispatching approvals. */
  recentSettledCards?: Record<string, string>;
}

export type SlackDaemonEvent =
  | {
      type: "interaction.requested";
      sessionId: string;
      agentName: string;
      teamId?: string;
      teamName?: string;
      host: string;
      interaction: SlackPendingInteraction;
      singleActionEligible: boolean;
      scopeNote?: string;
    }
  | {
      type: "interaction.resolved";
      sessionId: string;
      interactionId: string;
      outcome: string;
      source?: string;
      host?: string;
    }
  | {
      type: "interaction.withdrawn";
      sessionId: string;
      interactionId: string;
      reason?: string;
      host?: string;
    }
  | {
      type: "plugin.approvals_toggled";
      enabled: boolean;
      teamIds?: string[];
    }
  | {
      type:
        | "snapshot"
        | "session.updated"
        | "session.removed"
        | "team.updated"
        | "team.removed"
        | "host.updated"
        | "board.activity"
        | "local.reply"
        | "notice";
    };

export interface SlackPluginStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface SlackPluginHostContext {
  readonly pluginId: string;
  onSessionEvent(handler: (event: SlackDaemonEvent) => void | Promise<void>): () => void;
  respondApprovalOnce(params: {
    sessionId: string;
    interactionId: string;
    decision: "allow_once" | "deny";
    actorLabel: string;
  }): Promise<SlackPluginApprovalResponse>;
  getPluginApprovalConfig(): Promise<SlackPluginApprovalConfig>;
  listPendingInteractions(): Promise<SlackPendingInteractionItem[]>;
  handleCli(
    subcommand: string,
    handler: (
      args: string[],
    ) => Promise<{ exitCode?: number; stdout?: string; stderr?: string } | string | void> | string | void,
  ): void;
  storage: SlackPluginStorage;
  log(message: string): void;
}
