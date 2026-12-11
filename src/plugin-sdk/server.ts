import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  CreateTeamParams,
  DaemonEvent,
  ExternalSessionCandidate,
  LocalSlackAssignmentSummary,
  PendingInteractionSnapshotItem,
  PluginApprovalConfig,
  PluginApprovalResponse,
  Team,
} from "../shared/protocol.js";
import type {
  HarnessBuildContext,
  HarnessImportContext,
  HarnessResumeContext,
} from "../daemon/harnesses/types.js";
import type { Hq2PluginManifest, Hq2PluginPermission } from "../shared/plugin-protocol.js";
import type { AllTemplatesResult } from "../shared/templates.js";

export interface PromptTransformContext {
  kind: "team" | "system";
  /** System prompt name (e.g. "board-wakeup") or team template name (e.g. "feature"). */
  name: string;
  /** Rendered text before this transform (for team templates, initialPrompt or persistentRules). */
  text: string;
  /** For team templates, distinguishes `persistentRules` vs `initialPrompt`. */
  section?: "persistentRules" | "initialPrompt";
  /** Variables passed during rendering. */
  variables: Record<string, string>;
  repoRoot?: string;
}

export type PromptTransformHandler = (
  input: PromptTransformContext,
) => Promise<string | void | undefined> | string | void | undefined;

export interface PluginHarnessSpec {
  id: string;
  name: string;
  binary: string;
  buildStartCommand(ctx: HarnessBuildContext): {
    argv: string[];
    env?: Record<string, string>;
    preassignedSessionId?: string;
  };
  buildResumeCommand(ctx: HarnessResumeContext): {
    argv: string[];
    env?: Record<string, string>;
    preassignedSessionId?: string;
  };
  buildImportCommand?(ctx: HarnessImportContext): {
    argv: string[];
    env?: Record<string, string>;
    preassignedSessionId?: string;
  };
  discoverExternalSessions?(options?: {
    host?: string;
    managedIds?: string[];
  }): Promise<ExternalSessionCandidate[]> | ExternalSessionCandidate[];
}

export interface PluginStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ServerPluginContext {
  readonly pluginId: string;
  readonly manifest: Hq2PluginManifest;
  readonly permissions: readonly Hq2PluginPermission[];
  registerHarness(adapter: PluginHarnessSpec): void;
  onSessionEvent(handler: (event: DaemonEvent) => void | Promise<void>): () => void;
  listSessions(): Promise<AgentSession[]>;
  listTeams(): Promise<Team[]>;
  wakeSession(
    sessionId: string,
    message: string,
    options?: {
      threadId?: string;
      channel?: string;
      assignmentId?: string;
      sourceMessageId?: string;
      isHuman?: boolean;
    },
  ): Promise<void>;
  /** Publishes privacy-safe operator-local assignment summaries to hq2d (requires approved `"session-control"` permission). */
  publishLocalAssignments?(assignments: LocalSlackAssignmentSummary[]): Promise<void>;
  sendKeys(sessionId: string, keys: string, options?: { literal?: boolean; enter?: boolean }): Promise<void>;
  spawnTeam(params: CreateTeamParams): Promise<Team>;
  postBoard(channel: string, text: string, labels?: Record<string, string>): Promise<void>;
  /** Lists threads in a Board or local channel (requires approved `"board"` permission). */
  boardListThreads(
    channel?: string,
    options?: { fresh?: boolean; limit?: number },
  ): Promise<BoardThreadSummary[]>;
  /** Reads a Board or local thread by ID (requires approved `"board"` permission). */
  boardReadThread(
    threadId: string,
    options?: { tail?: number; after?: string; authoritative?: boolean; fresh?: boolean },
  ): Promise<BoardThread | null>;
  /** Posts a new root Board or local conversation message and returns the posted message (requires approved `"board"` permission). */
  boardPost(params: {
    channel: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }): Promise<BoardMessage | null>;
  /** Replies inside an existing Board or local thread and returns the posted message (requires approved `"board"` permission). */
  boardReply(params: {
    threadId: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }): Promise<BoardMessage | null>;
  /**
   * Answers a live single-action permission interaction strictly by `interactionId`
   * (requires approved `"approval-control"` permission and fails closed on broad scope, off-switch, or team allowlist).
   */
  respondApprovalOnce(params: {
    sessionId: string;
    interactionId: string;
    decision: "allow_once" | "deny";
    actorLabel: string;
  }): Promise<PluginApprovalResponse>;
  /** Returns current live plugin approval off-switch & optional team allowlist (read-only). */
  getPluginApprovalConfig(): Promise<PluginApprovalConfig>;
  /** Lists all live pending interactions across sessions with single-action eligibility metadata (read-only). */
  listPendingInteractions(): Promise<PendingInteractionSnapshotItem[]>;
  handleCli(
    subcommand: string,
    handler: (args: string[]) => Promise<{ exitCode?: number; stdout?: string; stderr?: string } | string | void> | string | void,
  ): void;
  registerRpc(method: string, handler: (params: unknown) => Promise<unknown> | unknown): void;
  /** Lists all resolved team and system prompt templates (repo > user > plugin > builtin). */
  listTemplates(options?: { repoRoot?: string }): Promise<AllTemplatesResult>;
  /** Renders a built-in or plugin-contributed system prompt template through hq2's override pipeline. */
  renderSystemPrompt(
    name: string,
    variables?: Record<string, string | number | undefined>,
    options?: { repoRoot?: string },
  ): Promise<string>;
  /**
   * Registers a prompt transform hook for a specific system prompt name (e.g. "board-wakeup"),
   * a team template ("team:feature" or "team:*"), or "*" for all rendered prompts.
   */
  registerPromptTransform(target: string, handler: PromptTransformHandler): () => void;
  exec(
    cmd: string,
    args?: string[],
    options?: { cwd?: string; timeoutMs?: number },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  storage: PluginStorage;
  log(message: string): void;
}

export type ServerPluginActivate = (
  ctx: ServerPluginContext,
) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;

export function defineServerPlugin(activate: ServerPluginActivate): ServerPluginActivate {
  return activate;
}
