import type {
  AgentSession,
  ExternalSessionCandidate,
  HarnessId,
  HarnessProbeResult,
  HarnessSettings,
} from "../../shared/protocol.js";

export interface BuiltHarnessCommand {
  argv: string[];
  env: Record<string, string>;
  preassignedSessionId?: string;
  /** Optional files written into cwd before launch (e.g. agy rules / hooks). */
  preLaunchFiles?: Array<{ relativePath: string; content: string; gitExclude?: boolean }>;
}

export interface HarnessBuildContext {
  hq2SessionId: string;
  name: string;
  title?: string;
  cwd: string;
  settings: HarnessSettings;
  prompt?: string;
  persistentRules?: string;
  /** Optional harness-specific team board rule override (rendered from `codex-team-rules.md`). */
  teamBoardRule?: string;
  isTeamSession: boolean;
  socketPath: string;
  hq2Bin?: string;
  /**
   * Reuse this harness conversation id instead of minting a new one (start, or the destination of
   * a fork). hq2 passes it when it already recorded an id the harness hasn't written yet, so the
   * launched process and hq2's record agree. Harnesses that can't choose an id ignore it.
   */
  preassignedSessionId?: string;
}

export interface HarnessResumeContext {
  session: AgentSession;
  nudgePrompt?: string;
  teamBoardRule?: string;
  socketPath: string;
  hq2Bin?: string;
}

export interface HarnessImportContext extends HarnessBuildContext {
  originalSessionId: string;
  fork: boolean;
}

export type ProtocolTransportKind =
  | "persistent-claude-stream-json"
  | "persistent-acp"
  | "persistent-codex-app-server"
  | "turn-agy-stream-json"
  | "turn-codex-exec-json"
  | "turn-grok-stream-json";

export interface AcpProtocolConfig {
  /**
   * Harness behind the ACP server (defaults to `agy`). Selects harness-specific wire details:
   * Antigravity takes the system prompt in `_meta.antigravity.systemPrompt.append` and encodes
   * effort in suffixed model ids; Grok takes `_meta.rules`, advertises model and effort as ACP
   * `configOptions`, and resumes without replaying history (`session/resume`).
   */
  harness?: HarnessId;
  systemPromptAppend?: string;
  /** Extra `_meta` fields sent on `session/new`, `session/load` and `session/resume` (e.g. grok `yoloMode`). */
  sessionMeta?: Record<string, unknown>;
  /** Resume this harness conversation (overrides the runner's persisted-id check). */
  resumeSessionId?: string;
  /** Fork this conversation into a new one before the first turn (grok `_x.ai/session/fork`). */
  forkFromSessionId?: string;
  /** Text prefixed to the first prompt after a resume, e.g. rules the stored system prompt lacks. */
  resumePromptPreamble?: string;
  /**
   * Approve a shell-exec permission request client-side when its command is exactly one of the
   * allowlisted hq2 coordination shapes (`protocol/hq2-command-allowlist.ts`).
   */
  autoApproveHq2Commands?: boolean;
  /** Whether an overlapping `session/prompt` steers the active run (default true). */
  supportsSteer?: boolean;
  mode?: string;
  model?: string;
  effort?: import("../../shared/protocol.js").EffortLevel;
  bypassPermissions?: boolean;
  /** Tool names unconditionally denied (e.g. `invoke_subagent`, `define_subagent` when subagents are off). */
  deniedTools?: string[];
  /** ACP `mcpServers` entries passed on `session/new`, `session/load`, and `session/resume`. */
  mcpServers?: Array<Record<string, unknown>>;
  /** Exact MCP server name eligible for selective hq2 coordination tool auto-approval (e.g. `"hq2"`). */
  hq2McpServerName?: string;
  /** Exact tool names on `hq2McpServerName` eligible for selective auto-approval. */
  autoApproveMcpTools?: readonly string[];
  /** Live policy + verified-token gate checked before selectively auto-approving an MCP tool call. */
  shouldAutoApproveMcpTool?: (req: {
    serverName: string;
    toolName: string;
    arguments?: unknown;
  }) => boolean;
  /** Invoked when this specific ACP driver generation retires (exit, stop, /control attach, or failed startup). */
  onDriverRetired?: () => void;
  /**
   * Live "post & message without asking" switch (global + team) for `autoApproveHq2Commands`;
   * when present and false, allowlisted hq2 shell commands go to Activity too.
   */
  isHq2AutoApproveEnabled?: () => boolean;
}

export interface CodexAppServerProtocolConfig {
  model?: string;
  effort?: string;
  approvalPolicy?: "never" | "on-request" | "untrusted" | "on-failure";
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  developerInstructions?: string;
  config?: Record<string, unknown>;
  /** Command prefixes unconditionally declined on approval requests (e.g. `hq2 spawn`, `vercel board` for helpers). */
  deniedCommandPrefixes?: string[];
}

export interface BuiltProtocolCommand {
  transport: ProtocolTransportKind;
  argv: string[];
  env: Record<string, string>;
  preassignedSessionId?: string;
  preLaunchFiles?: Array<{ relativePath: string; content: string; gitExclude?: boolean }>;
  acpConfig?: AcpProtocolConfig;
  codexAppServerConfig?: CodexAppServerProtocolConfig;
  /** Invoked when this specific protocol driver generation retires (exit, stop, /control attach, or failed startup). */
  onDriverRetired?: () => void;
}

export interface HarnessProtocolContext {
  session: AgentSession;
  /** Prompt text for turn-by-turn protocols (ignored by persistent-claude-stream-json which writes to stdin). */
  prompt: string;
  /** Effective persistent rules (team rules + standalone board rules). */
  persistentRules?: string;
  /** Optional harness-specific team board rule override (`codex-team-rules.md`). */
  teamBoardRule?: string;
  socketPath: string;
  hq2Bin?: string;
  /** Optional ACP MCP server configuration attached by hq2d for persistent sessions. */
  acpMcp?: {
    mcpServers: Array<Record<string, unknown>>;
    hq2McpServerName?: string;
    autoApproveMcpTools?: readonly string[];
    shouldAutoApproveMcpTool?: (req: {
      serverName: string;
      toolName: string;
      arguments?: unknown;
    }) => boolean;
    onDriverRetired?: () => void;
    /** Live "post & message without asking" switch, for harnesses with a shell-command fallback. */
    isHq2AutoApproveEnabled?: () => boolean;
  };
  /** Optional native hq2 HTTP MCP grant attached by hq2d for persistent Claude & Codex sessions (never work helpers). */
  hq2Mcp?: {
    serverName: string;
    url: string;
    token: string;
    autoApprove?: boolean;
    onDriverRetired?: () => void;
  };
}

export interface TeleportHarnessExportContext {
  session: AgentSession;
  homeDir: string;
  /** Whether to include harness project memory (e.g. Claude `memory/`). Defaults to `true`. */
  syncMemory?: boolean;
  /** Maximum archive size cap in bytes (default: 50 MB). */
  maxArchiveBytes?: number;
}

export type TeleportHarnessExportResult =
  | {
      kind: "archive";
      archiveTarGz: Buffer;
      formatVersion: number;
      fileCount?: number;
      uncompressedBytes?: number;
    }
  | {
      kind: "fallback-only";
      reason?: string;
    };

export interface TeleportHarnessImportContext {
  session: AgentSession;
  archiveTarGz: Buffer;
  sourceHome: string;
  sourceCwd: string;
  targetHome: string;
  targetCwd: string;
  /** Overwrite an existing transcript on target even if it appears unrelated. */
  forceOverwrite?: boolean;
  /** Allow overwriting an existing transcript on target for a known round-trip teleport. */
  allowKnownRoundTrip?: boolean;
  /** Whether to materialize project memory files if present in the archive. Defaults to `true`. */
  syncMemory?: boolean;
  /** Maximum archive size cap in bytes (default: 50 MB). */
  maxArchiveBytes?: number;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly name: string;
  readonly binary: string;
  readonly source: "builtin" | "plugin";
  readonly pluginId?: string;

  probe(options?: { force?: boolean }): Promise<HarnessProbeResult>;
  buildStartCommand(ctx: HarnessBuildContext): BuiltHarnessCommand;
  buildResumeCommand(ctx: HarnessResumeContext): BuiltHarnessCommand;
  buildImportCommand(ctx: HarnessImportContext): BuiltHarnessCommand;
  /** Optional Paseo-style structured stdio protocol command builder for reliable headless turns. */
  buildProtocolCommand?(ctx: HarnessProtocolContext): BuiltProtocolCommand;
  /**
   * Optional: true when the harness has this session's conversation saved on disk, even if hq2
   * never recorded a finished turn (e.g. the daemon restarted during the first turn). Launch paths
   * use it to resume that conversation instead of starting or forking it again.
   */
  hasConversationOnDisk?(session: AgentSession): boolean;
  /** Optional disk-based inspection of a session's latest active model & last message timestamp. */
  detectSessionMetadata?(session: AgentSession): { model?: string; modelExplicitlySelected?: boolean; lastMessageAt?: string } | null;
  /** Optional native harness state exporter for session teleportation. */
  exportTeleportState?(ctx: TeleportHarnessExportContext): Promise<TeleportHarnessExportResult | null>;
  /** Optional native harness state importer with path rewriting for session teleportation. */
  importTeleportState?(ctx: TeleportHarnessImportContext): Promise<void>;
  discoverExternalSessions(options?: { host?: string; managedIds?: Set<string> }): Promise<ExternalSessionCandidate[]>;
}
