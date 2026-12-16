import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  isExternalSyncActor,
  type AgentSession,
  type BoardAuthStatus,
  type BoardConfig,
  type BoardMessage,
  type BoardThread,
  type BoardThreadSummary,
  type HarnessQuotaState,
  type HeldRoleMessage,
  type Team,
  type VercelTeamInfo,
  type WakeupEvent,
} from "../shared/protocol.js";

import { isPageAgentComment, pageCommentMentionTargets, pageCommentWakeAudience } from "./board-page-comment.js";
import {
  BoardHttpConflictError,
  BoardProfileDeniedError,
  isBoardProfileDenial,
  DirectBoardHttpClient,
  readVercelCliToken,
  type FetchLike,
} from "./board-http.js";
import {
  ambiguousAgentMention,
  extractNormalizedMentions,
  parseAgentMentions,
  groupConversationId,
  resolveGroupMemberSessions,
  resolveHumanMessageRecipients,
  stripQuotedAndCodeMentions,
  teamConversationId,
  type GroupChat,
  type PointPersonRankingConfig,
} from "../shared/workspace.js";

export interface WorkspaceRoutingContext {
  groups: readonly GroupChat[];
  removedGroupChannels: readonly string[];
  pointPersonByConversation: Readonly<Record<string, string>>;
  pointPersonRanking?: PointPersonRankingConfig;
  removedThreadGuests: Readonly<Record<string, readonly string[]>>;
  /** Persisted decision/question threadId -> asking agent profile (survives daemon restarts; review 476 #2). */
  decisionThreadAuthors?: Readonly<Record<string, string>>;
  /** Normalized lower-case human IDs/handles authorized to wake or steer agents (owner + paired humans). */
  authorizedHumanIds?: ReadonlySet<string>;
  /** True when paired human actor IDs/handles are explicitly configured in global config. */
  requireAuthorizedHuman?: boolean;
  /** Optional normalized lower-case trusted external sync principals (e.g. hosted Board sync project IDs). */
  trustedSyncPrincipals?: ReadonlySet<string>;
  /** Shared per-(host, harness[, bucket]) quota states for automatic point-person failover. */
  harnessQuotas?: Record<string, HarnessQuotaState>;
  /** Quota bucket keys currently undergoing a post-reset recovery probe. */
  probingQuotaKeys?: ReadonlySet<string> | readonly string[];
  /** Remote host aliases currently disconnected/offline. */
  disconnectedHosts?: ReadonlySet<string>;
  /** True on non-hub remote daemons: defer unaddressed team/group role routing to the hub so split teams have one authority. */
  deferRoleRoutingToHub?: boolean;
  assistantSession?: AgentSession;
  onAmbiguousMention?: (message: string) => void;
  onGuestReinvited?: (threadId: string, profile: string) => void;
  onDecisionThreadRoot?: (threadId: string, authorProfile: string) => void;
  /** Called when an unmentioned team/group human message cannot be assigned yet because all running members are unavailable. */
  onWaitingRoleMessage?: (item: HeldRoleMessage) => void;
  /** Called when a non-human message's wakeups are suppressed by the channel anti-loop chatter circuit breaker. */
  onWakeupSuppressed?: (suppressed: SuppressedWakeup) => void;
}

const RUNNER_MAX_BUFFER = 16 * 1024 * 1024;
const RUNNER_KILL_GRACE_MS = 1_000;
const DEFAULT_THREAD_LIST_CACHE_MS = 3_000;
const MAX_INLINE_WAKEUP_MESSAGE_CHARS = 2_000;
const MAX_INLINE_WAKEUP_TOTAL_CHARS = 6_000;

export interface CommandRunnerResult {
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  options?: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number },
) => Promise<CommandRunnerResult>;

/**
 * Runs a CLI command in its own process group. On timeout the whole group is killed:
 * the `vercel` command is a node wrapper around a native binary, and killing only the
 * wrapper leaves the binary running with no parent.
 */
export const defaultCommandRunner: CommandRunner = (cmd, args, options) =>
  new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn(cmd, args, {
      cwd: options?.cwd,
      env: options?.env ? { ...process.env, ...options.env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const killGroup = (signal: NodeJS.Signals) => {
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Group already gone; fall back to the direct child.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    };

    type RunnerError = Error & { stdout?: string; stderr?: string };
    const finish = (err: RunnerError | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), RUNNER_KILL_GRACE_MS).unref?.();
    }, options?.timeoutMs ?? 20_000);
    timer.unref?.();

    const append = (which: "stdout" | "stderr") => (chunk: Buffer) => {
      if (which === "stdout") stdout += chunk.toString();
      else stderr += chunk.toString();
      if (stdout.length + stderr.length > RUNNER_MAX_BUFFER) {
        killGroup("SIGKILL");
        finish(new Error(`${cmd}: output exceeded ${RUNNER_MAX_BUFFER} bytes`));
      }
    };
    child.stdout?.on("data", append("stdout"));
    child.stderr?.on("data", append("stderr"));

    child.on("error", (err) => finish(err));
    child.on("close", (code, signal) => {
      if (timedOut) {
        finish(
          Object.assign(new Error(`Command timed out: ${cmd} ${args.join(" ")}`), {
            killed: true,
            signal,
          }),
        );
        return;
      }
      if (code === 0) {
        finish(null);
        return;
      }
      const detail = stderr.trim() || stdout.trim();
      finish(
        Object.assign(
          new Error(`Command failed: ${cmd} ${args.join(" ")}${detail ? `\n${detail}` : ""}`),
          { code, signal },
        ),
      );
    });
  });

export interface ResolvedBoardTarget {
  configured: boolean;
  flags: string[];
  flagsString: string;
  /** Flags to pass when invoking `vercel board` with `env` (empty when `BOARD_URL` is resolved so CLI skips team+board lookup). */
  cliFlags: string[];
  /** Resolved Vercel Board API URL (from config, env, or cached `board whoami`), when known. */
  boardUrl?: string;
  env: Record<string, string>;
  label: string;
}

/**
 * Resolves Vercel Board connection target with zero hardcoding:
 * 1. Explicit config (`<repo>/.hq2/config.json` or `~/.hq2/config.json`)
 * 2. `BOARD_URL` environment variable
 * 3. Repo's `vercel link` context (no extra flags needed)
 */
export function resolveBoardTarget(
  boardConfig?: BoardConfig,
  env: Record<string, string | undefined> = process.env,
): ResolvedBoardTarget {
  const flags: string[] = [];
  const extraEnv: Record<string, string> = {};

  if (boardConfig?.url) {
    extraEnv.BOARD_URL = boardConfig.url;
  } else if (env.BOARD_URL) {
    extraEnv.BOARD_URL = env.BOARD_URL;
  }

  if (boardConfig?.scope) {
    flags.push("--scope", boardConfig.scope);
  }
  if (boardConfig?.name) {
    flags.push("--name", boardConfig.name);
  }

  const configured = Boolean(
    boardConfig?.url || boardConfig?.name || boardConfig?.scope || env.BOARD_URL,
  );

  const label = boardConfig?.name
    ? `${boardConfig.scope ? `${boardConfig.scope}/` : ""}${boardConfig.name}`
    : boardConfig?.scope
      ? `${boardConfig.scope} (default)`
      : extraEnv.BOARD_URL
        ? extraEnv.BOARD_URL
        : "unconfigured";

  return {
    configured,
    flags,
    flagsString: flags.join(" "),
    cliFlags: extraEnv.BOARD_URL ? [] : [...flags],
    boardUrl: extraEnv.BOARD_URL,
    env: extraEnv,
    label,
  };
}

export interface WakeupDecision {
  sessionId: string;
  event: WakeupEvent;
}

export type WakeupSuppressionReason = "chatter_limit";

export interface SuppressedWakeup {
  messageId: string;
  threadId: string;
  channel: string;
  author: string;
  sessionIds: string[];
  /** Full wakeup decisions held for this message so hq2d can defer & flush them without data loss. */
  wakeups: WakeupDecision[];
  reason: WakeupSuppressionReason;
}

export interface EvaluateWakeupsResult {
  wakeups: WakeupDecision[];
  suppressed: SuppressedWakeup[];
}

export interface ChatterBucket {
  timestamps: number[];
  pausedUntil?: number;
}

export interface BoardRouterOptions {
  boardConfig?: BoardConfig;
  cwd?: string;
  runner?: CommandRunner;
  /** Optional custom `fetch` implementation for direct Vercel Messageboard HTTPS API calls. */
  fetchImpl?: FetchLike;
  /** Optional custom Vercel CLI bearer token provider (defaults to local Vercel CLI auth.json / VERCEL_TOKEN). */
  tokenProvider?: () => string | undefined;
  /** Enable/disable direct Vercel Messageboard HTTPS API fast path (default: enabled when using default runner or custom fetchImpl). */
  useDirectHttp?: boolean;
  chatterMaxWakeups?: number;
  chatterWindowMs?: number;
  pollIntervalMs?: number;
  /** How long a thread listing is reused before the CLI is asked again (ms). */
  threadListCacheMs?: number;
}

/**
 * Single serialized Vercel Board CLI client & wakeup router for one `hq2d` host.
 * - Polls with cursor (`--after`) and runs full sync every 10th cycle.
 * - Wakes an agent ONLY on explicit `@mention` (or `@all`) or human reply (`!by.profile`)
 *   in a thread that agent started or participated in.
 * - Enforces an anti-loop chatter circuit breaker per channel.
 */
export const FULL_SYNC_MAX_WAKEUP_AGE_MS = 10 * 60_000;
export const WATERMARK_SKEW_GRACE_MS = 5 * 60_000;

export class BoardRouter {
  private readonly runner: CommandRunner;
  private readonly directHttp: DirectBoardHttpClient;
  private readonly tokenProvider: () => string | undefined;
  private readonly useDirectHttp: boolean;
  private chatterMaxWakeups: number;
  private chatterWindowMs: number;
  private pollIntervalMs: number;
  private readonly threadListCacheMs: number;
  private readonly threadListCache = new Map<string, { at: number; result: BoardThreadSummary[] }>();
  private readonly threadListInFlight = new Map<string, Promise<BoardThreadSummary[]>>();
  private readonly suggestListRefreshInFlight = new Set<string>();
  private readonly threadFetchedAt = new Map<string, number>();
  private readonly threadRefreshInFlight = new Map<string, Promise<BoardThread | null>>();
  private readonly chatterByChannel = new Map<string, ChatterBucket>();
  private readonly threadParticipants = new Map<string, Set<string>>();
  private readonly threadRootMeta = new Map<
    string,
    { authorProfile?: string; labels?: Record<string, string>; channel?: string }
  >(); // threadId -> Set<boardProfile>
  private readonly seenMessageIds = new Set<string>();
  private cachedMessages: BoardMessage[] = [];
  private cursor?: string;
  private lastMessageAtMs = 0;
  private lastFullSyncAtMs = 0;
  private polling = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private boardConfig?: BoardConfig;
  private resolvedBoardUrl?: string;
  private resolvingBoardUrlPromise: Promise<string | undefined> | null = null;
  private cwd?: string;

  constructor(options?: BoardRouterOptions) {
    this.runner = options?.runner ?? defaultCommandRunner;
    this.directHttp = new DirectBoardHttpClient({ fetchImpl: options?.fetchImpl });
    this.tokenProvider = options?.tokenProvider ?? (() => readVercelCliToken());
    this.useDirectHttp = options?.useDirectHttp ?? (Boolean(options?.fetchImpl) || !options?.runner);
    this.boardConfig = options?.boardConfig;
    this.resolvedBoardUrl = options?.boardConfig?.url;
    this.cwd = options?.cwd;
    this.chatterMaxWakeups = options?.chatterMaxWakeups ?? 8;
    this.chatterWindowMs = options?.chatterWindowMs ?? 5 * 60_000;
    this.pollIntervalMs = options?.pollIntervalMs ?? options?.boardConfig?.pollIntervalMs ?? 2_000;
    this.threadListCacheMs = options?.threadListCacheMs ?? DEFAULT_THREAD_LIST_CACHE_MS;
  }

  setConfig(boardConfig?: BoardConfig, cwd?: string): void {
    const prevTarget = resolveBoardTarget(this.boardConfig);
    const nextTarget = resolveBoardTarget(boardConfig);
    this.boardConfig = boardConfig;
    if (boardConfig?.pollIntervalMs !== undefined && Number.isFinite(boardConfig.pollIntervalMs)) {
      this.setPollIntervalMs(boardConfig.pollIntervalMs);
    }
    if (cwd) this.cwd = cwd;
    if (
      prevTarget.flagsString !== nextTarget.flagsString ||
      prevTarget.env.BOARD_URL !== nextTarget.env.BOARD_URL
    ) {
      this.cachedMessages = [];
      this.seenMessageIds.clear();
      this.threadParticipants.clear();
      this.threadListCache.clear();
      this.suggestListRefreshInFlight.clear();
      this.threadFetchedAt.clear();
      this.threadRefreshInFlight.clear();
      this.directHttp.clearCaches();
      this.resolvedBoardUrl = boardConfig?.url;
      this.resolvingBoardUrlPromise = null;
      this.cursor = undefined;
      this.lastMessageAtMs = 0;
      this.lastFullSyncAtMs = 0;
    }
  }

  setPollIntervalMs(ms: number): void {
    if (!Number.isFinite(ms)) return;
    const clamped = Math.max(500, Math.round(ms));
    const changed = clamped !== this.pollIntervalMs;
    this.pollIntervalMs = clamped;
    if (changed && this.timer && this.pollGetState && this.pollOnResult) {
      const getState = this.pollGetState;
      const onResult = this.pollOnResult;
      this.startPolling(getState, onResult);
    }
  }

  setChatterLimit(maxWakeups?: number, windowMs?: number): void {
    if (maxWakeups !== undefined && Number.isFinite(maxWakeups)) {
      this.chatterMaxWakeups = Math.max(1, Math.round(maxWakeups));
    }
    if (windowMs !== undefined && Number.isFinite(windowMs)) {
      this.chatterWindowMs = Math.max(10_000, Math.round(windowMs));
    }
  }

  setCursor(cursor?: string): void {
    this.cursor = cursor;
  }

  getCursor(): string | undefined {
    return this.cursor;
  }

  setLastMessageAt(iso?: string): void {
    if (!iso) {
      this.lastMessageAtMs = 0;
      return;
    }
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > 0) {
      this.lastMessageAtMs = ms;
    }
  }

  getLastMessageAt(): string | undefined {
    return this.lastMessageAtMs > 0 ? new Date(this.lastMessageAtMs).toISOString() : undefined;
  }

  seedSeenMessageIds(ids: Iterable<string>): void {
    for (const id of ids) {
      if (typeof id === "string" && id) {
        this.seenMessageIds.add(id);
      }
    }
  }

  getSeenMessageIds(limit = 2000): string[] {
    const all = [...this.seenMessageIds];
    return all.length > limit ? all.slice(all.length - limit) : all;
  }

  getResolvedBoardUrl(): string | undefined {
    return this.boardConfig?.url ?? process.env.BOARD_URL ?? this.resolvedBoardUrl;
  }

  setResolvedBoardUrl(url?: string): void {
    const clean = url?.trim();
    if (clean && /^https?:\/\//i.test(clean)) {
      this.resolvedBoardUrl = clean;
    }
  }

  getResolvedTarget(): ResolvedBoardTarget {
    const base = resolveBoardTarget(this.boardConfig);
    const effectiveBoardUrl = base.env.BOARD_URL ?? this.resolvedBoardUrl;
    const env: Record<string, string> = {
      ...base.env,
      VERCEL_TELEMETRY_DISABLED: "1",
    };
    if (effectiveBoardUrl) {
      env.BOARD_URL = effectiveBoardUrl;
    }
    return {
      ...base,
      boardUrl: effectiveBoardUrl,
      cliFlags: effectiveBoardUrl ? [] : [...base.flags],
      env,
    };
  }

  /**
   * Lazily resolves and caches the direct `BOARD_URL` once via `vercel board whoami --json`
   * so direct HTTPS API calls and subsequent CLI calls skip team+board name resolution.
   */
  private async ensureDirectHttpReady(): Promise<{ boardUrl: string; token: string } | null> {
    if (!this.useDirectHttp) return null;
    const token = this.tokenProvider()?.trim();
    if (!token) return null;

    let boardUrl = this.getResolvedBoardUrl();
    if (!boardUrl && this.getResolvedTarget().configured) {
      if (!this.resolvingBoardUrlPromise) {
        this.resolvingBoardUrlPromise = this.checkWhoami()
          .then(() => this.getResolvedBoardUrl())
          .catch(() => undefined)
          .finally(() => {
            this.resolvingBoardUrlPromise = null;
          });
      }
      boardUrl = await this.resolvingBoardUrlPromise;
    }
    if (!boardUrl) return null;
    return { boardUrl, token };
  }

  getCachedMessage(id: string): BoardMessage | undefined {
    return this.cachedMessages.find((m) => m.id === id);
  }

  private markThreadFetched(...threadIds: Array<string | undefined>): void {
    const now = Date.now();
    for (const id of threadIds) {
      const clean = id?.trim();
      if (clean) this.threadFetchedAt.set(clean, now);
    }
  }

  private buildCachedThread(threadId: string, tail?: number): BoardThread | null {
    const requested = this.cachedMessages.find((m) => m.id === threadId);
    if (!requested) return null;
    const canonicalRootId =
      requested.threadId?.trim() || requested.parentId?.trim() || undefined;
    const root =
      (canonicalRootId && canonicalRootId !== threadId
        ? this.cachedMessages.find((m) => m.id === canonicalRootId)
        : undefined) ?? requested;
    const allReplies = this.cachedMessages
      .filter((m) => m.id !== root.id && (m.threadId === root.id || m.parentId === root.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      ...sliceBoardThreadReplies(root, allReplies, { tail }),
      authoritative: false,
    };
  }

  private triggerBackgroundThreadRefresh(
    threadId: string,
    tail = 140,
  ): Promise<BoardThread | null> {
    const existing = this.threadRefreshInFlight.get(threadId);
    if (existing) return existing;
    const req = this.readThread(threadId, { tail })
      .catch(() => null)
      .finally(() => {
        if (this.threadRefreshInFlight.get(threadId) === req) {
          this.threadRefreshInFlight.delete(threadId);
        }
      });
    this.threadRefreshInFlight.set(threadId, req);
    void req;
    return req;
  }

  getInFlightThreadRefresh(threadId: string): Promise<BoardThread | null> | undefined {
    const tid = threadId.trim();
    return tid ? this.threadRefreshInFlight.get(tid) : undefined;
  }

  /**
   * Non-blocking cache-first thread lookup for mention suggestions (0 ms hot path).
   * Returns root + sorted replies sliced to `tail` from `cachedMessages` immediately,
   * and kicks off a deduplicated background `readThread()` if never fetched or stale.
   */
  getCachedThreadForSuggest(
    threadId: string,
    options?: { tail?: number; staleMs?: number },
  ): BoardThread | null {
    const tid = threadId.trim();
    if (!tid) return null;
    const tail = options?.tail ?? 140;
    const staleMs = options?.staleMs ?? 20_000;

    const cached = this.buildCachedThread(tid, tail);
    const lastFetchedAt =
      this.threadFetchedAt.get(cached?.root.id ?? tid) ?? this.threadFetchedAt.get(tid) ?? 0;
    const isStale = lastFetchedAt === 0 || Date.now() - lastFetchedAt > staleMs;
    if (isStale) {
      this.triggerBackgroundThreadRefresh(tid, tail);
    }

    return cached;
  }

  /**
   * Non-blocking cache-first thread list lookup for mention suggestions (0 ms hot path).
   * Returns immediately from `threadListCache` (even if slightly expired) or synthesized
   * from `cachedMessages`, kicking off a deduplicated background `listThreads()` if stale.
   */
  getCachedThreadsForSuggest(
    channel?: string,
    options?: { limit?: number; staleMs?: number },
  ): BoardThreadSummary[] {
    const normChannel = channel ? normalizeChannel(channel) : "";
    const limit = options?.limit ?? 25;
    const staleMs = options?.staleMs ?? 30_000;
    const exactKey = `${normChannel}|${limit}`;
    const now = Date.now();

    let bestEntry = this.threadListCache.get(exactKey);
    if (!bestEntry) {
      const prefix = `${normChannel}|`;
      for (const [k, entry] of this.threadListCache.entries()) {
        if (!k.startsWith(prefix)) continue;
        if (!bestEntry || entry.at > bestEntry.at) {
          bestEntry = entry;
        }
      }
    }

    const isStale = !bestEntry || now - bestEntry.at > staleMs;
    if (
      isStale &&
      !this.threadListInFlight.has(exactKey) &&
      !this.suggestListRefreshInFlight.has(exactKey)
    ) {
      const needsFresh = Boolean(bestEntry && now - bestEntry.at < this.threadListCacheMs);
      this.suggestListRefreshInFlight.add(exactKey);
      void this.listThreads({
        channel: normChannel || undefined,
        limit,
        ...(needsFresh ? { fresh: true } : {}),
      })
        .catch(() => {})
        .finally(() => {
          this.suggestListRefreshInFlight.delete(exactKey);
        });
    }

    if (bestEntry) {
      return bestEntry.result.slice(0, limit);
    }

    const filtered = normChannel
      ? this.cachedMessages.filter((m) => normalizeChannel(m.channel) === normChannel)
      : this.cachedMessages;
    return buildThreadSummaries(filtered).slice(0, limit);
  }

  async checkWhoami(): Promise<{ ok: boolean; raw?: string; error?: string }> {
    const target = this.getResolvedTarget();
    try {
      const { stdout } = await this.runner(
        "vercel",
        ["board", "whoami", "--json", ...target.cliFlags],
        { cwd: this.cwd, env: target.env, timeoutMs: 8_000 },
      );
      const cliErr = extractJsonErrorStatus(stdout);
      if (cliErr) return { ok: false, error: cliErr };
      const parsed = parseBoardWhoamiMeta(stdout);
      if (parsed.boardUrl) {
        this.setResolvedBoardUrl(parsed.boardUrl);
      }
      return { ok: true, raw: stdout.trim() };
    } catch (err) {
      return { ok: false, error: extractCliError(err) };
    }
  }

  /**
   * Lists the Vercel teams the currently authenticated user belongs to.
   */
  async listVercelTeams(): Promise<VercelTeamInfo[]> {
    try {
      const { stdout } = await this.runner("vercel", ["teams", "list", "--json"], {
        cwd: this.cwd,
        timeoutMs: 10_000,
      });
      return parseVercelTeamsJson(stdout);
    } catch {
      return [];
    }
  }

  /**
   * Fetches the authenticated Vercel account ID (`user.id` from `vercel api /v2/user`), which
   * matches Vercel Board human message `by.handle` byte-for-byte. Read-only and best-effort:
   * returns `undefined` on any failure and never fails auth inspection (astra 946, fable 949).
   */
  async fetchVercelUserId(scope?: string): Promise<string | undefined> {
    const args = ["api", "/v2/user"];
    const effectiveScope = scope?.trim() || this.boardConfig?.scope?.trim();
    if (effectiveScope) {
      args.push("--scope", effectiveScope);
    }
    try {
      const { stdout } = await this.runner("vercel", args, {
        cwd: this.cwd,
        timeoutMs: 8_000,
      });
      return parseVercelUserIdJson(stdout);
    } catch {
      return undefined;
    }
  }

  /**
   * Inspects full Vercel CLI + auth + Board readiness so CLI and TUI can guide setup cleanly.
   */
  async inspectAuthStatus(options?: { includeTeams?: boolean }): Promise<BoardAuthStatus> {
    const checkedAt = new Date().toISOString();
    const target = this.getResolvedTarget();

    // 1. Check vercel binary presence
    try {
      await this.runner("vercel", ["--version"], { cwd: this.cwd, timeoutMs: 5_000 });
    } catch {
      return {
        state: "missing_cli",
        vercelCliAvailable: false,
        availableTeams: [],
        error: "Vercel CLI (`vercel`) is not installed. Install with: npm i -g vercel",
        checkedAt,
      };
    }

    // 2. If BOARD_URL is explicitly set, check board directly (local `vb serve` needs no Vercel login!)
    const boardUrl = this.boardConfig?.url ?? process.env.BOARD_URL;
    if (boardUrl) {
      const who = await this.checkWhoami();
      if (who.ok) {
        return {
          state: "ready",
          vercelCliAvailable: true,
          boardUrl,
          scope: this.boardConfig?.scope,
          boardName: this.boardConfig?.name,
          availableTeams: [],
          checkedAt,
        };
      }
      return {
        state: "error",
        vercelCliAvailable: true,
        boardUrl,
        scope: this.boardConfig?.scope,
        boardName: this.boardConfig?.name,
        availableTeams: [],
        error: who.error ?? `Unable to reach board at ${boardUrl}`,
        checkedAt,
      };
    }

    // 3. Check `vercel whoami` authentication
    let vercelUser: string | undefined;
    try {
      const { stdout } = await this.runner("vercel", ["whoami"], {
        cwd: this.cwd,
        timeoutMs: 8_000,
      });
      vercelUser = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("Vercel CLI"))
        .pop();
    } catch (err) {
      return {
        state: "unauthenticated",
        vercelCliAvailable: true,
        scope: this.boardConfig?.scope,
        boardName: this.boardConfig?.name,
        availableTeams: [],
        error: extractCliError(err) || "Not logged in to Vercel. Run `vercel login`.",
        checkedAt,
      };
    }

    const [availableTeams, initialVercelUserId] = await Promise.all([
      options?.includeTeams ? this.listVercelTeams() : Promise.resolve<VercelTeamInfo[]>([]),
      this.fetchVercelUserId(),
    ]);
    let vercelUserId = initialVercelUserId;

    // 4. Require explicit Board configuration (`~/.hq2/config.json`, `<repo>/.hq2/config.json`, or `BOARD_URL`)
    //    so first-run hq2 prompts the user instead of silently attaching to an empty default board.
    if (!target.configured) {
      return {
        state: "unconfigured",
        vercelCliAvailable: true,
        vercelUser,
        ...(vercelUserId ? { vercelUserId } : {}),
        availableTeams,
        error: "Configure a Vercel Board so agents can coordinate (choose a team and default or named board).",
        checkedAt,
      };
    }

    // 5. Verify live board access (`vercel board whoami --json`)
    const boardWho = await this.checkWhoami();
    if (boardWho.ok) {
      const parsed = parseBoardWhoamiMeta(boardWho.raw ?? "");
      if (parsed.boardUrl) {
        this.setResolvedBoardUrl(parsed.boardUrl);
      }
      if (!vercelUserId && parsed.scope && parsed.scope !== this.boardConfig?.scope) {
        vercelUserId = await this.fetchVercelUserId(parsed.scope);
      }
      return {
        state: "ready",
        vercelCliAvailable: true,
        vercelUser,
        ...(vercelUserId ? { vercelUserId } : {}),
        scope: this.boardConfig?.scope ?? parsed.scope,
        boardName: this.boardConfig?.name ?? parsed.boardName,
        boardUrl: parsed.boardUrl,
        availableTeams,
        checkedAt,
      };
    }

    const errMsg = boardWho.error ?? "";
    const looksUnconfigured =
      /no board|not linked|specify --name|unknown board|not found/i.test(errMsg);

    return {
      state: looksUnconfigured ? "unconfigured" : "error",
      vercelCliAvailable: true,
      vercelUser,
      ...(vercelUserId ? { vercelUserId } : {}),
      scope: this.boardConfig?.scope,
      boardName: this.boardConfig?.name,
      availableTeams,
      error: errMsg || "No Vercel Board configured yet. Run `hq2 board setup` or press B.",
      checkedAt,
    };
  }

  /**
   * Verifies (and with `ensure: true`, creates if absent) a Vercel Board connection.
   */
  async ensureAndVerifyBoard(params: {
    scope?: string;
    name?: string;
    url?: string;
    ensure?: boolean;
  }): Promise<{ ok: boolean; raw?: string; error?: string }> {
    const args = ["board", "whoami", "--json"];
    const env: Record<string, string> = {};
    if (params.url) {
      args.push("--url", params.url);
      env.BOARD_URL = params.url;
    }
    if (params.scope) args.push("--scope", params.scope);
    if (params.name) {
      args.push("--name", params.name);
      if (params.ensure === true) args.push("--ensure");
    }

    try {
      const { stdout } = await this.runner("vercel", args, {
        cwd: this.cwd,
        env,
        timeoutMs: 15_000,
      });
      const cliErr = extractJsonErrorStatus(stdout);
      if (cliErr) return { ok: false, error: cliErr };
      const parsed = parseBoardWhoamiMeta(stdout);
      if (parsed.boardUrl) {
        this.setResolvedBoardUrl(parsed.boardUrl);
      }
      return { ok: true, raw: stdout.trim() };
    } catch (err) {
      return { ok: false, error: extractCliError(err) };
    }
  }

  /**
   * Lists channels on the configured Vercel Board (`vercel board channels --json`).
   */
  async listChannels(): Promise<string[]> {
    const http = await this.ensureDirectHttpReady();
    if (http) {
      try {
        const direct = await this.directHttp.listChannels(http.boardUrl, http.token);
        if (direct) return direct;
      } catch {
        // Fall through to Vercel CLI
      }
    }

    const target = this.getResolvedTarget();
    const args = ["board", "channels", "--json", ...target.cliFlags];
    try {
      const { stdout } = await this.runner("vercel", args, {
        cwd: this.cwd,
        env: target.env,
        timeoutMs: 12_000,
      });
      if (extractJsonErrorStatus(stdout)) {
        throw new Error(extractJsonErrorStatus(stdout)!);
      }
      const parsed = parseJsonFromCli(stdout);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const channelsRaw = (parsed as Record<string, unknown>).channels;
        if (Array.isArray(channelsRaw)) {
          const paths = channelsRaw
            .map((entry) => {
              if (typeof entry === "string") return normalizeChannel(entry);
              if (entry && typeof entry === "object") {
                const p = (entry as Record<string, unknown>).path ?? (entry as Record<string, unknown>).name;
                if (typeof p === "string") return normalizeChannel(p);
              }
              return "";
            })
            .filter(Boolean);
          return [...new Set(paths)].sort((a, b) => a.localeCompare(b));
        }
      }
    } catch {
      // Fallback to channels seen in cached messages
    }
    return [...new Set(this.cachedMessages.map((m) => normalizeChannel(m.channel)).filter(Boolean))].sort(
      (a, b) => a.localeCompare(b),
    );
  }

  /**
   * Lists threads across the board or for a specific channel.
   */
  async listThreads(options?: {
    channel?: string;
    limit?: number;
    fresh?: boolean;
    throwOnError?: boolean;
  }): Promise<BoardThreadSummary[]> {
    // Every open TUI asks for this on each Board message, and on team boards one listing
    // costs a CLI process per channel. Callers asking for the same listing share one
    // in-flight request and reuse its result for a few seconds unless `fresh: true` is passed
    // (e.g. pre-retry deduplication checks, astra 904).
    const key = `${options?.channel ? normalizeChannel(options.channel) : ""}|${options?.limit ?? ""}`;
    if (!options?.fresh) {
      const cached = this.threadListCache.get(key);
      if (cached && Date.now() - cached.at < this.threadListCacheMs) return cached.result;
      const inFlight = this.threadListInFlight.get(key);
      if (inFlight) return inFlight;
    }

    const request = this.listThreadsUncached(options)
      .then((result) => {
        this.threadListCache.set(key, { at: Date.now(), result });
        return result;
      })
      .finally(() => {
        if (!options?.fresh) {
          this.threadListInFlight.delete(key);
        }
      });
    if (!options?.fresh) {
      this.threadListInFlight.set(key, request);
    }
    return request;
  }

  private async listThreadsUncached(options?: {
    channel?: string;
    limit?: number;
    throwOnError?: boolean;
  }): Promise<BoardThreadSummary[]> {
    const target = this.getResolvedTarget();
    const args = ["board", "read"];
    if (options?.channel) {
      args.push(normalizeChannel(options.channel));
    }
    args.push("--json", "--limit", String(options?.limit ?? 200), ...target.cliFlags);

    try {
      const { stdout } = await this.runner("vercel", args, {
        cwd: this.cwd,
        env: target.env,
      });
      if (extractJsonErrorStatus(stdout)) {
        throw new Error(extractJsonErrorStatus(stdout)!);
      }
      const messages = parseBoardMessagesJson(stdout);
      if (!options?.channel) {
        this.mergeCachedMessages(messages);
      }
      return buildThreadSummaries(messages);
    } catch (err) {
      if (options?.throwOnError) {
        throw err instanceof Error ? err : new Error(extractCliError(err) || "Failed to read Board channel");
      }
      // On team boards where channel-less `board read` is disallowed, fan out across known channels.
      if (!options?.channel) {
        try {
          const channels = (await this.listChannels()).slice(0, 16);
          if (channels.length > 0) {
            const perChannelLimit = String(Math.min(options?.limit ?? 40, 50));
            const results = await Promise.allSettled(
              channels.map(async (ch) => {
                const { stdout } = await this.runner(
                  "vercel",
                  ["board", "read", normalizeChannel(ch), "--json", "--limit", perChannelLimit, ...target.cliFlags],
                  { cwd: this.cwd, env: target.env },
                );
                if (extractJsonErrorStatus(stdout)) return [] as BoardMessage[];
                return parseBoardMessagesJson(stdout);
              }),
            );
            const collected: BoardMessage[] = [];
            for (const r of results) {
              if (r.status === "fulfilled" && r.value.length > 0) {
                collected.push(...r.value);
              }
            }
            if (collected.length > 0) {
              this.mergeCachedMessages(collected);
              return buildThreadSummaries(collected);
            }
          }
        } catch {
          // Fall through to cached messages
        }
      }
      // Fallback to cached messages if CLI is offline or unconfigured
      const filtered = options?.channel
        ? this.cachedMessages.filter(
            (m) => normalizeChannel(m.channel) === normalizeChannel(options.channel!),
          )
        : this.cachedMessages;
      return buildThreadSummaries(filtered);
    }
  }

  async readThread(
    threadId: string,
    options?: { tail?: number; after?: string; authoritative?: boolean; fresh?: boolean; verifyChannel?: boolean },
  ): Promise<BoardThread | null> {
    const cachedRoot = this.cachedMessages.find((m) => m.id === threadId);
    const cachedChannel =
      cachedRoot?.channel ??
      this.cachedMessages.find((m) => m.threadId === threadId || m.parentId === threadId)?.channel;

    // Fast path: direct Vercel Messageboard HTTPS API (~250ms, supports native order=desc&limit=N and after=seq)
    const http = await this.ensureDirectHttpReady();
    if (http) {
      try {
        const direct = await this.directHttp.readThread(http.boardUrl, http.token, threadId, {
          tail: options?.tail,
          after: options?.after,
          cachedRoot: options?.verifyChannel ? undefined : cachedRoot,
          cachedChannel: options?.verifyChannel ? undefined : cachedChannel,
          verifyChannel: options?.verifyChannel,
        });
        if (direct) {
          this.mergeCachedMessages([direct.root, ...direct.replies]);
          this.markThreadFetched(direct.root.id, threadId);
          return direct;
        }
      } catch {
        // Fall through to Vercel CLI
      }
    }

    const target = this.getResolvedTarget();
    try {
      const { stdout } = await this.runner(
        "vercel",
        ["board", "read", threadId, "--json", ...target.cliFlags],
        { cwd: this.cwd, env: target.env },
      );
      if (!extractJsonErrorStatus(stdout)) {
        const messages = parseBoardMessagesJson(stdout, { preserveMissingChannel: options?.verifyChannel });
        if (messages.length > 0) {
          const requested = messages.find((m) => m.id === threadId);
          const canonicalRootId =
            requested?.threadId?.trim() || requested?.parentId?.trim() || undefined;
          const root =
            (canonicalRootId && canonicalRootId !== threadId
              ? messages.find((m) => m.id === canonicalRootId)
              : undefined) ??
            (requested && !requested.parentId && (!requested.threadId || requested.threadId === requested.id)
              ? requested
              : undefined) ??
            messages.find((m) => !m.parentId && (!m.threadId || m.threadId === m.id)) ??
            requested ??
            messages[0]!;
          if (options?.verifyChannel) {
            if (!root.channel) return null;
            for (const message of messages) message.channel ||= root.channel;
          }
          this.mergeCachedMessages(messages);
          const allReplies = messages
            .filter((m) => m.id !== root.id)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
          this.markThreadFetched(root.id, threadId);
          return {
            ...sliceBoardThreadReplies(root, allReplies, options),
            authoritative: true,
          };
        }
      }
    } catch {
      // fall back to cache unless authoritative read was requested
    }

    if (options?.authoritative) return null;
    if (!cachedRoot) return null;
    const allReplies = this.cachedMessages
      .filter((m) => m.id !== cachedRoot.id && (m.threadId === cachedRoot.id || m.parentId === cachedRoot.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      ...sliceBoardThreadReplies(cachedRoot, allReplies, options),
      authoritative: false,
    };
  }

  async postMessage(params: {
    channel: string;
    text: string;
    asProfile?: string;
    labels?: Record<string, string>;
    idempotencyKey?: string;
    noSync?: boolean;
    attachFiles?: string[];
  }): Promise<BoardMessage | null> {
    const channel = normalizeChannel(params.channel);
    const text = params.text.trim();
    if (!channel) throw new Error("Channel name is required.");
    if (!text) throw new Error("Message text cannot be empty.");

    const effectiveIdempotencyKey =
      params.idempotencyKey?.trim() ||
      (params.labels?.slack_source ? `slack:${params.labels.slack_source}` : undefined);

    const existingAttachFiles = (params.attachFiles ?? [])
      .map((f) => f.trim())
      .filter((f) => Boolean(f) && existsSync(f));
    const skipDirectHttp = Boolean(params.noSync) || existingAttachFiles.length > 0;

    // Fast path: direct Vercel Messageboard HTTPS API (~250ms)
    // Skip direct HTTP when `--no-sync` or `--attach` is requested so Vercel CLI guarantees both flags.
    let directHttpError: string | undefined;
    const http = skipDirectHttp ? null : await this.ensureDirectHttpReady();
    if (http) {
      try {
        const direct = await this.directHttp.postMessage(http.boardUrl, http.token, {
          channel,
          text,
          asProfile: params.asProfile,
          labels: params.labels,
          idempotencyKey: effectiveIdempotencyKey,
        });
        if (direct) {
          this.seenMessageIds.add(direct.id);
          this.mergeCachedMessages([direct]);
          this.markThreadFetched(direct.id);
          return direct;
        }
      } catch (err) {
        directHttpError = extractCliError(err) || (err instanceof Error ? err.message.trim() : "");
        // Fall through to Vercel CLI (carrying --idempotency-key when set so server deduplicates cleanly)
      }
    }

    const target = this.getResolvedTarget();
    const targetDesc =
      target.label && target.label !== "unconfigured"
        ? target.label
        : target.boardUrl || "Vercel Board";
    const args = ["board", "post", channel, text, "--json"];
    if (params.asProfile) {
      args.push("--as", params.asProfile);
    }
    if (params.noSync) {
      args.push("--no-sync");
    }
    for (const file of existingAttachFiles) {
      args.push("--attach", file);
    }
    if (effectiveIdempotencyKey) {
      args.push("--idempotency-key", effectiveIdempotencyKey);
    }
    const effectiveLabels = params.noSync
      ? { ...(params.labels ?? {}), hq2_no_sync: "true" }
      : params.labels;
    if (effectiveLabels) {
      for (const [k, v] of Object.entries(effectiveLabels)) {
        args.push("--label", `${k}=${v}`);
      }
    }
    args.push(...target.cliFlags);

    let stdout: string;
    try {
      const res = await this.runner("vercel", args, {
        cwd: this.cwd,
        env: target.env,
      });
      stdout = res.stdout;
    } catch (err) {
      const reason =
        extractCliError(err) ||
        directHttpError ||
        "vercel board post failed with no output (check Vercel authentication with `vercel login` or verify BOARD_URL)";
      throw new Error(`Board is configured (${targetDesc}) but the post failed: ${reason}`);
    }
    const cliErr = extractJsonErrorStatus(stdout);
    if (cliErr) {
      throw new Error(`Board is configured (${targetDesc}) but the post failed: ${cliErr}`);
    }
    const parsed = parseBoardMessagesJson(stdout);
    const raw = parsed[0] ?? null;
    const msg: BoardMessage | null = raw
      ? {
          ...raw,
          channel: normalizeChannel(raw.channel || channel),
          ...(params.noSync
            ? {
                noSync: true,
                labels: { ...(raw.labels ?? {}), hq2_no_sync: "true" },
              }
            : {}),
        }
      : null;
    if (msg) {
      this.seenMessageIds.add(msg.id);
      this.mergeCachedMessages([msg]);
      this.markThreadFetched(msg.id);
    }
    return msg;
  }

  async replyToThread(params: {
    threadId: string;
    text: string;
    asProfile?: string;
    after?: string;
    idempotencyKey?: string;
    labels?: Record<string, string>;
    noSync?: boolean;
    attachFiles?: string[];
  }): Promise<BoardMessage | null> {
    const threadId = params.threadId.trim();
    const text = params.text.trim();
    if (!threadId) throw new Error("Thread ID is required.");
    if (!text) throw new Error("Reply text cannot be empty.");

    const effectiveIdempotencyKey =
      params.idempotencyKey?.trim() ||
      (params.labels?.slack_source ? `slack:${params.labels.slack_source}` : undefined);

    const existingAttachFiles = (params.attachFiles ?? [])
      .map((f) => f.trim())
      .filter((f) => Boolean(f) && existsSync(f));
    const skipDirectHttp = Boolean(params.noSync) || existingAttachFiles.length > 0;

    const cachedRoot = this.cachedMessages.find((m) => m.id === threadId);
    const cachedChannel =
      cachedRoot?.channel ??
      this.cachedMessages.find((m) => m.threadId === threadId || m.parentId === threadId)?.channel;

    // Fast path: direct Vercel Messageboard HTTPS API (~250ms)
    // Skip direct HTTP when `--no-sync` or `--attach` is requested so Vercel CLI guarantees both flags.
    let directHttpError: string | undefined;
    const http = skipDirectHttp ? null : await this.ensureDirectHttpReady();
    if (http) {
      try {
        const direct = await this.directHttp.replyToThread(http.boardUrl, http.token, {
          threadId,
          text,
          asProfile: params.asProfile,
          after: params.after,
          cachedChannel,
          idempotencyKey: effectiveIdempotencyKey,
          labels: params.labels,
        });
        if (direct) {
          if (params.labels?.hq2_page_notice === "comment") {
            direct.labels = { ...params.labels, ...direct.labels };
          }
          this.seenMessageIds.add(direct.id);
          this.mergeCachedMessages([direct]);
          this.markThreadFetched(threadId, direct.threadId);
          return direct;
        }
      } catch (err) {
        if (err instanceof BoardHttpConflictError || err instanceof BoardProfileDeniedError) {
          throw err;
        }
        directHttpError = extractCliError(err) || (err instanceof Error ? err.message.trim() : "");
        // When an idempotent direct HTTP write fails ambiguously (e.g., dropped ack after commit),
        // reconcile against the authoritative thread BEFORE falling back to CLI!
        if (effectiveIdempotencyKey) {
          const live = await this.readThread(threadId, { authoritative: true });
          const slackSource = params.labels?.slack_source;
          const isSlackIdempotent = Boolean(slackSource || effectiveIdempotencyKey.startsWith("slack:"));
          if (!live) {
            if (!isSlackIdempotent) {
              throw err instanceof Error
                ? err
                : new Error("Direct Board reply failed with ambiguous outcome and thread reconciliation failed.");
            }
            // For Slack idempotent writes, fall through to CLI fallback carrying `--idempotency-key`
            // so the Board server / CLI deduplicates cleanly to 1 committed message.
          } else {
            const expectedProfile = params.asProfile?.trim().toLowerCase();
            const deliveryLabel = params.labels?.work_delivery;
            const existing = live.replies.find((r) => {
              const replyProfile = r.by?.profile?.trim().toLowerCase();
              if (expectedProfile && replyProfile !== expectedProfile) return false;
              if (!expectedProfile && replyProfile) return false;
              if (slackSource) {
                // Match strictly by slack_source so two intentional Slack messages with identical text stay distinct.
                return r.labels?.slack_source === slackSource;
              }
              if (params.labels?.hq2_page_notice === "comment") {
                return Boolean(params.labels.hq2_page_delivery) &&
                  r.labels?.hq2_page_delivery === params.labels.hq2_page_delivery && r.text.trim() === text;
              }
              if (deliveryLabel) {
                // Match strictly by work_delivery AND exact text so neither a different pass
                // (A108@2) nor a legacy shared-key continuation part (e.g. legacy part 2 with bare
                // `deliveryKey`, A108@5) can alias this write's receipt after a 503 before write.
                return r.labels?.work_delivery === deliveryLabel && r.text.trim() === text;
              }
              if (
                params.labels?.hq2_page_notice === "first_draft" &&
                params.labels?.hq2_page_id &&
                r.labels?.hq2_page_notice === "first_draft" &&
                r.labels?.hq2_page_id === params.labels.hq2_page_id
              ) {
                return true;
              }
              return r.text.trim() === text;
            });
            if (existing) {
              this.seenMessageIds.add(existing.id);
              this.mergeCachedMessages([existing]);
              this.markThreadFetched(threadId, existing.threadId);
              return existing;
            }
          }
        }
        // Fall through to Vercel CLI
      }
    }

    const target = this.getResolvedTarget();
    const targetDesc =
      target.label && target.label !== "unconfigured"
        ? target.label
        : target.boardUrl || "Vercel Board";
    const args = ["board", "reply", threadId, text, "--json"];
    if (params.asProfile) {
      args.push("--as", params.asProfile);
    }
    if (params.noSync) {
      args.push("--no-sync");
    }
    for (const file of existingAttachFiles) {
      args.push("--attach", file);
    }
    if (params.after) {
      args.push("--after", params.after);
    }
    if (effectiveIdempotencyKey) {
      args.push("--idempotency-key", effectiveIdempotencyKey);
    }
    const effectiveLabels = params.noSync
      ? { ...(params.labels ?? {}), hq2_no_sync: "true" }
      : params.labels;
    if (effectiveLabels) {
      for (const [k, v] of Object.entries(effectiveLabels)) {
        args.push("--label", `${k}=${v}`);
      }
    }
    args.push(...target.cliFlags);

    let stdout: string;
    try {
      const res = await this.runner("vercel", args, {
        cwd: this.cwd,
        env: target.env,
      });
      stdout = res.stdout;
    } catch (err) {
      const reason =
        extractCliError(err) ||
        directHttpError ||
        "vercel board reply failed with no output (check Vercel authentication with `vercel login` or verify BOARD_URL)";
      if (params.asProfile && params.labels?.hq2_page_author_kind === "agent" && isBoardProfileDenial(reason)) {
        throw new BoardProfileDeniedError("Board denied the Page author's profile.");
      }
      throw new Error(`Board is configured (${targetDesc}) but the reply failed: ${reason}`);
    }
    const cliErr = extractJsonErrorStatus(stdout);
    if (cliErr) {
      if (params.asProfile && params.labels?.hq2_page_author_kind === "agent" && isBoardProfileDenial(cliErr)) {
        throw new BoardProfileDeniedError("Board denied the Page author's profile.");
      }
      throw new Error(`Board is configured (${targetDesc}) but the reply failed: ${cliErr}`);
    }
    const parsed = parseBoardMessagesJson(stdout);
    const raw = parsed[0] ?? null;
    const msg: BoardMessage | null = raw
      ? {
          ...raw,
          ...(params.labels?.hq2_page_notice === "comment" || params.noSync
            ? { labels: { ...effectiveLabels, ...raw.labels, ...(params.noSync ? { hq2_no_sync: "true" } : {}) } }
            : {}),
          channel: normalizeChannel(
            raw.channel && raw.channel !== "general"
              ? raw.channel
              : cachedChannel || raw.channel || "general",
          ),
          threadId: raw.threadId ?? threadId,
          parentId: raw.parentId ?? threadId,
          ...(params.noSync ? { noSync: true } : {}),
        }
      : null;
    if (msg) {
      this.seenMessageIds.add(msg.id);
      this.mergeCachedMessages([msg]);
      this.markThreadFetched(threadId, msg.threadId);
    }
    return msg;
  }

  /**
   * Best-effort typing indicator (`vercel board typing <threadId> [status] [--as <profile>]`).
   * Short timeout and non-fatal catch so it never throws or blocks turns.
   */
  async sendTyping(params: {
    threadId: string;
    status?: string;
    asProfile?: string;
  }): Promise<boolean> {
    const threadId = params.threadId?.trim();
    if (!threadId) return false;
    const target = this.getResolvedTarget();
    const args = ["board", "typing", threadId];
    const status = params.status?.trim();
    if (status) {
      args.push(status);
    }
    const asProfile = params.asProfile?.trim();
    if (asProfile) {
      args.push("--as", asProfile);
    }
    args.push(...target.cliFlags);
    try {
      const { stdout } = await this.runner("vercel", args, {
        cwd: this.cwd,
        env: target.env,
        timeoutMs: 3_000,
      });
      if (extractJsonErrorStatus(stdout)) return false;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Executes one serialized poll cycle and computes targeted wakeup decisions.
   */
  async pollOnce(
    sessions: AgentSession[],
    teams: Team[],
    nowMs = Date.now(),
    workspace?: WorkspaceRoutingContext,
  ): Promise<{
    messages: BoardMessage[];
    candidateMessages?: BoardMessage[];
    wakeups: WakeupDecision[];
    suppressed?: SuppressedWakeup[];
    cursor?: string;
    lastMessageAt?: string;
  }> {
    if (this.polling) {
      return {
        messages: [],
        candidateMessages: [],
        wakeups: [],
        suppressed: [],
        cursor: this.cursor,
        lastMessageAt: this.getLastMessageAt(),
      };
    }
    this.polling = true;
    try {
      const target = this.getResolvedTarget();
      const fullSyncIntervalMs = 5 * 60_000;
      const isFullSync =
        !this.cursor || (this.lastFullSyncAtMs > 0 && nowMs - this.lastFullSyncAtMs >= fullSyncIntervalMs);
      const args = ["board", "read", "--json"];
      if (isFullSync) {
        args.push("--limit", "500");
      } else if (this.cursor) {
        args.push("--after", this.cursor);
      }
      args.push(...target.cliFlags);

      let fetched: BoardMessage[];
      let nextCursor: string | undefined;
      try {
        const { stdout } = await this.runner("vercel", args, {
          cwd: this.cwd,
          env: target.env,
        });

        const cliErr = extractJsonErrorStatus(stdout);
        if (cliErr) {
          throw new Error(cliErr);
        }
        fetched = parseBoardMessagesJson(stdout);
        nextCursor = extractCursorFromJson(stdout) ?? fetched.at(-1)?.id ?? this.cursor;
      } catch (primaryErr) {
        // On hosted team boards where channel-less `board read` is rejected, fan out across
        // team channels, active team companion `-helpers` channels, and active group channels.
        const fallbackChannels = new Set<string>();
        for (const t of teams) {
          const ch = normalizeChannel(t.boardChannel);
          if (ch) fallbackChannels.add(ch);
          const hasActiveHelper = sessions.some(
            (s) => s.kind === "work" && s.teamId === t.id && s.work?.state !== "done",
          );
          if (hasActiveHelper && ch) {
            fallbackChannels.add(helperChannelForTeam(t));
          }
        }
        for (const s of sessions) {
          if (s.kind === "work" && s.work?.state !== "done" && s.work?.helperChannel) {
            const hch = normalizeChannel(s.work.helperChannel);
            if (hch) fallbackChannels.add(hch);
          }
        }
        for (const g of workspace?.groups ?? []) {
          const ch = normalizeChannel(g.boardChannel);
          if (ch) fallbackChannels.add(ch);
        }
        if (fallbackChannels.size === 0) {
          throw primaryErr;
        }
        const results = await Promise.allSettled(
          [...fallbackChannels].map(async (ch) => {
            const { stdout } = await this.runner(
              "vercel",
              ["board", "read", ch, "--json", "--limit", "50", ...target.cliFlags],
              { cwd: this.cwd, env: target.env },
            );
            const err = extractJsonErrorStatus(stdout);
            if (err) throw new Error(err);
            return parseBoardMessagesJson(stdout);
          }),
        );
        const collected: BoardMessage[] = [];
        let anySucceeded = false;
        for (const r of results) {
          if (r.status === "fulfilled") {
            anySucceeded = true;
            collected.push(...r.value);
          }
        }
        if (!anySucceeded) {
          throw primaryErr;
        }
        fetched = collected;
        nextCursor = fetched.at(-1)?.id ?? this.cursor;
      }

      if (isFullSync) {
        this.lastFullSyncAtMs = nowMs;
      } else if (this.lastFullSyncAtMs === 0) {
        this.lastFullSyncAtMs = nowMs;
      }

      // Record participation from all fetched messages first
      this.mergeCachedMessages(fetched);

      // Filter strictly to newly observed messages (deduping repeated IDs within the same batch; astra 931/939)
      const hadPriorCursor = Boolean(this.cursor);
      const hadSeededSeenIds = this.seenMessageIds.size > 0;
      const prevWatermarkMs = this.lastMessageAtMs;
      const newlySeen: BoardMessage[] = [];
      for (const m of fetched) {
        if (!this.seenMessageIds.has(m.id)) {
          this.seenMessageIds.add(m.id);
          newlySeen.push(m);
        }
        const createdMs = Date.parse(m.createdAt);
        if (Number.isFinite(createdMs) && createdMs > this.lastMessageAtMs) {
          this.lastMessageAtMs = createdMs;
        }
      }
      if (nextCursor) {
        this.cursor = nextCursor;
      }

      const lastMessageAt = this.getLastMessageAt();

      // First poll (no prior cursor) OR a full-sync when seenMessageIds wasn't seeded yet
      // only seeds the cursor/seen set without re-firing historical wakeups!
      if (!hadPriorCursor || (isFullSync && !hadSeededSeenIds)) {
        return {
          messages: newlySeen,
          candidateMessages: [],
          wakeups: [],
          suppressed: [],
          cursor: this.cursor,
          lastMessageAt,
        };
      }

      // Map latest reply timestamp per thread in this batch so an old thread root returned as
      // context alongside a new reply never re-triggers stale wakeups if its ID rotated out.
      const latestReplyMsByRoot = new Map<string, number>();
      for (const m of fetched) {
        const rootId = m.threadId ?? m.parentId;
        if (!rootId || rootId === m.id) continue;
        const ms = Date.parse(m.createdAt);
        if (Number.isFinite(ms) && ms > (latestReplyMsByRoot.get(rootId) ?? 0)) {
          latestReplyMsByRoot.set(rootId, ms);
        }
      }

      const wakeupCandidates = newlySeen.filter((m) => {
        const createdMs = Date.parse(m.createdAt);
        if (!Number.isFinite(createdMs)) return !isFullSync;

        // If this is a thread root whose latest reply in the same response is much newer,
        // it was only returned as parent context for the reply, not as fresh activity itself.
        const isRoot = !m.threadId && !m.parentId;
        if (isRoot) {
          const replyMs = latestReplyMsByRoot.get(m.id);
          if (replyMs !== undefined && replyMs - createdMs > WATERMARK_SKEW_GRACE_MS) {
            return false;
          }
        }

        // Never replay messages older than our persisted watermark (minus clock-skew grace).
        if (prevWatermarkMs > 0 && createdMs < prevWatermarkMs - WATERMARK_SKEW_GRACE_MS) {
          return false;
        }

        // Periodic full sync (`--limit 500`) refreshes cache/participants across up to 500 threads;
        // only allow genuinely recent messages to trigger wakeups.
        if (isFullSync && nowMs - createdMs > FULL_SYNC_MAX_WAKEUP_AGE_MS) {
          return false;
        }

        return true;
      });

      const { wakeups, suppressed } = this.evaluateWakeupsDetailed(
        wakeupCandidates,
        sessions,
        teams,
        nowMs,
        workspace,
      );
      return {
        messages: newlySeen,
        candidateMessages: wakeupCandidates,
        wakeups,
        suppressed,
        cursor: this.cursor,
        lastMessageAt,
      };
    } finally {
      this.polling = false;
    }
  }

  /**
   * Pure wakeup matching logic + anti-loop chatter circuit breaker.
   * Exposed publicly so unit tests can verify every rule deterministically.
   *
   * When `workspace` is supplied (spec §§3.3–3.5):
   * - Removed group channels produce zero wakeups.
   * - Human posts and thread replies use one exclusive recipient decision:
   *   `@all` -> every member once; explicit `@mention` -> only those mentioned;
   *   no mention -> conversation's point person only.
   * - Removed thread guests never wake on subsequent replies unless explicitly re-mentioned.
   */
  evaluateWakeups(
    newMessages: BoardMessage[],
    sessions: AgentSession[],
    teams: Team[],
    nowMs = Date.now(),
    workspace?: WorkspaceRoutingContext,
  ): WakeupDecision[] {
    return this.evaluateWakeupsDetailed(newMessages, sessions, teams, nowMs, workspace).wakeups;
  }

  /**
   * Same wakeup matching + per-message anti-loop chatter circuit breaker as `evaluateWakeups()`,
   * also returning structured suppression records whenever the chatter breaker drops wakeups.
   */
  evaluateWakeupsDetailed(
    newMessages: BoardMessage[],
    sessions: AgentSession[],
    teams: Team[],
    nowMs = Date.now(),
    workspace?: WorkspaceRoutingContext,
  ): EvaluateWakeupsResult {
    const teamsById = new Map(teams.map((t) => [t.id, t]));
    const teamsByChannel = new Map(teams.map((t) => [normalizeChannel(t.boardChannel), t]));
    const groupsByChannel = new Map(
      (workspace?.groups ?? []).map((g) => [normalizeChannel(g.boardChannel), g]),
    );
    const removedChannels = new Set(
      (workspace?.removedGroupChannels ?? []).map((c) => normalizeChannel(c)),
    );
    const helperChannels = new Set<string>();
    for (const t of teams) {
      const hch = helperChannelForTeam(t);
      if (hch) helperChannels.add(hch);
    }
    const helperThreads = new Set<string>();
    for (const s of sessions) {
      if (s.kind === "work" && s.work) {
        if (s.work.helperThreadId) helperThreads.add(s.work.helperThreadId);
        if (s.work.helperChannel) helperChannels.add(normalizeChannel(s.work.helperChannel));
      }
    }
    const decisions: WakeupDecision[] = [];
    const suppressed: SuppressedWakeup[] = [];
    const processedIds = new Set<string>();

    for (const msg of newMessages) {
      if (msg.id) {
        if (processedIds.has(msg.id)) continue;
        processedIds.add(msg.id);
      }
      const channel = normalizeChannel(msg.channel);
      if (removedChannels.has(channel)) continue;

      const threadId = msg.threadId ?? msg.parentId ?? msg.id;
      const isExternalPerson = isExternalSyncedHumanMessage(msg);
      const pagePeer = isPageAgentComment(msg);
      const publisherProfile = isExternalPerson ? undefined : msg.by?.profile?.trim().toLowerCase();
      const authorProfile = pagePeer ? msg.labels?.hq2_page_author_id?.trim().toLowerCase() : publisherProfile;
      const isHuman = !pagePeer && !authorProfile;
      if (pagePeer && (!authorProfile || !msg.labels?.hq2_page_author_session_id || !msg.threadId ||
          isExternalPerson || (publisherProfile && authorProfile !== publisherProfile))) continue;

      // Update thread participation map
      let participants = this.threadParticipants.get(threadId);
      if (!participants) {
        participants = new Set<string>();
        this.threadParticipants.set(threadId, participants);
      }
      // Authorization gate for human / external synced messages:
      // unauthorized external messages remain visible in thread (board.activity),
      // but NEVER wake or steer persistent agents (and NEVER reset channel chatter).
      if (
        !publisherProfile &&
        !isAuthorizedHumanMessage(msg, workspace?.authorizedHumanIds, {
          requirePairedMatch: workspace?.requireAuthorizedHuman,
          trustedSyncPrincipals: workspace?.trustedSyncPrincipals,
        })
      ) {
        continue;
      }

      if (authorProfile) participants.add(authorProfile);
      // Authorized human activity in a channel resets its anti-loop chatter counter.
      if (isHuman) {
        this.resetChannelChatter(channel);
      }

      const removedGuestsInThread = new Set(
        (workspace?.removedThreadGuests[threadId] ?? []).map((p) => p.toLowerCase()),
      );

      const pageComment = msg.labels?.hq2_page_notice === "comment";
      const makeEvent = (reason: WakeupEvent["reason"]): WakeupEvent => {
        const author = (pageComment ? msg.labels?.hq2_page_author_handle : undefined)
          ?? msg.by?.profile ?? msg.by?.handle ?? msg.by?.name ?? "human";
        const trimmedText = msg.text.trim();
        const inlineText =
          trimmedText.length > MAX_INLINE_WAKEUP_MESSAGE_CHARS
            ? `${trimmedText.slice(0, MAX_INLINE_WAKEUP_MESSAGE_CHARS - 14).trimEnd()}… [truncated]`
            : trimmedText;
        return {
          id: randomUUID(),
          threadId,
          channel,
          reason,
          summary: trimmedText.slice(0, 140),
          author,
          messageId: msg.id,
          messages: [
            {
              id: msg.id,
              author,
              createdAt: msg.createdAt,
              text: inlineText,
            },
          ],
          isHuman,
          receivedAt: new Date(nowMs).toISOString(),
        };
      };

      if (pageComment && !pagePeer) {
        // Re-evaluate normal Board mentions, bounded by the Page authority's allowed targets.
        // A relay label can narrow a human reply but cannot give agent posts human privileges.
        if (!isHuman || !msg.threadId || msg.threadId === msg.id) continue;
        const allowed = pageCommentWakeAudience(msg);
        for (const session of pageCommentMentionTargets(msg.text, channel, sessions, teams, workspace)) {
          if (allowed.has(session.boardProfile || session.id)) {
            decisions.push({ sessionId: session.id, event: makeEvent("mention") });
          }
        }
        continue;
      }

      // Record root metadata so unmentioned human replies to open agent decisions wake the asking agent!
      const isRootMsg = msg.threadId === undefined && msg.parentId === undefined;
      if (isRootMsg) {
        this.threadRootMeta.set(msg.id, {
          authorProfile,
          labels: msg.labels,
          channel,
        });
        if (
          authorProfile &&
          (msg.labels?.request === "decision" ||
            msg.labels?.request === "question" ||
            channel === "decisions")
        ) {
          workspace?.onDecisionThreadRoot?.(msg.id, authorProfile);
        }
      }

      const channelTeam = teamsByChannel.get(channel);
      const channelGroup = groupsByChannel.get(channel);
      const isHelperScope = helperThreads.has(threadId) || helperChannels.has(channel);
      const boardEligibleSessions = sessions.filter((s) => s.kind !== "work");
      const channelMembers: AgentSession[] = isHelperScope
        ? []
        : channelGroup
          ? resolveGroupMemberSessions(channelGroup, boardEligibleSessions, workspace?.assistantSession)
          : channelTeam
            ? boardEligibleSessions.filter((s) => s.teamId === channelTeam.id && s.kind !== "assistant")
            : [];
      const allPool: AgentSession[] =
        workspace?.assistantSession && !boardEligibleSessions.some((s) => s.id === workspace.assistantSession!.id)
          ? [...boardEligibleSessions, workspace.assistantSession]
          : boardEligibleSessions;
      // Redesigned unified single-decision human routing (spec §§3.3–3.5)
      if (workspace && isHuman) {
        if (isHelperScope) {
          // Inside a helper thread/channel, unmentioned human replies route to the helper (handled by hq2d),
          // NEVER to persistent teammates via thread participation or point-person fallback.
          // Only explicit `@mention` of a specific persistent agent wakes that persistent agent.
          const resolved = resolveHumanMessageRecipients({
            text: stripQuotedAndCodeMentions(msg.text),
            conversationKind: "other",
            isThreadReply: false,
            allSessions: allPool,
            teams,
            participants: [],
            removedGuestProfiles: removedGuestsInThread,
            threadParticipantProfiles: new Set(),
          });
          if (resolved.ambiguity) workspace.onAmbiguousMention?.(resolved.ambiguity);
          if (resolved.mode === "mention") {
            for (const targetSession of resolved.recipients) {
              decisions.push({
                sessionId: targetSession.id,
                event: makeEvent("mention"),
              });
            }
          }
          continue;
        }
        const convId = channelGroup
          ? groupConversationId(channelGroup.id)
          : channelTeam
            ? teamConversationId(channelTeam.id)
            : undefined;
        const rootMeta = this.threadRootMeta.get(threadId);
        const persistedDecisionAuthor = workspace.decisionThreadAuthors?.[threadId];
        const isDecisionRoot = Boolean(
          persistedDecisionAuthor ||
            (rootMeta?.authorProfile &&
              (rootMeta.labels?.request === "decision" ||
                rootMeta.labels?.request === "question" ||
                rootMeta.channel === "decisions" ||
                channel === "decisions")),
        );
        const decisionAuthorProfile = isDecisionRoot
          ? (persistedDecisionAuthor ?? rootMeta?.authorProfile)
          : undefined;

        const resolved = resolveHumanMessageRecipients({
          text: stripQuotedAndCodeMentions(msg.text),
          conversationKind: channelGroup ? "group" : channelTeam ? "team" : "other",
          conversationId: convId,
          isThreadReply: !isRootMsg,
          allSessions: allPool,
          teams,
          participants: channelMembers,
          pointPersonOverrideId: convId
            ? (workspace.pointPersonByConversation[convId] ?? channelGroup?.pointPersonId)
            : undefined,
          pointPersonRanking: workspace.pointPersonRanking,
          removedGuestProfiles: removedGuestsInThread,
          threadParticipantProfiles: participants,
          decisionAuthorProfile,
          harnessQuotas: workspace.harnessQuotas,
          probingQuotaKeys: workspace.probingQuotaKeys,
          disconnectedHosts: workspace.disconnectedHosts,
        });

        if (resolved.ambiguity) workspace.onAmbiguousMention?.(resolved.ambiguity);
        for (const prof of resolved.reinvitedGuestProfiles) {
          workspace.onGuestReinvited?.(threadId, prof);
        }

        if (resolved.mode === "waiting_point_person" && convId) {
          if (workspace.deferRoleRoutingToHub) {
            continue;
          }
          const author = msg.by?.profile ?? msg.by?.handle ?? msg.by?.name ?? "human";
          const trimmedText = msg.text.trim();
          workspace.onWaitingRoleMessage?.({
            id: randomUUID(),
            conversationId: convId,
            channel,
            threadId,
            sourceMessageId: msg.id,
            author,
            summary: trimmedText.slice(0, 140),
            text: trimmedText,
            createdAt: msg.createdAt,
            receivedAt: new Date(nowMs).toISOString(),
            isHuman,
          });
          continue;
        }

        const reason: WakeupEvent["reason"] =
          resolved.mode === "mention" || resolved.mode === "all" ? "mention" : "human_reply";
        const isRoleAddressed = resolved.mode === "point_person" && Boolean(convId);
        if (isRoleAddressed && workspace.deferRoleRoutingToHub) {
          continue;
        }
        for (const targetSession of resolved.recipients) {
          const event = makeEvent(reason);
          if (isRoleAddressed && convId) {
            event.addressedToRole = true;
            event.roleConversationId = convId;
          }
          decisions.push({
            sessionId: targetSession.id,
            event,
          });
        }
        continue;
      }

      // Agent-to-agent messages (and legacy compatibility when `workspace` is omitted)
      const mentions = parseAgentMentions(stripQuotedAndCodeMentions(msg.text));
      const ambiguity = ambiguousAgentMention(mentions, channelMembers, allPool);
      if (ambiguity) {
        workspace?.onAmbiguousMention?.(ambiguity);
        continue;
      }
      // Collect all matching recipients for this message first, then enforce the anti-loop
      // chatter circuit breaker ONCE per triggering non-human message (not per recipient fanout!).
      const pageAudience = pagePeer ? pageCommentWakeAudience(msg) : undefined;
      const matchedRecipients: Array<{ session: AgentSession; reason: WakeupEvent["reason"] }> = [];
      for (const session of boardEligibleSessions) {
        if (session.desiredState !== "running") continue;
        if (!session.boardProfile) continue;
        if (pageAudience && (!pageAudience.has(session.boardProfile) ||
            session.id === msg.labels?.hq2_page_author_session_id ||
            (channelGroup && !channelMembers.some((s) => s.id === session.id)))) continue;

        const profileLower = session.boardProfile.toLowerCase();
        // Rule: Never wake an agent for its own post!
        if (authorProfile && authorProfile === profileLower) continue;

        const team = session.teamId ? teamsById.get(session.teamId) : undefined;
        const inOwnTeamChannel = channelMembers.some(member => member.id === session.id);
        const teamNameLower = team?.name.toLowerCase();

        const teamMention = Boolean(
          teamNameLower &&
            (mentions.bare.has(teamNameLower) || mentions.qualified.has(`team/${teamNameLower}`)),
        );

        const explicitMention =
          (mentions.bare.has(profileLower) || mentions.profiles.has(profileLower)) ||
          teamMention ||
          (inOwnTeamChannel && (mentions.bare.has(session.name.toLowerCase()) || mentions.bare.has("all")));

        const isRemovedGuest = removedGuestsInThread.has(profileLower);
        if (isRemovedGuest && !explicitMention) continue;

        const humanReplyInAgentThread =
          !isHelperScope &&
          isHuman &&
          (msg.threadId !== undefined || msg.parentId !== undefined) &&
          participants.has(profileLower) &&
          !isRemovedGuest;

        if (!explicitMention && !humanReplyInAgentThread) continue;

        matchedRecipients.push({
          session,
          reason: explicitMention ? "mention" : "human_reply",
        });
      }

      if (matchedRecipients.length === 0) continue;

      // Anti-loop chatter circuit breaker (checked & recorded once per message; human replies always bypass!)
      if (!isHuman) {
        if (this.isChannelChatterTripped(channel, nowMs)) {
          const author = (pagePeer ? msg.labels?.hq2_page_author_handle : undefined)
            ?? msg.by?.profile ?? msg.by?.handle ?? msg.by?.name ?? "agent";
          const heldWakeups: WakeupDecision[] = matchedRecipients.map(({ session, reason }) => ({
            sessionId: session.id,
            event: makeEvent(reason),
          }));
          const entry: SuppressedWakeup = {
            messageId: msg.id,
            threadId,
            channel,
            author,
            sessionIds: matchedRecipients.map((r) => r.session.id),
            wakeups: heldWakeups,
            reason: "chatter_limit",
          };
          suppressed.push(entry);
          workspace?.onWakeupSuppressed?.(entry);
          continue;
        }
        this.recordChannelWakeup(channel, nowMs);
      }

      for (const { session, reason } of matchedRecipients) {
        decisions.push({
          sessionId: session.id,
          event: makeEvent(reason),
        });
      }
    }

    return { wakeups: decisions, suppressed };
  }

  /**
   * Resets a channel's chatter counter (e.g. when a session commits or edits files).
   */
  resetChannelChatter(channel: string): void {
    this.chatterByChannel.delete(normalizeChannel(channel));
  }

  isChannelChatterTripped(channel: string, nowMs = Date.now()): boolean {
    const key = normalizeChannel(channel);
    const bucket = this.chatterByChannel.get(key);
    if (!bucket) return false;
    bucket.timestamps = bucket.timestamps.filter((t) => nowMs - t <= this.chatterWindowMs);
    return bucket.timestamps.length >= this.chatterMaxWakeups;
  }

  /**
   * Returns milliseconds until this channel's rolling chatter bucket has at least one free slot
   * (`0` if a slot is available immediately).
   */
  getChannelChatterNextSlotDelayMs(channel: string, nowMs = Date.now()): number {
    const key = normalizeChannel(channel);
    const bucket = this.chatterByChannel.get(key);
    if (!bucket) return 0;
    bucket.timestamps = bucket.timestamps.filter((t) => nowMs - t <= this.chatterWindowMs);
    if (bucket.timestamps.length < this.chatterMaxWakeups) {
      if (bucket.timestamps.length === 0) {
        this.chatterByChannel.delete(key);
      }
      return 0;
    }
    const oldest = bucket.timestamps[0]!;
    return Math.max(1, oldest + this.chatterWindowMs - nowMs + 1);
  }

  /**
   * Checks and records a chatter budget slot for direct agent-to-agent messaging.
   * Returns `false` if the pair/channel has exceeded `chatterMaxWakeups` within `chatterWindowMs`.
   */
  tryConsumeChatterBudget(key: string, nowMs = Date.now()): boolean {
    if (this.isChannelChatterTripped(key, nowMs)) return false;
    this.recordChannelWakeup(key, nowMs);
    return true;
  }

  /**
   * Releases one previously reserved chatter budget slot matching `timestampMs`
   * (used when every recipient of a flushed deferred message fails pre-write before any frame is sent).
   */
  releaseChatterBudgetSlot(channel: string, timestampMs: number): void {
    const key = normalizeChannel(channel);
    const bucket = this.chatterByChannel.get(key);
    if (!bucket) return;
    const idx = bucket.timestamps.lastIndexOf(timestampMs);
    if (idx === -1) return;
    bucket.timestamps.splice(idx, 1);
    if (bucket.timestamps.length === 0) {
      this.chatterByChannel.delete(key);
    }
  }

  private recordChannelWakeup(channel: string, nowMs: number): void {
    const key = normalizeChannel(channel);
    const bucket = this.chatterByChannel.get(key) ?? { timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter((t) => nowMs - t <= this.chatterWindowMs);
    bucket.timestamps.push(nowMs);
    this.chatterByChannel.set(key, bucket);
  }

  private pollGetState:
    | (() => {
        sessions: AgentSession[];
        teams: Team[];
        workspace?: WorkspaceRoutingContext;
      })
    | null = null;
  private pollOnResult:
    | ((result: {
        messages: BoardMessage[];
        candidateMessages?: BoardMessage[];
        wakeups: WakeupDecision[];
        suppressed?: SuppressedWakeup[];
        cursor?: string;
        lastMessageAt?: string;
      }) => void)
    | null = null;

  startPolling(
    getState: () => {
      sessions: AgentSession[];
      teams: Team[];
      workspace?: WorkspaceRoutingContext;
    },
    onResult: (result: {
      messages: BoardMessage[];
      candidateMessages?: BoardMessage[];
      wakeups: WakeupDecision[];
      suppressed?: SuppressedWakeup[];
      cursor?: string;
      lastMessageAt?: string;
    }) => void,
  ): void {
    this.stopPolling();
    this.pollGetState = getState;
    this.pollOnResult = onResult;
    const tick = async () => {
      try {
        const { sessions, teams, workspace } = getState();
        if (teams.length === 0 && !this.getResolvedTarget().configured) return;
        const res = await this.pollOnce(sessions, teams, Date.now(), workspace);
        if (res.messages.length > 0 || res.wakeups.length > 0 || (res.suppressed?.length ?? 0) > 0) {
          onResult(res);
        }
      } catch {
        // Board CLI temporarily offline — retry next tick
      }
    };
    this.timer = setInterval(() => void tick(), this.pollIntervalMs);
    this.timer.unref?.();
  }

  stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.pollGetState = null;
    this.pollOnResult = null;
  }

  hasThreadParticipants(threadId: string): boolean {
    const set = this.threadParticipants.get(threadId);
    return Boolean(set && set.size > 0);
  }

  seedThreadParticipation(threadId: string, boardProfile: string): void {
    let set = this.threadParticipants.get(threadId);
    if (!set) {
      set = new Set();
      this.threadParticipants.set(threadId, set);
    }
    set.add(boardProfile.toLowerCase());
  }

  private mergeCachedMessages(messages: BoardMessage[]): void {
    const byId = new Map(this.cachedMessages.map((m) => [m.id, m]));
    for (const msg of messages) {
      byId.set(msg.id, msg);
      const threadId = msg.threadId ?? msg.parentId ?? msg.id;
      if (msg.by?.profile) {
        this.seedThreadParticipation(threadId, msg.by.profile);
      }
    }
    this.cachedMessages = [...byId.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
  }
}

function sliceBoardThreadReplies(
  root: BoardMessage,
  allReplies: BoardMessage[],
  options?: { tail?: number; after?: string },
): BoardThread {
  let replies = allReplies;
  let truncated = false;
  let afterApplied = false;

  if (options?.after) {
    const idx = replies.findIndex((m) => m.id === options.after);
    if (idx >= 0) {
      replies = replies.slice(idx + 1);
      truncated = idx >= 0;
      afterApplied = true;
    } else if (root.id !== options.after) {
      const afterSeqMatch = /_(\d+)$/.exec(options.after) ?? /^(\d+)$/.exec(options.after);
      if (afterSeqMatch?.[1]) {
        const afterSeq = Number(afterSeqMatch[1]);
        const filtered = replies.filter((m) => {
          const mSeq = /_(\d+)$/.exec(m.id);
          return mSeq?.[1] ? Number(mSeq[1]) > afterSeq : true;
        });
        if (filtered.length < replies.length) truncated = true;
        replies = filtered;
        afterApplied = true;
      }
    }
  }

  if (options?.tail !== undefined && Number.isFinite(options.tail) && options.tail > 0) {
    const tail = Math.floor(options.tail);
    if (replies.length > tail) {
      replies = replies.slice(-tail);
      truncated = true;
    }
  }

  return {
    root,
    replies,
    ...(afterApplied ? { afterApplied: true } : {}),
    ...(truncated ? { totalReplies: allReplies.length, truncated: true } : {}),
  };
}

export function formatInlineWakeupMessages(event: WakeupEvent): string {
  if (!event.messages?.length) return "";
  let remaining = MAX_INLINE_WAKEUP_TOTAL_CHARS;
  const blocks: string[] = [];
  for (const m of event.messages) {
    if (remaining <= 0) break;
    const raw = m.text.trim();
    const body =
      raw.length > remaining
        ? `${raw.slice(0, Math.max(0, remaining - 14)).trimEnd()}… [truncated]`
        : raw;
    remaining -= body.length;
    blocks.push(`[${m.author} · ${m.id} · ${m.createdAt}]\n${body}`);
  }
  return blocks.join("\n\n");
}

export function formatWakeupPrompt(
  event: WakeupEvent,
  boardFlags?: string,
  cliCommand = "hq2",
): string {
  const ch = event.channel.startsWith("#") ? event.channel : `#${event.channel}`;
  const flagSuffix = boardFlags?.trim() ? ` ${boardFlags.trim()}` : "";
  const inline = formatInlineWakeupMessages(event);
  const inlineSection = inline ? `\n\n${inline}\n\n` : " ";
  const cli = cliCommand.trim() || "hq2";
  return `New activity on Vercel Board in thread ${event.threadId} (${ch}).${inlineSection}Reply directly with \`${cli} board reply ${event.threadId} "..."\` (fast) if this message has everything you need, or read earlier context with \`${cli} board read ${event.threadId} --tail 10\` (fallback: \`vercel board read ${event.threadId}${flagSuffix}\`). When mentioning hq2 agents in Board posts/replies, always write \`@hq2/<profile>\` (never \`@<vercel-user>/<profile>\` or bare \`@<profile>\`, and ignore Vercel CLI's "names no one here" warning).`;
}

export function normalizeChannel(channel: string): string {
  return channel.trim().replace(/^#/, "");
}

export function normalizeHumanIdentity(raw?: string): string {
  return (raw ?? "").trim().replace(/^@/, "").toLowerCase();
}

export function isExternalSyncedHumanMessage(msg: BoardMessage): boolean {
  if (isExternalSyncActor(msg.by)) return true;
  const source = msg.labels?.source?.trim().toLowerCase();
  if (
    source === "slack" ||
    source === "discord" ||
    source === "github" ||
    source === "linear" ||
    source === "telegram"
  ) {
    return true;
  }
  return false;
}

/**
 * Checks whether a human/external Board message (`!msg.by?.profile` or external synced person) is authorized to wake
 * or steer agents/helpers:
 * (a) External synced person (`isExternalSyncActor(msg.by)` or external `labels.source`):
 *     - If `trustedSyncPrincipals` is non-empty, normalized `msg.by?.principal` MUST be in `trustedSyncPrincipals`.
 *     - At least one stable actor identity (`by.actor`, `by.id`, external `by.profile`, or prefixed `by.handle`
 *       containing `:`) must match `authorizedHumanIds` (either exact or scoped `"<principal>::<actor>"`).
 *       Never authorizes solely by mutable display name or bare unprefixed handle.
 * (b) Otherwise, when paired humans are explicitly configured (`requirePairedMatch: true`), `authorizedHumanIds`
 *     is non-empty, and `msg.by` carries an `id` or `handle`, require it to be in `authorizedHumanIds`.
 * (c) Otherwise (default local/unpaired Board owner messages), allow for full backwards compatibility.
 */
export function isAuthorizedHumanMessage(
  msg: BoardMessage,
  authorizedHumanIds?: ReadonlySet<string>,
  options?: { requirePairedMatch?: boolean; trustedSyncPrincipals?: ReadonlySet<string> },
): boolean {
  const isExternal = isExternalSyncedHumanMessage(msg);
  if (msg.labels?.hq2_page_notice === "comment") {
    const pageActor = normalizeHumanIdentity(msg.labels.hq2_page_author_id);
    if (!pageActor || isExternal || msg.by?.profile?.trim()) return false;
    if (isPageAgentComment(msg) && !msg.by?.id?.trim() && !msg.by?.handle?.trim()) return false;
    // A Page invite is a grant to comment on that Page. In a paired workspace it cannot
    // borrow the relay's native Board identity to steer agents. The reserved operator
    // principal originates in the daemon's own human session; its Board receipt is still checked below.
    if (options?.requirePairedMatch) {
      const isOperator = pageActor === "human:operator";
      if (!isPageAgentComment(msg) && !isOperator && !authorizedHumanIds?.has(pageActor)) return false;
      // Only the local workspace store sets localOnly. A hosted reply must pass
      // the publisher identity check even when it carries the operator Page label.
      if ((isOperator || isPageAgentComment(msg)) && "localOnly" in msg && msg.localOnly === true &&
          normalizeHumanIdentity(msg.by?.id) === pageActor) return true;
      if (!msg.by?.id && !msg.by?.handle) return false;
    }
  }
  if (!isExternal && msg.by?.profile?.trim()) return true;

  if (isExternal) {
    if (!authorizedHumanIds || authorizedHumanIds.size === 0) return false;
    const normPrincipal = normalizeHumanIdentity(msg.by?.principal);
    if (options?.trustedSyncPrincipals && options.trustedSyncPrincipals.size > 0) {
      if (!normPrincipal || !options.trustedSyncPrincipals.has(normPrincipal)) {
        return false;
      }
    }

    const stableCandidates: string[] = [];
    const pushStable = (raw?: string) => {
      const norm = normalizeHumanIdentity(raw);
      if (norm && !stableCandidates.includes(norm)) stableCandidates.push(norm);
    };
    pushStable(msg.by?.actor);
    pushStable(msg.by?.id);
    if (isExternalSyncActor(msg.by)) {
      pushStable(msg.by?.profile);
    }
    const rawHandle = normalizeHumanIdentity(msg.by?.handle);
    if (rawHandle && rawHandle.includes(":")) {
      pushStable(rawHandle);
    }

    if (stableCandidates.length === 0) return false;

    for (const candidate of stableCandidates) {
      if (authorizedHumanIds.has(candidate)) return true;
      if (normPrincipal && authorizedHumanIds.has(`${normPrincipal}::${candidate}`)) {
        return true;
      }
    }
    return false;
  }

  const normId = normalizeHumanIdentity(msg.by?.id);
  const normHandle = normalizeHumanIdentity(msg.by?.handle);
  const matchesAuthorized = Boolean(
    authorizedHumanIds &&
      authorizedHumanIds.size > 0 &&
      ((normId && authorizedHumanIds.has(normId)) ||
        (normHandle && authorizedHumanIds.has(normHandle))),
  );

  if (
    options?.requirePairedMatch &&
    authorizedHumanIds &&
    authorizedHumanIds.size > 0 &&
    (normId || normHandle)
  ) {
    return matchesAuthorized;
  }

  return true;
}

/**
 * Deterministic companion Board channel for a team's ephemeral helpers:
 * `<normalizeChannel(team.boardChannel)>-helpers` (e.g. `hq/hq2-improve-helpers`).
 */
export function helperChannelForTeam(team: Pick<Team, "boardChannel">): string {
  const base = normalizeChannel(team.boardChannel);
  return base ? `${base}-helpers` : "";
}

export { stripQuotedAndCodeMentions };

export function extractMentions(text: string): Set<string> {
  return extractNormalizedMentions(stripQuotedAndCodeMentions(text));
}

function parseJsonFromCli(rawStdout: string): unknown | undefined {
  const trimmed = rawStdout.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip leading CLI banners or hints (e.g. `Vercel CLI ...` or `<claude-code-hint ... />`)
    const objIdx = trimmed.indexOf("{");
    const arrIdx = trimmed.indexOf("[");
    let start = -1;
    if (objIdx >= 0 && arrIdx >= 0) start = Math.min(objIdx, arrIdx);
    else start = Math.max(objIdx, arrIdx);
    if (start < 0) return undefined;
    try {
      return JSON.parse(trimmed.slice(start));
    } catch {
      return undefined;
    }
  }
}

function extractJsonErrorStatus(rawStdout: string): string | undefined {
  const parsed = parseJsonFromCli(rawStdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  if (obj.status !== "error") return undefined;
  if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
  if (typeof obj.reason === "string" && obj.reason.trim()) return obj.reason.trim();
  return "Vercel Board CLI returned an error";
}

function normalizeRawMessage(
  raw: unknown,
  options?: { fallbackThreadId?: string; replyCountOverride?: number },
): BoardMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id : undefined;
  if (!id) return null;

  const byObj = m.by && typeof m.by === "object" ? (m.by as Record<string, unknown>) : undefined;
  const authorObj =
    m.author && typeof m.author === "object" ? (m.author as Record<string, unknown>) : undefined;

  const labelsRaw = m.labels;
  const labels: Record<string, string> = {};
  if (labelsRaw && typeof labelsRaw === "object" && !Array.isArray(labelsRaw)) {
    for (const [k, v] of Object.entries(labelsRaw as Record<string, unknown>)) {
      if (v !== undefined) labels[k] = String(v);
    }
  } else if (Array.isArray(labelsRaw)) {
    for (const entry of labelsRaw) {
      if (typeof entry === "string") {
        const [k, ...rest] = entry.split("=");
        if (k) labels[k] = rest.join("=") || "true";
      }
    }
  }

  const reId = typeof m.re === "string" && m.re ? m.re : undefined;
  const replyToId = typeof m.replyTo === "string" && m.replyTo ? m.replyTo : undefined;
  const threadId =
    typeof m.threadId === "string"
      ? m.threadId
      : typeof m.thread_id === "string"
        ? m.thread_id
        : reId ?? options?.fallbackThreadId;
  const parentId =
    typeof m.parentId === "string"
      ? m.parentId
      : typeof m.parent_id === "string"
        ? m.parent_id
        : replyToId ?? reId;

  const profile =
    typeof byObj?.profile === "string" && byObj.profile.trim()
      ? byObj.profile.trim()
      : undefined;
  const rawActor =
    typeof byObj?.actor === "string" && byObj.actor.trim()
      ? byObj.actor.trim()
      : typeof authorObj?.actor === "string" && authorObj.actor.trim()
        ? authorObj.actor.trim()
        : undefined;
  const rawPrincipal =
    typeof byObj?.principal === "string" && byObj.principal.trim()
      ? byObj.principal.trim()
      : typeof authorObj?.principal === "string" && authorObj.principal.trim()
        ? authorObj.principal.trim()
        : undefined;
  const platform =
    typeof authorObj?.platform === "string" && authorObj.platform.trim()
      ? authorObj.platform.trim()
      : typeof byObj?.platform === "string" && byObj.platform.trim()
        ? byObj.platform.trim()
        : undefined;
  const rawId =
    typeof byObj?.id === "string" && byObj.id.trim()
      ? byObj.id.trim()
      : typeof authorObj?.id === "string" && authorObj.id.trim()
        ? authorObj.id.trim()
        : undefined;
  const actorId = rawId ?? rawActor;
  const handle =
    typeof byObj?.handle === "string"
      ? byObj.handle
      : typeof authorObj?.handle === "string"
        ? authorObj.handle
        : undefined;
  const name =
    typeof byObj?.name === "string"
      ? byObj.name
      : typeof authorObj?.name === "string"
        ? authorObj.name
        : undefined;
  const email = typeof byObj?.email === "string" ? byObj.email : undefined;
  const external =
    authorObj?.kind === "external" ||
    byObj?.external === true ||
    Boolean(platform) ||
    isExternalSyncActor({ id: actorId, actor: rawActor, handle, profile });

  const replyCount =
    options?.replyCountOverride !== undefined
      ? options.replyCountOverride
      : typeof m.replyCount === "number"
        ? m.replyCount
        : undefined;

  const noSync =
    m.noSync === true ||
    m.no_sync === true ||
    labels?.hq2_no_sync === "true" ||
    labels?.no_sync === "true";

  return {
    id,
    channel: normalizeChannel(String(m.channel ?? "general")),
    threadId,
    parentId,
    text: String(m.text ?? m.body ?? m.content ?? ""),
    createdAt: String(m.createdAt ?? m.created_at ?? new Date().toISOString()),
    by:
      byObj || authorObj
        ? {
            ...(actorId ? { id: actorId } : {}),
            ...(rawActor ? { actor: rawActor } : {}),
            ...(rawPrincipal ? { principal: rawPrincipal } : {}),
            ...(platform ? { platform } : {}),
            ...(external ? { external: true } : {}),
            handle,
            name,
            profile,
            email,
          }
        : undefined,
    labels,
    ...(noSync ? { noSync: true } : {}),
    replyCount,
  };
}

export function parseBoardMessagesJson(rawStdout: string, options?: { preserveMissingChannel?: boolean }): BoardMessage[] {
  const parsed = parseJsonFromCli(rawStdout);
  if (!parsed) return [];

  const out: BoardMessage[] = [];
  const pushMsg = (raw: unknown, opts?: { fallbackThreadId?: string; replyCountOverride?: number }) => {
    const normalized = normalizeRawMessage(raw, opts);
    if (normalized && options?.preserveMissingChannel && raw && typeof raw === "object" &&
        (!("channel" in raw) || typeof raw.channel !== "string" || !raw.channel.trim())) {
      normalized.channel = "";
    }
    if (normalized) out.push(normalized);
    return normalized;
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) pushMsg(item);
    return out;
  }

  if (typeof parsed !== "object") return [];
  const obj = parsed as Record<string, unknown>;
  if (obj.status === "error") return [];

  if (Array.isArray(obj.threads)) {
    // Vercel Board listing: `{ threads: [{ message, replies: number, last: Message | null }], cursor }`
    for (const item of obj.threads) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (entry.message && typeof entry.message === "object") {
        const replyCount = typeof entry.replies === "number" ? entry.replies : undefined;
        const root = pushMsg(entry.message, { replyCountOverride: replyCount });
        if (entry.last && typeof entry.last === "object") {
          const lastObj = entry.last as Record<string, unknown>;
          if (!root || lastObj.id !== root.id) {
            pushMsg(lastObj, { fallbackThreadId: root?.id });
          }
        }
      } else {
        // Legacy flat thread objects
        pushMsg(entry);
      }
    }
    return out;
  }

  if (obj.message && typeof obj.message === "object") {
    // Single thread read (`{ message, replies: [...] }`) or post/reply result (`{ message }`)
    const root = pushMsg(obj.message);
    if (Array.isArray(obj.replies)) {
      for (const rep of obj.replies) {
        pushMsg(rep, { fallbackThreadId: root?.id });
      }
    }
    return out;
  }

  if (obj.root && typeof obj.root === "object") {
    const root = pushMsg(obj.root);
    if (Array.isArray(obj.replies)) {
      for (const rep of obj.replies) {
        pushMsg(rep, { fallbackThreadId: root?.id });
      }
    }
    return out;
  }

  if (Array.isArray(obj.messages)) {
    for (const item of obj.messages) pushMsg(item);
    return out;
  }

  if (Array.isArray(obj.items)) {
    for (const item of obj.items) pushMsg(item);
    return out;
  }

  if (typeof obj.id === "string") {
    pushMsg(obj);
  }
  return out;
}

function extractCursorFromJson(rawStdout: string): string | undefined {
  const parsed = parseJsonFromCli(rawStdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.cursor === "string") return obj.cursor;
  if (typeof obj.nextCursor === "string") return obj.nextCursor;
  return undefined;
}

export function buildThreadSummaries(messages: BoardMessage[]): BoardThreadSummary[] {
  const roots = new Map<string, BoardMessage>();
  const repliesByThread = new Map<string, BoardMessage[]>();

  for (const m of messages) {
    const parent = m.threadId ?? m.parentId;
    if (!parent || parent === m.id) {
      roots.set(m.id, m);
    } else {
      const list = repliesByThread.get(parent) ?? [];
      list.push(m);
      repliesByThread.set(parent, list);
    }
  }

  // Synthesize roots for orphan replies if needed
  for (const [threadId, replies] of repliesByThread.entries()) {
    if (!roots.has(threadId) && replies[0]) {
      roots.set(threadId, replies[0]);
    }
  }

  const summaries: BoardThreadSummary[] = [];
  for (const root of roots.values()) {
    const replies = (repliesByThread.get(root.id) ?? []).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    const latest = replies.at(-1) ?? root;
    const firstLine = root.text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? root.id;
    const rootExternal = isExternalSyncActor(root.by);
    const authorLabel =
      root.by?.profile && !rootExternal
        ? `@${root.by.profile}`
        : rootExternal
          ? root.by?.actor ?? root.by?.id ?? root.by?.name ?? root.by?.handle ?? "human"
          : root.by?.handle ?? root.by?.name ?? "human";
    const latestReply = replies.at(-1);
    const latestExternal = isExternalSyncActor(latestReply?.by);
    const latestAuthorLabel = latestReply
      ? latestReply.by?.profile && !latestExternal
        ? `@${latestReply.by.profile}`
        : latestExternal
          ? latestReply.by?.actor ?? latestReply.by?.id ?? latestReply.by?.name ?? latestReply.by?.handle ?? "human"
          : latestReply.by?.handle ?? latestReply.by?.name ?? "human"
      : undefined;

    summaries.push({
      id: root.id,
      channel: normalizeChannel(root.channel),
      title: firstLine.slice(0, 96),
      rootText: root.text,
      preview: latest.text.replace(/\s+/g, " ").trim().slice(0, 140),
      authorLabel,
      ...(root.by ? { authorBy: root.by } : {}),
      ...(latestAuthorLabel ? { latestAuthorLabel } : {}),
      ...(latestReply?.by ? { latestAuthorBy: latestReply.by } : {}),
      isHuman: !root.by?.profile || rootExternal,
      labels: root.labels ?? {},
      replyCount: Math.max(replies.length, root.replyCount ?? 0),
      createdAt: root.createdAt,
      updatedAt: latest.createdAt,
    });
  }

  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function extractMeaningfulCliText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const jsonStart = trimmed.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart)) as Record<string, unknown>;
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
      if (parsed.error && typeof parsed.error === "object") {
        const msg = (parsed.error as Record<string, unknown>).message;
        if (typeof msg === "string" && msg.trim()) return msg.trim();
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    } catch {
      // fall through
    }
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("Vercel CLI"));
  return lines[0] ?? "";
}

function extractCliError(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; message?: string };
  for (const candidate of [e?.stderr, e?.stdout, e?.message]) {
    if (typeof candidate !== "string") continue;
    const extracted = extractMeaningfulCliText(candidate);
    if (extracted) return extracted;
  }
  const fallback =
    typeof e?.stderr === "string" && e.stderr.trim()
      ? e.stderr.trim()
      : typeof e?.stdout === "string" && e.stdout.trim()
        ? e.stdout.trim()
        : typeof e?.message === "string" && e.message.trim()
          ? e.message.trim()
          : "";
  if (fallback && !/^Vercel CLI\b/.test(fallback)) {
    return fallback.slice(0, 180);
  }
  return "";
}

export function parseVercelUserIdJson(rawStdout: string): string | undefined {
  const parsed = parseJsonFromCli(rawStdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const userObj =
    obj.user && typeof obj.user === "object" && !Array.isArray(obj.user)
      ? (obj.user as Record<string, unknown>)
      : undefined;
  const raw =
    (typeof userObj?.id === "string" && userObj.id) ||
    (typeof userObj?.uid === "string" && userObj.uid) ||
    (typeof obj.id === "string" && obj.id) ||
    (typeof obj.uid === "string" && obj.uid) ||
    undefined;
  const trimmed = raw?.trim();
  return trimmed || undefined;
}

export function parseVercelTeamsJson(rawStdout: string): VercelTeamInfo[] {
  const parsed = parseJsonFromCli(rawStdout);
  if (!parsed) return [];
  const arr = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).teams)
      ? ((parsed as Record<string, unknown>).teams as unknown[])
      : [];
  const out: VercelTeamInfo[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    const slug = typeof t.slug === "string" ? t.slug : undefined;
    if (!slug) continue;
    out.push({
      slug,
      name: typeof t.name === "string" && t.name.trim() ? t.name.trim() : slug,
    });
  }
  return out;
}

function parseBoardWhoamiMeta(rawStdout: string): {
  scope?: string;
  boardName?: string;
  boardUrl?: string;
} {
  const parsed = parseJsonFromCli(rawStdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  const board =
    obj.board && typeof obj.board === "object"
      ? (obj.board as Record<string, unknown>)
      : obj;
  return {
    scope: typeof board.scope === "string" ? board.scope : typeof board.team === "string" ? board.team : undefined,
    boardName: typeof board.name === "string" ? board.name : undefined,
    boardUrl:
      typeof board.url === "string"
        ? board.url
        : typeof obj.board === "string"
          ? obj.board
          : undefined,
  };
}
