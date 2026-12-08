import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  recordAnalyticsEvent,
  type AnalyticsTeleportDirection,
} from "../shared/analytics.js";
import type {
  AgentSession,
  DaemonEvent,
  DaemonSnapshot,
  HarnessId,
  HarnessProbeResult,
  HostConfig,
  Hq2DaemonState,
  PersistedQueuedPrompt,
  Team,
  TeleportGitMode,
  TeleportMemberResult,
  TeleportMoveRecord,
  TeleportOutboxEntry,
  TeleportProbeParams,
  TeleportProbeResult,
  TeleportReconcileParams,
  TeleportReconcileResult,
  TeleportResumeMode,
  TeleportSessionParams,
  TeleportSessionResult,
  UserMessageSource,
  WakeupEvent,
} from "../shared/protocol.js";
import type { HarnessAdapter } from "./harnesses/types.js";
import type { ProtocolSessionManager } from "./protocol-runner.js";
import type { RemoteHostProxy } from "./ssh-host.js";
import {
  exportGitWorkspace,
  inspectGitWorkspace,
  materializeGitWorkspace,
  resolveTargetCwd,
  type TeleportGitPayload,
} from "./teleport-git.js";
import {
  buildContextHandoffPrompt,
  createTarGz,
  encodeClaudeProjectKey,
  exportHarnessTeleportState,
  importHarnessTeleportState,
  probeHarnessTeleportCollision,
} from "./teleport-harnesses.js";
import type { TmuxController } from "./tmux.js";

/** Timeout for heavy host-to-host teleport export/import RPCs (3 minutes). */
export const TELEPORT_RPC_TIMEOUT_MS = 180_000;
const TELEPORT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_BUSY_WAIT_TIMEOUT_MS = 60_000;
const INTERRUPT_WAIT_TIMEOUT_MS = 10_000;
const MAX_TELEPORT_BACKUPS = 20;
export const MAX_DELIVERED_OUTBOX_IDS = 500;

export interface TeleportExportParams {
  sessionId: string;
  moveId: string;
  targetHost: string;
  targetHome: string;
  targetCwd: string;
  fromGeneration: number;
  nextGeneration: number;
  gitMode?: TeleportGitMode;
  interruptIfBusy?: boolean;
  syncMemory?: boolean;
  allowContextHandoffFallback?: boolean;
  forceDetach?: boolean;
  busyWaitTimeoutMs?: number;
}

export interface TeleportExportBundle {
  moveId: string;
  fromHost: string;
  toHost: string;
  fromGeneration: number;
  nextGeneration: number;
  sourceHome: string;
  sourceCwd: string;
  targetCwd: string;
  session: AgentSession;
  team?: Team;
  queuedMessages: PersistedQueuedPrompt[];
  streamItemsJsonl: string;
  gitMode: TeleportGitMode;
  gitPayload: TeleportGitPayload;
  resumeMode: TeleportResumeMode;
  harnessArchiveTarGzBase64?: string;
  harnessFormatVersion?: number;
  handoffPrompt?: string;
  hasPriorBackup?: boolean;
  syncMemory?: boolean;
  /** Durable delivered outbox & Board message IDs carried across generations for dedupe. */
  deliveredOutboxIds?: string[];
}

export interface TeleportImportParams {
  bundle: TeleportExportBundle;
  forceOverwrite?: boolean;
}

export interface TeleportImportResult {
  ok: boolean;
  session: AgentSession;
  targetCwd: string;
  branch?: string;
  headSha?: string;
  autoCloned?: boolean;
  appliedPatch?: boolean;
  extractedUntrackedCount?: number;
}

export interface TeleportFinalizeParams {
  sessionId: string;
  moveId: string;
  action: "commit" | "abort";
  expectedGeneration?: number;
  reason?: string;
}

export interface TeleportFinalizeResult {
  ok: boolean;
  action: "commit" | "abort";
  alreadyFinalized?: boolean;
  backupPath?: string;
  outbox?: TeleportOutboxEntry[];
}

export interface TeleportDeliverOutboxParams {
  sessionId: string;
  moveId: string;
  expectedGeneration: number;
  entries: TeleportOutboxEntry[];
}

export interface TeleportDeliverOutboxResult {
  ok: boolean;
  ackedIds: string[];
  deliveredMessages: number;
  deliveredWakeups: number;
}

export interface TeleportAckOutboxParams {
  sessionId: string;
  moveId: string;
  ackedIds: string[];
}

export interface TeleportAckOutboxResult {
  ok: boolean;
  remaining: number;
  cleanedUp: boolean;
}

export interface TeleportDaemonHost {
  readonly hq2Home: string;
  readonly hostAlias: string;
  getHomeDir(): string;
  getState(): Hq2DaemonState;
  saveState(): void;
  broadcast(event: DaemonEvent): void;
  broadcastSnapshot(): void;
  log(level: "info" | "warn" | "error", msg: string): void;
  enrichSession(session: AgentSession): AgentSession;
  findSession(idOrName: string): { session: AgentSession; remoteHost?: string } | null;
  getMergedSessions(): AgentSession[];
  getMergedTeams(): Team[];
  getHostConfig(alias: string): HostConfig | undefined;
  getRemoteProxy(alias: string): RemoteHostProxy | undefined;
  getRemoteSnapshot(alias: string): DaemonSnapshot | undefined;
  refreshRemoteSnapshot(alias: string): Promise<void>;
  getCachedProbes(): HarnessProbeResult[];
  refreshProbes(): Promise<HarnessProbeResult[]>;
  getHarnessAdapter(harness: HarnessId): HarnessAdapter | undefined;
  supportsProtocol(harness: HarnessId): boolean;
  readonly protocolManager: ProtocolSessionManager;
  readonly tmux: TmuxController;
  interruptSession(sessionId: string): Promise<{ interrupted: boolean }>;
  scheduleWakeupFlush(sessionId: string): void;
  clearFlushTimer(sessionId: string): void;
  syncClaudeControlModel(session: AgentSession): void;
  hasPendingNotificationAuth(sessionId: string): boolean;
  revokeMcpToken?(sessionId: string): void;
}

export function wakeupOutboxKey(wakeup: Pick<WakeupEvent, "id" | "messageId">): string {
  const msgId = wakeup.messageId?.trim();
  return msgId ? `board:${msgId}` : `wake:${wakeup.id}`;
}

function safeStreamFilename(sessionId: string): string {
  return `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_")}.items.jsonl`;
}

function backupFilePath(hq2Home: string, sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(hq2Home, "teleport-backups", `${safeId}.tgz`);
}

function hasTeleportBackup(hq2Home: string, sessionId: string): boolean {
  return existsSync(backupFilePath(hq2Home, sessionId));
}

function writeTeleportBackup(
  hq2Home: string,
  session: AgentSession,
  streamItemsJsonl: string,
): string | undefined {
  try {
    const dir = join(hq2Home, "teleport-backups");
    mkdirSync(dir, { recursive: true });
    const entries = [
      {
        name: "session.json",
        content: Buffer.from(`${JSON.stringify(session, null, 2)}\n`, "utf8"),
      },
    ];
    if (streamItemsJsonl.length > 0) {
      entries.push({
        name: "stream.items.jsonl",
        content: Buffer.from(streamItemsJsonl, "utf8"),
      });
    }
    const archive = createTarGz(entries);
    const outPath = backupFilePath(hq2Home, session.id);
    writeFileSync(outPath, archive);

    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".tgz"))
      .map((f) => {
        const full = join(dir, f);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_TELEPORT_BACKUPS)) {
      try {
        rmSync(stale.full, { force: true });
      } catch {
        // ignore
      }
    }
    return outPath;
  } catch {
    return undefined;
  }
}

function readStreamItemsFile(hq2Home: string, sessionId: string): string {
  const path = join(hq2Home, "streams", safeStreamFilename(sessionId));
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function writeStreamItemsFile(hq2Home: string, sessionId: string, content: string): void {
  const dir = join(hq2Home, "streams");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, safeStreamFilename(sessionId));
  const normalized = content.length > 0 && !content.endsWith("\n") ? `${content}\n` : content;
  writeFileSync(path, normalized, "utf8");
}

function invalidateProtocolStreamCache(
  protocolManager: ProtocolSessionManager,
  sessionId: string,
): void {
  const internal = protocolManager as unknown as { stores?: Map<string, unknown> };
  internal.stores?.delete(sessionId);
}

function cleanupStagedHarnessTranscript(params: {
  harness: HarnessId;
  harnessSessionId?: string;
  targetHome: string;
  targetCwd: string;
  stagedTranscriptPath?: string;
}): void {
  const { harness, harnessSessionId, targetHome, targetCwd, stagedTranscriptPath } = params;
  const targets = new Set<string>();
  if (stagedTranscriptPath) {
    targets.add(stagedTranscriptPath);
  }
  if (harnessSessionId) {
    try {
      const probe = probeHarnessTeleportCollision({
        harness,
        harnessSessionId,
        targetHome,
        targetCwd,
      });
      if (probe.existingPath) {
        targets.add(probe.existingPath);
      }
    } catch {
      // ignore invalid sid
    }
    if (harness === "claude") {
      const dstKey = encodeClaudeProjectKey(targetCwd);
      const projectDir = join(targetHome, ".claude", "projects", dstKey);
      targets.add(join(projectDir, `${harnessSessionId}.jsonl`));
      targets.add(join(projectDir, harnessSessionId));
      targets.add(join(targetHome, ".claude", "file-history", harnessSessionId));
    } else if (harness === "agy") {
      targets.add(
        join(targetHome, ".gemini", "antigravity", "conversations", `${harnessSessionId}.pb`),
      );
      targets.add(join(targetHome, ".gemini", "antigravity-cli", "brain", harnessSessionId));
    } else if (harness === "grok") {
      targets.add(
        join(targetHome, ".grok", "sessions", encodeURIComponent(targetCwd), harnessSessionId),
      );
    }
  }
  for (const target of targets) {
    try {
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup failures
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TeleportCoordinator {
  /** Local sessions currently executing export/import on this host. */
  private readonly inFlightMoves = new Map<string, string>();
  /** Sessions being orchestrated by `teleport()` on this hub (prevents overlapping moves). */
  private readonly orchestratingSessions = new Set<string>();
  /** Sessions currently running reconcile (prevents concurrent reconcile races on the same session). */
  private readonly reconcilingSessions = new Set<string>();
  /** Previous `desiredState` per fenced session so clean abort restores it accurately. */
  private readonly savedDesiredStates = new Map<string, "running" | "stopped">();
  /** Optional fault-injection hook for deterministic crash/dropped-ack tests. */
  onBeforeImportCommit?: (bundle: TeleportExportBundle) => Promise<void> | void;

  constructor(private readonly host: TeleportDaemonHost) {}

  // ---------------------------------------------------------------------------
  // Unified Durable Outbox & Delivered-ID Helpers
  // ---------------------------------------------------------------------------

  private isLocalHostAlias(alias: string): boolean {
    const trimmed = alias.trim();
    return trimmed === "local" || trimmed === this.host.hostAlias;
  }

  private canonicalHostAlias(alias: string): string {
    return this.isLocalHostAlias(alias) ? this.host.hostAlias : alias.trim();
  }

  private isMoveActiveOutboxOnThisHost(moveRec: TeleportMoveRecord | undefined): boolean {
    if (!moveRec) return false;
    if (moveRec.phase === "aborted") return false;
    if (
      moveRec.phase === "preparing" ||
      moveRec.phase === "exported" ||
      moveRec.phase === "importing"
    ) {
      return true;
    }
    // `phase === "committed"` stays active as an outbox strictly on the retiring SOURCE host
    return (
      moveRec.phase === "committed" &&
      this.canonicalHostAlias(moveRec.sourceHost) === this.host.hostAlias
    );
  }

  isSessionFenced(sessionId: string): boolean {
    if (this.inFlightMoves.has(sessionId) || this.orchestratingSessions.has(sessionId)) {
      return true;
    }
    const state = this.host.getState();
    const moveRec = state.teleportMoves?.[sessionId];
    if (this.isMoveActiveOutboxOnThisHost(moveRec)) {
      return true;
    }
    const s = state.sessions.find((x) => x.id === sessionId);
    return Boolean(s?.pendingTeleportMove);
  }

  hasActiveOutboxMove(sessionId: string): boolean {
    const moveRec = this.host.getState().teleportMoves?.[sessionId];
    return this.isMoveActiveOutboxOnThisHost(moveRec);
  }

  findActiveOutboxMove(idOrName: string): TeleportMoveRecord | undefined {
    const key = idOrName.trim();
    if (!key) return undefined;
    const moves = this.host.getState().teleportMoves;
    if (!moves) return undefined;
    const byId = moves[key];
    if (this.isMoveActiveOutboxOnThisHost(byId)) return byId;
    const lower = key.toLowerCase();
    for (const rec of Object.values(moves)) {
      if (
        this.isMoveActiveOutboxOnThisHost(rec) &&
        rec.sessionName.toLowerCase() === lower
      ) {
        return rec;
      }
    }
    return undefined;
  }

  appendOutboxMessage(
    sessionId: string,
    text: string,
    source?: UserMessageSource,
  ): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const state = this.host.getState();
    const moveRec = state.teleportMoves?.[sessionId];
    if (!this.isMoveActiveOutboxOnThisHost(moveRec) || !moveRec) return false;

    const now = new Date().toISOString();
    const entry: TeleportOutboxEntry = {
      id: `msg-${randomUUID()}`,
      kind: "message",
      text: trimmed,
      ...(source ? { source } : {}),
      createdAt: now,
    };
    moveRec.outbox = [...(moveRec.outbox ?? []), entry];
    moveRec.updatedAt = now;
    this.host.saveState();
    return true;
  }

  appendOutboxWakeup(
    sessionId: string,
    wakeup: WakeupEvent,
  ): { queued: boolean; duplicate: boolean } {
    const state = this.host.getState();
    const moveRec = state.teleportMoves?.[sessionId];
    if (!this.isMoveActiveOutboxOnThisHost(moveRec) || !moveRec) {
      return { queued: false, duplicate: false };
    }

    const entryId = wakeupOutboxKey(wakeup);
    if (this.hasDeliveredId(sessionId, entryId)) {
      return { queued: false, duplicate: true };
    }
    const existingOutbox = moveRec.outbox ?? [];
    if (existingOutbox.some((e) => e.id === entryId)) {
      return { queued: false, duplicate: true };
    }

    const now = new Date().toISOString();
    const entry: TeleportOutboxEntry = {
      id: entryId,
      kind: "wakeup",
      wakeup,
      createdAt: now,
    };
    moveRec.outbox = [...existingOutbox, entry];
    moveRec.updatedAt = now;
    this.host.saveState();
    return { queued: true, duplicate: false };
  }

  getDeliveredIds(sessionId: string): string[] {
    return [...(this.host.getState().teleportDeliveredIds?.[sessionId] ?? [])];
  }

  hasDeliveredId(sessionId: string, id: string): boolean {
    const list = this.host.getState().teleportDeliveredIds?.[sessionId];
    return Boolean(list && list.includes(id));
  }

  recordDeliveredIds(sessionId: string, ids: readonly string[]): boolean {
    if (ids.length === 0) return false;
    const state = this.host.getState();
    const prev = state.teleportDeliveredIds?.[sessionId] ?? [];
    const seen = new Set(prev);
    let changed = false;
    const next = [...prev];
    for (const raw of ids) {
      const id = raw?.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      next.push(id);
      changed = true;
    }
    if (!changed) return false;
    const capped =
      next.length > MAX_DELIVERED_OUTBOX_IDS
        ? next.slice(next.length - MAX_DELIVERED_OUTBOX_IDS)
        : next;
    state.teleportDeliveredIds = {
      ...(state.teleportDeliveredIds ?? {}),
      [sessionId]: capped,
    };
    return true;
  }

  private requireHostReachable(hostAlias: string): void {
    if (this.isLocalHostAlias(hostAlias)) return;
    const proxy = this.host.getRemoteProxy(hostAlias);
    if (!proxy) {
      throw new Error(
        `SSH host "${hostAlias}" is not configured. Run \`hq2 host add ${hostAlias} <user@host>\` first.`,
      );
    }
    if (proxy.state.status !== "connected") {
      throw new Error(
        `SSH host "${hostAlias}" is currently ${proxy.state.status}${proxy.state.lastError ? ` (${proxy.state.lastError})` : ""}. Connect it before teleporting.`,
      );
    }
  }

  private async callHost<T>(
    hostAlias: string,
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<T> {
    if (this.isLocalHostAlias(hostAlias)) {
      switch (method) {
        case "session.teleportProbe":
          return (await this.handleTeleportProbe(params as TeleportProbeParams)) as T;
        case "session.teleportExport":
          return (await this.handleTeleportExport(params as TeleportExportParams)) as T;
        case "session.teleportImport":
          return (await this.handleTeleportImport(params as TeleportImportParams)) as T;
        case "session.teleportFinalize":
          return (await this.handleTeleportFinalize(params as TeleportFinalizeParams)) as T;
        case "session.teleportListPendingMoves":
          return this.handleTeleportListPendingMoves() as T;
        case "session.teleportDeliverOutbox":
          return (await this.handleTeleportDeliverOutbox(
            params as TeleportDeliverOutboxParams,
          )) as T;
        case "session.teleportAckOutbox":
          return this.handleTeleportAckOutbox(params as TeleportAckOutboxParams) as T;
        case "session.teleportReconcile":
          return this.handleTeleportReconcile(params as TeleportReconcileParams) as T;
        default:
          throw new Error(`Unsupported local teleport RPC "${method}"`);
      }
    }
    const proxy = this.host.getRemoteProxy(hostAlias);
    if (!proxy) {
      throw new Error(`SSH host "${hostAlias}" is not configured.`);
    }
    if (proxy.state.status !== "connected") {
      throw new Error(`SSH host "${hostAlias}" is not connected (${proxy.state.status}).`);
    }
    return proxy.call<T>(method, params, timeoutMs);
  }

  // ---------------------------------------------------------------------------
  // Hub Orchestrator: `session.teleport`
  // ---------------------------------------------------------------------------

  async teleport(params: TeleportSessionParams): Promise<TeleportSessionResult> {
    const rawTarget = params.target?.trim();
    if (!rawTarget) {
      throw new Error("Teleport target session or team is required.");
    }
    const toHostRaw = params.toHost?.trim();
    if (!toHostRaw) {
      throw new Error("Destination host (`toHost`) is required.");
    }
    const toHost = this.isLocalHostAlias(toHostRaw) ? "local" : toHostRaw;
    this.requireHostReachable(toHost);

    const teams = this.host.getMergedTeams();
    const findTeam = (): Team | undefined =>
      teams.find(
        (t) =>
          t.id === rawTarget ||
          t.name.toLowerCase() === rawTarget.toLowerCase(),
      );

    if (params.targetKind === "team") {
      const team = findTeam();
      if (!team) {
        throw new Error(`Team "${rawTarget}" not found.`);
      }
      return this.teleportTeam(team, toHost, params);
    }

    const resolvedSession = this.host.findSession(rawTarget);
    if (params.targetKind === "session") {
      if (!resolvedSession) {
        throw new Error(`Session "${rawTarget}" not found.`);
      }
      const moved = await this.teleportSingleSession(
        resolvedSession.session,
        resolvedSession.remoteHost ?? this.host.hostAlias,
        toHost,
        params,
      );
      return {
        ok: true,
        kind: "session",
        targetName: resolvedSession.session.name,
        toHost,
        moved: [moved],
      };
    }

    if (resolvedSession) {
      const moved = await this.teleportSingleSession(
        resolvedSession.session,
        resolvedSession.remoteHost ?? this.host.hostAlias,
        toHost,
        params,
      );
      return {
        ok: true,
        kind: "session",
        targetName: resolvedSession.session.name,
        toHost,
        moved: [moved],
      };
    }

    const team = findTeam();
    if (team) {
      return this.teleportTeam(team, toHost, params);
    }

    throw new Error(`Session or team "${rawTarget}" not found.`);
  }

  private async teleportTeam(
    team: Team,
    toHost: string,
    params: TeleportSessionParams,
  ): Promise<TeleportSessionResult> {
    const mergedSessions = this.host.getMergedSessions();
    const members = mergedSessions.filter(
      (s) => s.teamId === team.id && s.kind !== "assistant" && s.kind !== "work",
    );
    if (members.length === 0) {
      throw new Error(`Team "${team.name}" has no persistent agent sessions to teleport.`);
    }

    const eligible = members.filter((s) => {
      const memberHost = this.canonicalHostAlias(s.host);
      const destHost = this.canonicalHostAlias(toHost);
      return memberHost !== destHost;
    });
    if (eligible.length === 0) {
      throw new Error(`All members of team "${team.name}" are already on host "${toHost}".`);
    }

    const moved: TeleportMemberResult[] = [];
    const failed: Array<{ sessionId: string; sessionName: string; error: string }> = [];

    for (const member of eligible) {
      const sourceHost = this.isLocalHostAlias(member.host) ? this.host.hostAlias : member.host;
      try {
        const res = await this.teleportSingleSession(member, sourceHost, toHost, params);
        moved.push(res);
      } catch (err) {
        failed.push({
          sessionId: member.id,
          sessionName: member.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      ok: failed.length === 0,
      kind: "team",
      targetName: team.name,
      toHost,
      moved,
      ...(failed.length > 0 ? { failed } : {}),
    };
  }

  private async teleportSingleSession(
    session: AgentSession,
    sourceHostRaw: string,
    targetHostRaw: string,
    params: TeleportSessionParams,
  ): Promise<TeleportMemberResult> {
    const sourceHost = this.isLocalHostAlias(sourceHostRaw) ? "local" : sourceHostRaw;
    const targetHost = this.isLocalHostAlias(targetHostRaw) ? "local" : targetHostRaw;

    if (this.canonicalHostAlias(sourceHost) === this.canonicalHostAlias(targetHost)) {
      throw new Error(`Session "${session.name}" is already on host "${targetHost}".`);
    }

    if (session.kind === "assistant" || session.kind === "work") {
      throw new Error(
        `Cannot teleport ${session.kind} session "${session.name}" (${session.id}). Only persistent agent sessions can be teleported.`,
      );
    }

    if (
      this.orchestratingSessions.has(session.id) ||
      this.inFlightMoves.has(session.id) ||
      session.pendingTeleportMove
    ) {
      throw new Error(
        `Teleport already in progress for session "${session.name}" (${session.id}). Wait for it to finish or reconcile.`,
      );
    }

    this.requireHostReachable(sourceHost);
    this.requireHostReachable(targetHost);

    this.orchestratingSessions.add(session.id);
    const moveId = `tp_${randomBytes(6).toString("hex")}`;
    const fromGeneration = session.teleport?.generation ?? 0;
    const nextGeneration = fromGeneration + 1;
    const startedAtMs = Date.now();
    const teleportDirection: AnalyticsTeleportDirection = this.isLocalHostAlias(sourceHost)
      ? "local_to_remote"
      : this.isLocalHostAlias(targetHost)
        ? "remote_to_local"
        : "remote_to_remote";

    recordAnalyticsEvent(
      {
        src: "daemon",
        type: "teleport.lifecycle",
        stage: "started",
        direction: teleportDirection,
        gitMode: params.gitMode,
        harness: session.harness,
        sessionId: session.id,
        teamId: session.teamId,
      },
      { hq2Home: this.host.hq2Home },
    );

    try {
      // Resolve sourceHome cleanly (local directly, or via zero-side-effect probe on remote source)
      let sourceHome: string;
      if (this.isLocalHostAlias(sourceHost)) {
        sourceHome = this.host.getHomeDir();
      } else {
        const srcProbe = await this.callHost<TeleportProbeResult>(
          sourceHost,
          "session.teleportProbe",
          {
            sessionId: session.id,
            harness: session.harness,
            sourceHome: "/",
            sourceCwd: session.cwd,
            gitMode: "none",
          } satisfies TeleportProbeParams,
          TELEPORT_CONTROL_TIMEOUT_MS,
        );
        sourceHome = srcProbe.targetHome;
      }

      // Phase 1 — Preflight probe on target host
      const targetHostConfig = !this.isLocalHostAlias(targetHost)
        ? this.host.getHostConfig(targetHost)
        : undefined;
      const probe = await this.callHost<TeleportProbeResult>(
        targetHost,
        "session.teleportProbe",
        {
          sessionId: session.id,
          harness: session.harness,
          harnessSessionId: session.harnessSessionId,
          sourceHome,
          sourceCwd: session.cwd,
          toCwd: params.toCwd,
          gitMode: params.gitMode ?? "patch",
          originUrl: session.repoOriginUrl,
          allowKnownRoundTrip: fromGeneration > 0,
          forceOverwrite: params.forceOverwrite,
          pathMappings: targetHostConfig?.pathMappings,
        } satisfies TeleportProbeParams,
        TELEPORT_CONTROL_TIMEOUT_MS,
      );
      if (!probe.ok) {
        throw new Error(probe.error ?? `Teleport preflight probe failed on "${targetHost}".`);
      }

      // Phase 2 & 3 — Fence, quiesce, and export bundle on source host
      const bundle = await this.callHost<TeleportExportBundle>(
        sourceHost,
        "session.teleportExport",
        {
          sessionId: session.id,
          moveId,
          targetHost,
          targetHome: probe.targetHome,
          targetCwd: probe.targetCwd,
          fromGeneration,
          nextGeneration,
          gitMode: params.gitMode,
          interruptIfBusy: params.interruptIfBusy,
          syncMemory: params.syncMemory ?? true,
          allowContextHandoffFallback: params.allowContextHandoffFallback,
          forceDetach: params.forceDetach,
        } satisfies TeleportExportParams,
        TELEPORT_RPC_TIMEOUT_MS,
      );

      // Phase 4 — Stage, materialize, and commit on target host
      let importRes: TeleportImportResult;
      try {
        importRes = await this.callHost<TeleportImportResult>(
          targetHost,
          "session.teleportImport",
          {
            bundle,
            forceOverwrite: params.forceOverwrite,
          } satisfies TeleportImportParams,
          TELEPORT_RPC_TIMEOUT_MS,
        );
      } catch (importErr) {
        await this.tryReconcileAfterImportFailure(
          sourceHost,
          targetHost,
          session.id,
          moveId,
          fromGeneration,
          nextGeneration,
          importErr instanceof Error ? importErr.message : String(importErr),
        );
        throw importErr;
      }

      // Phase 5 — Finalize retirement on source host and drain outbox to target
      const finRes = await this.callHost<TeleportFinalizeResult>(
        sourceHost,
        "session.teleportFinalize",
        {
          sessionId: session.id,
          moveId,
          action: "commit",
          expectedGeneration: nextGeneration,
        } satisfies TeleportFinalizeParams,
        TELEPORT_CONTROL_TIMEOUT_MS,
      );

      await this.deliverOutboxLoop(
        sourceHost,
        targetHost,
        session.id,
        moveId,
        nextGeneration,
        finRes.outbox,
      );

      if (!this.isLocalHostAlias(sourceHost)) {
        await this.host.refreshRemoteSnapshot(sourceHost);
      }
      if (!this.isLocalHostAlias(targetHost)) {
        await this.host.refreshRemoteSnapshot(targetHost);
      }
      this.host.broadcastSnapshot();

      recordAnalyticsEvent(
        {
          src: "daemon",
          type: "teleport.lifecycle",
          stage: "completed",
          direction: teleportDirection,
          gitMode: bundle.gitMode,
          resumeMode: bundle.resumeMode,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          harness: session.harness,
          sessionId: session.id,
          teamId: session.teamId,
        },
        { hq2Home: this.host.hq2Home },
      );

      return {
        sessionId: session.id,
        sessionName: session.name,
        harness: session.harness,
        fromHost: sourceHost,
        toHost: targetHost,
        fromCwd: bundle.sourceCwd,
        toCwd: importRes.targetCwd,
        branch: importRes.branch ?? bundle.gitPayload.branch,
        headSha: importRes.headSha ?? bundle.gitPayload.headSha,
        gitMode: bundle.gitMode,
        resumeMode: bundle.resumeMode,
        generation: nextGeneration,
        moveId,
        session: importRes.session,
      };
    } catch (err) {
      recordAnalyticsEvent(
        {
          src: "daemon",
          type: "teleport.lifecycle",
          stage: "failed",
          direction: teleportDirection,
          gitMode: params.gitMode,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          harness: session.harness,
          sessionId: session.id,
          teamId: session.teamId,
        },
        { hq2Home: this.host.hq2Home },
      );
      throw err;
    } finally {
      this.orchestratingSessions.delete(session.id);
    }
  }

  private async tryReconcileAfterImportFailure(
    sourceHost: string,
    targetHost: string,
    sessionId: string,
    moveId: string,
    fromGeneration: number,
    expectedGeneration: number,
    reason: string,
  ): Promise<"committed" | "aborted" | "pending"> {
    try {
      const rec = await this.callHost<TeleportReconcileResult>(
        targetHost,
        "session.teleportReconcile",
        {
          sessionId,
          moveId,
          expectedGeneration,
        } satisfies TeleportReconcileParams,
        TELEPORT_CONTROL_TIMEOUT_MS,
      );
      if (rec.owned) {
        const finRes = await this.callHost<TeleportFinalizeResult>(
          sourceHost,
          "session.teleportFinalize",
          {
            sessionId,
            moveId,
            action: "commit",
            expectedGeneration,
          } satisfies TeleportFinalizeParams,
          TELEPORT_CONTROL_TIMEOUT_MS,
        );
        await this.deliverOutboxLoop(
          sourceHost,
          targetHost,
          sessionId,
          moveId,
          expectedGeneration,
          finRes.outbox,
        );
        if (!this.isLocalHostAlias(sourceHost)) {
          await this.host.refreshRemoteSnapshot(sourceHost);
        }
        if (!this.isLocalHostAlias(targetHost)) {
          await this.host.refreshRemoteSnapshot(targetHost);
        }
        this.host.broadcastSnapshot();
        return "committed";
      }
      if (rec.phase !== "importing") {
        await this.callHost<TeleportFinalizeResult>(
          sourceHost,
          "session.teleportFinalize",
          {
            sessionId,
            moveId,
            action: "abort",
            expectedGeneration,
            reason,
          } satisfies TeleportFinalizeParams,
          TELEPORT_CONTROL_TIMEOUT_MS,
        );
        if (rec.outbox && rec.outbox.length > 0) {
          await this.deliverOutboxLoop(
            targetHost,
            sourceHost,
            sessionId,
            moveId,
            fromGeneration,
            rec.outbox,
          );
        }
        if (!this.isLocalHostAlias(sourceHost)) {
          await this.host.refreshRemoteSnapshot(sourceHost);
        }
        if (!this.isLocalHostAlias(targetHost)) {
          await this.host.refreshRemoteSnapshot(targetHost);
        }
        this.host.broadcastSnapshot();
        return "aborted";
      }
      return "pending";
    } catch {
      this.host.log(
        "warn",
        `[teleport] Target "${targetHost}" unreachable after import failure for ${sessionId} (${moveId}); keeping source fenced until reconnect.`,
      );
      return "pending";
    }
  }

  // ---------------------------------------------------------------------------
  // Target Preflight: `session.teleportProbe`
  // ---------------------------------------------------------------------------

  async handleTeleportProbe(params: TeleportProbeParams): Promise<TeleportProbeResult> {
    const targetHome = this.host.getHomeDir();
    const targetCwd = resolveTargetCwd({
      sourceCwd: params.sourceCwd,
      sourceHome: params.sourceHome,
      targetHome,
      toCwd: params.toCwd,
      pathMappings: params.pathMappings,
    });

    let probes = this.host.getCachedProbes();
    if (probes.length === 0) {
      probes = await this.host.refreshProbes().catch(() => []);
    }
    const probeEntry = probes.find((p) => p.id === params.harness);
    const hasAdapter = Boolean(this.host.getHarnessAdapter(params.harness));
    const harnessAvailable = probeEntry ? probeEntry.available : hasAdapter;

    const collision = probeHarnessTeleportCollision({
      harness: params.harness,
      harnessSessionId: params.harnessSessionId,
      targetHome,
      targetCwd,
    });

    const existingMove = this.host.getState().teleportMoves?.[params.sessionId];
    const orphanStagedByTeleport = Boolean(
      existingMove &&
        existingMove.phase === "importing" &&
        existingMove.stagedByTeleport === true &&
        !this.inFlightMoves.has(params.sessionId),
    );

    const allowRoundTrip =
      Boolean(params.allowKnownRoundTrip) ||
      hasTeleportBackup(this.host.hq2Home, params.sessionId) ||
      orphanStagedByTeleport;

    if (!harnessAvailable) {
      return {
        ok: false,
        targetHome,
        targetCwd,
        harnessAvailable: false,
        collides: collision.collides,
        existingTranscriptPath: collision.existingPath,
        error: `Harness "${params.harness}" is not installed or available on host "${this.host.hostAlias}".`,
      };
    }

    if (collision.collides && !allowRoundTrip && !params.forceOverwrite) {
      return {
        ok: false,
        targetHome,
        targetCwd,
        harnessAvailable: true,
        collides: true,
        existingTranscriptPath: collision.existingPath,
        error:
          collision.reason ??
          `Unrelated existing ${params.harness} transcript found at ${collision.existingPath}. Pass forceOverwrite: true to overwrite.`,
      };
    }

    return {
      ok: true,
      targetHome,
      targetCwd,
      harnessAvailable: true,
      collides: collision.collides,
      existingTranscriptPath: collision.existingPath,
    };
  }

  // ---------------------------------------------------------------------------
  // Source Quiesce, Fence & Export: `session.teleportExport`
  // ---------------------------------------------------------------------------

  async handleTeleportExport(params: TeleportExportParams): Promise<TeleportExportBundle> {
    const state = this.host.getState();
    const session = state.sessions.find((s) => s.id === params.sessionId);
    if (!session) {
      throw new Error(`Session "${params.sessionId}" not found on host "${this.host.hostAlias}".`);
    }

    // 1. Concurrent move guard
    const existingInFlight = this.inFlightMoves.get(session.id);
    if (existingInFlight && existingInFlight !== params.moveId) {
      throw new Error(
        `Teleport already in progress for session "${session.name}" (moveId=${existingInFlight}).`,
      );
    }
    if (session.pendingTeleportMove && session.pendingTeleportMove.moveId !== params.moveId) {
      throw new Error(
        `Session "${session.name}" already has an unresolved teleport move (${session.pendingTeleportMove.moveId}, phase=${session.pendingTeleportMove.phase}).`,
      );
    }

    // 2. Session kind guard
    if (session.kind === "assistant" || session.kind === "work") {
      throw new Error(
        `Cannot teleport ${session.kind} session "${session.name}". Only persistent agent sessions can be teleported.`,
      );
    }

    // 3. Active ephemeral helper guard (standalone personal helpers only;
    //    team helpers belong to the team and survive individual teammate teleports).
    const openHelpers = state.sessions.filter(
      (s) =>
        s.kind === "work" &&
        !s.teamId &&
        s.work &&
        s.work.ownerSessionId === session.id &&
        s.work.state !== "done",
    );
    if (openHelpers.length > 0) {
      const names = openHelpers
        .map((h) => `${h.work!.workId} ("${h.work!.title}", ${h.work!.state})`)
        .join(", ");
      throw new Error(
        `Cannot teleport "${session.name}": active ephemeral helper(s) still open: ${names}. Finish or stop them before teleporting.`,
      );
    }

    // 4. Pending interaction / approval guard
    if (
      this.host.protocolManager.getPendingInteractions(session.id).length > 0 ||
      this.host.protocolManager.hasPendingPermission(session.id) ||
      this.host.hasPendingNotificationAuth(session.id) ||
      session.status === "waiting_for_input"
    ) {
      throw new Error(
        `Cannot teleport "${session.name}": unresolved pending permission/interaction request(s). Answer or deny them before teleporting.`,
      );
    }

    // 5. Attached terminal guard
    if (session.attachedClients > 0 && !params.forceDetach) {
      throw new Error(
        `Cannot teleport "${session.name}": ${session.attachedClients} terminal client(s) currently attached. Detach first or pass forceDetach: true.`,
      );
    }

    // Persist durable move fence & outbox BEFORE quiescing/exporting — from this point forward,
    // ALL incoming messages & wakeups go strictly into `moveRecord.outbox`!
    const now = new Date().toISOString();
    const previousDesiredState = session.desiredState;
    this.inFlightMoves.set(session.id, params.moveId);
    this.savedDesiredStates.set(session.id, previousDesiredState);

    const moveRecord: TeleportMoveRecord = {
      moveId: params.moveId,
      sessionId: session.id,
      sessionName: session.name,
      sourceHost: this.host.hostAlias,
      targetHost: params.targetHost,
      fromGeneration: params.fromGeneration,
      toGeneration: params.nextGeneration,
      phase: "preparing",
      targetCwd: params.targetCwd,
      gitMode: params.gitMode,
      startedAt: now,
      updatedAt: now,
      outbox: [],
    };
    state.teleportMoves = { ...(state.teleportMoves ?? {}), [session.id]: moveRecord };
    session.pendingTeleportMove = {
      moveId: params.moveId,
      targetHost: params.targetHost,
      nextGeneration: params.nextGeneration,
      phase: "preparing",
    };
    this.host.saveState();
    this.host.broadcast({
      type: "session.updated",
      session: this.host.enrichSession(session),
    });
    this.host.broadcastSnapshot();

    try {
      const isBusy = () =>
        session.status === "working" || this.host.protocolManager.isBusy(session.id);

      if (isBusy()) {
        if (params.interruptIfBusy) {
          await this.host.interruptSession(session.id);
          const deadline = Date.now() + INTERRUPT_WAIT_TIMEOUT_MS;
          while (isBusy() && Date.now() < deadline) {
            await delay(40);
          }
        } else {
          const waitTimeout = params.busyWaitTimeoutMs ?? DEFAULT_BUSY_WAIT_TIMEOUT_MS;
          const deadline = Date.now() + waitTimeout;
          while (isBusy() && Date.now() < deadline) {
            await delay(50);
          }
          if (isBusy()) {
            throw new Error(
              `Timed out waiting for active turn on "${session.name}" to finish. Retry with interruptIfBusy: true (--interrupt).`,
            );
          }
        }
      }

      const currentStatus: string = session.status;
      if (
        this.host.protocolManager.getPendingInteractions(session.id).length > 0 ||
        this.host.protocolManager.hasPendingPermission(session.id) ||
        this.host.hasPendingNotificationAuth(session.id) ||
        currentStatus === "waiting_for_input"
      ) {
        throw new Error(
          `Cannot teleport "${session.name}": pending permission/interaction request appeared while quiescing.`,
        );
      }

      this.host.clearFlushTimer(session.id);
      this.host.revokeMcpToken?.(session.id);
      await this.host.protocolManager.stopSession(session.id, { forAttach: true });
      if (session.tmuxSession && (await this.host.tmux.hasSession(session.tmuxSession))) {
        await this.host.tmux.killSession(session.tmuxSession);
      }
      session.attachedClients = 0;

      this.host.syncClaudeControlModel(session);
      this.host.protocolManager.syncFromDisk(session, 160);

      const gitInspection = await inspectGitWorkspace(session.cwd);
      const effectiveGitMode: TeleportGitMode =
        params.gitMode ??
        (!gitInspection.isGitRepo ? "none" : gitInspection.isDirty ? "patch" : "branch");
      const gitPayload = await exportGitWorkspace({
        cwd: session.cwd,
        gitMode: effectiveGitMode,
        sessionName: session.name,
        sessionId: session.id,
      });

      const streamItemsJsonl = readStreamItemsFile(this.host.hq2Home, session.id);

      const harnessExport = await exportHarnessTeleportState(
        {
          session,
          homeDir: this.host.getHomeDir(),
          syncMemory: params.syncMemory ?? true,
        },
        this.host.getHarnessAdapter(session.harness),
      );

      let resumeMode: TeleportResumeMode;
      let harnessArchiveTarGzBase64: string | undefined;
      let harnessFormatVersion: number | undefined;
      let handoffPrompt: string | undefined;

      if (harnessExport.kind === "archive") {
        resumeMode = "native";
        harnessArchiveTarGzBase64 = harnessExport.archiveTarGz.toString("base64");
        harnessFormatVersion = harnessExport.formatVersion;
      } else {
        if (!params.allowContextHandoffFallback) {
          throw new Error(
            `Cannot natively teleport ${session.harness} session "${session.name}": ${harnessExport.reason} Pass --handoff (allowContextHandoffFallback: true) to migrate with a structured context-handoff prompt instead.`,
          );
        }
        resumeMode = "context-handoff";
        handoffPrompt = buildContextHandoffPrompt(streamItemsJsonl, session, {
          sourceHost: this.host.hostAlias,
          targetHost: params.targetHost,
          sourceCwd: session.cwd,
          targetCwd: params.targetCwd,
          branch: gitPayload.branch ?? session.branch,
          reason: harnessExport.reason,
        });
      }

      // Snapshot pre-move queued prompts (any prompts arriving after `preparing` are in `moveRecord.outbox`!)
      const queuedMessages: PersistedQueuedPrompt[] = this.host.protocolManager
        .getQueueSnapshot(session.id)
        .map((q) => ({
          text: q.text,
          ...(q.source ? { source: q.source } : {}),
          preserveAcrossRestart: true,
        }));

      // Carry delivered IDs + Board keys of already-queued wakeups in the bundle so target
      // deduplicates independent observations of the same Board message across hosts/round trips!
      const bundleDeliveredIds = new Set(this.getDeliveredIds(session.id));
      for (const w of session.queuedWakeups) {
        bundleDeliveredIds.add(wakeupOutboxKey(w));
      }

      const team = session.teamId
        ? state.teams.find((t) => t.id === session.teamId)
        : undefined;

      // Advance durable fence to `exported` while preserving any outbox items accumulated during preparing
      const exportedAt = new Date().toISOString();
      moveRecord.phase = "exported";
      moveRecord.gitMode = effectiveGitMode;
      moveRecord.updatedAt = exportedAt;
      state.teleportMoves = { ...(state.teleportMoves ?? {}), [session.id]: moveRecord };
      session.pendingTeleportMove = {
        moveId: params.moveId,
        targetHost: params.targetHost,
        nextGeneration: params.nextGeneration,
        phase: "exported",
      };
      this.host.saveState();
      this.host.broadcast({
        type: "session.updated",
        session: this.host.enrichSession(session),
      });

      const sessionClone: AgentSession = {
        ...session,
        pendingTeleportMove: undefined,
        queuedWakeups: [...session.queuedWakeups],
        settings: { ...session.settings },
      };

      return {
        moveId: params.moveId,
        fromHost: this.host.hostAlias,
        toHost: params.targetHost,
        fromGeneration: params.fromGeneration,
        nextGeneration: params.nextGeneration,
        sourceHome: this.host.getHomeDir(),
        sourceCwd: session.cwd,
        targetCwd: params.targetCwd,
        session: sessionClone,
        ...(team ? { team: { ...team } } : {}),
        queuedMessages,
        streamItemsJsonl,
        gitMode: effectiveGitMode,
        gitPayload,
        resumeMode,
        ...(harnessArchiveTarGzBase64 ? { harnessArchiveTarGzBase64 } : {}),
        ...(harnessFormatVersion !== undefined ? { harnessFormatVersion } : {}),
        ...(handoffPrompt ? { handoffPrompt } : {}),
        hasPriorBackup: hasTeleportBackup(this.host.hq2Home, session.id),
        syncMemory: params.syncMemory ?? true,
        ...(bundleDeliveredIds.size > 0 ? { deliveredOutboxIds: [...bundleDeliveredIds] } : {}),
      };
    } catch (err) {
      // Export failed before handoff: unwind fence, drain any outbox back into source, restore desiredState!
      this.clearLocalFence(session.id, params.moveId, previousDesiredState);
      throw err;
    } finally {
      this.inFlightMoves.delete(session.id);
    }
  }

  // ---------------------------------------------------------------------------
  // Target Stage, Materialize & Commit: `session.teleportImport`
  // ---------------------------------------------------------------------------

  async handleTeleportImport(params: TeleportImportParams): Promise<TeleportImportResult> {
    const { bundle } = params;
    const state = this.host.getState();
    const sessionId = bundle.session.id;

    // Idempotent retry if this exact move already committed on target
    const existing = state.sessions.find((s) => s.id === sessionId);
    if (
      existing &&
      (existing.teleport?.generation ?? 0) >= bundle.nextGeneration &&
      existing.teleport?.moveId === bundle.moveId
    ) {
      return {
        ok: true,
        session: this.host.enrichSession(existing),
        targetCwd: existing.cwd,
        branch: existing.branch,
        headSha: bundle.gitPayload.headSha,
      };
    }

    if (this.inFlightMoves.has(sessionId)) {
      throw new Error(
        `Teleport import already in progress for session "${sessionId}" on host "${this.host.hostAlias}".`,
      );
    }

    this.inFlightMoves.set(sessionId, bundle.moveId);
    const now = new Date().toISOString();
    const priorMoveRec = state.teleportMoves?.[sessionId];
    const priorOrphanStaged = Boolean(
      priorMoveRec &&
        priorMoveRec.phase === "importing" &&
        priorMoveRec.stagedByTeleport === true,
    );
    const moveRecord: TeleportMoveRecord = {
      moveId: bundle.moveId,
      sessionId,
      sessionName: bundle.session.name,
      sourceHost: bundle.fromHost,
      targetHost: this.host.hostAlias,
      fromGeneration: bundle.fromGeneration,
      toGeneration: bundle.nextGeneration,
      phase: "importing",
      targetCwd: bundle.targetCwd,
      gitMode: bundle.gitMode,
      startedAt: now,
      updatedAt: now,
      outbox: [],
    };
    state.teleportMoves = { ...(state.teleportMoves ?? {}), [sessionId]: moveRecord };
    this.host.saveState();

    let finalTargetCwd = bundle.targetCwd;
    let stagedByTeleport = false;
    let harnessImported = false;

    try {
      // 1. Materialize Git workspace (or ensure target directory exists when gitMode === "none")
      let finalRepoRoot: string | undefined = bundle.session.repoRoot;
      let finalBranch: string | undefined = bundle.gitPayload.branch ?? bundle.session.branch;
      let finalHeadSha: string | undefined = bundle.gitPayload.headSha;
      let autoCloned: boolean | undefined;
      let appliedPatch: boolean | undefined;
      let extractedUntrackedCount: number | undefined;

      if (bundle.gitMode !== "none") {
        const gitRes = await materializeGitWorkspace({
          targetCwd: bundle.targetCwd,
          payload: bundle.gitPayload,
          allowAutoClone: true,
        });
        if (!gitRes.ok) {
          throw new Error(
            gitRes.error ?? `Failed to materialize Git workspace at "${bundle.targetCwd}".`,
          );
        }
        finalTargetCwd = gitRes.targetCwd;
        finalRepoRoot = gitRes.repoRoot ?? finalTargetCwd;
        finalBranch = gitRes.branch ?? finalBranch;
        finalHeadSha = gitRes.headSha ?? finalHeadSha;
        autoCloned = gitRes.autoCloned;
        appliedPatch = gitRes.appliedPatch;
        extractedUntrackedCount = gitRes.extractedUntrackedCount;
      } else {
        mkdirSync(finalTargetCwd, { recursive: true });
      }

      // 2. Import native harness transcript archive (if native mode)
      if (bundle.resumeMode === "native" && bundle.harnessArchiveTarGzBase64) {
        const preCollision = probeHarnessTeleportCollision({
          harness: bundle.session.harness,
          harnessSessionId: bundle.session.harnessSessionId,
          targetHome: this.host.getHomeDir(),
          targetCwd: finalTargetCwd,
        });
        stagedByTeleport = !preCollision.collides || priorOrphanStaged;
        moveRecord.stagedByTeleport = stagedByTeleport;
        moveRecord.targetCwd = finalTargetCwd;
        moveRecord.updatedAt = new Date().toISOString();
        state.teleportMoves = { ...(state.teleportMoves ?? {}), [sessionId]: moveRecord };
        this.host.saveState();

        const allowKnownRoundTrip =
          (bundle.session.teleport?.generation ?? 0) > 0 ||
          Boolean(bundle.hasPriorBackup) ||
          hasTeleportBackup(this.host.hq2Home, sessionId) ||
          priorOrphanStaged;
        await importHarnessTeleportState(
          {
            session: bundle.session,
            archiveTarGz: Buffer.from(bundle.harnessArchiveTarGzBase64, "base64"),
            sourceHome: bundle.sourceHome,
            sourceCwd: bundle.sourceCwd,
            targetHome: this.host.getHomeDir(),
            targetCwd: finalTargetCwd,
            forceOverwrite: params.forceOverwrite,
            allowKnownRoundTrip,
          },
          this.host.getHarnessAdapter(bundle.session.harness),
        );
        harnessImported = true;

        if (stagedByTeleport) {
          const postProbe = probeHarnessTeleportCollision({
            harness: bundle.session.harness,
            harnessSessionId: bundle.session.harnessSessionId,
            targetHome: this.host.getHomeDir(),
            targetCwd: finalTargetCwd,
          });
          if (postProbe.existingPath) {
            moveRecord.stagedTranscriptPath = postProbe.existingPath;
            state.teleportMoves = { ...(state.teleportMoves ?? {}), [sessionId]: moveRecord };
            this.host.saveState();
          }
        }
      }

      // Fault injection hook (after staging/import, right before durable commit)
      if (this.onBeforeImportCommit) {
        await this.onBeforeImportCommit(bundle);
      }

      // 3. Upsert Team metadata on target if session belongs to a team
      if (bundle.team && !state.teams.some((t) => t.id === bundle.team!.id)) {
        state.teams.push({ ...bundle.team });
      }

      // 4. Write hq2 conversation stream and append teleport notice
      writeStreamItemsFile(this.host.hq2Home, sessionId, bundle.streamItemsJsonl);
      invalidateProtocolStreamCache(this.host.protocolManager, sessionId);
      const branchLabel = finalBranch ? ` · ${finalBranch}` : "";
      const noticeText = `── Teleported ${bundle.fromHost} → ${bundle.toHost} (${finalTargetCwd}${branchLabel} · ${bundle.resumeMode}) ──`;
      this.host.protocolManager.appendNotice(sessionId, noticeText);

      // 5. Carry over delivered outbox & Board message IDs on target for cross-generation dedupe
      const carriedIds = new Set(bundle.deliveredOutboxIds ?? []);
      for (const w of bundle.session.queuedWakeups ?? []) {
        carriedIds.add(wakeupOutboxKey(w));
      }
      if (carriedIds.size > 0) {
        this.recordDeliveredIds(sessionId, [...carriedIds]);
      }

      // 6. Upsert AgentSession on target with incremented generation (ATOMIC COMMIT POINT)
      const committedAt = new Date().toISOString();
      const importedSession: AgentSession = {
        ...bundle.session,
        host: this.host.hostAlias,
        cwd: finalTargetCwd,
        repoRoot: finalRepoRoot,
        repoOriginUrl: bundle.gitPayload.originUrl ?? bundle.session.repoOriginUrl,
        branch: finalBranch,
        harnessSessionId:
          bundle.resumeMode === "native" ? bundle.session.harnessSessionId : undefined,
        harnessSessionPersisted:
          bundle.resumeMode === "native" ? Boolean(bundle.session.harnessSessionId) : false,
        runtimeMode: this.host.supportsProtocol(bundle.session.harness)
          ? "protocol"
          : (bundle.session.runtimeMode ?? "interactive"),
        desiredState: bundle.session.desiredState,
        status: bundle.session.desiredState === "running" ? "completed" : "stopped",
        statusDetail: undefined,
        attachedClients: 0,
        activeBoardThreadId: undefined,
        activeBoardThreadIds: undefined,
        activeBoardChannel: undefined,
        pendingTeleportMove: undefined,
        queuedWakeups: [...(bundle.session.queuedWakeups ?? [])],
        settings: { ...bundle.session.settings },
        teleport: {
          fromHost: bundle.fromHost,
          fromCwd: bundle.sourceCwd,
          teleportedAt: committedAt,
          generation: bundle.nextGeneration,
          moveId: bundle.moveId,
          resumeMode: bundle.resumeMode,
        },
        lastActivityAt: committedAt,
        lastMessageAt: committedAt,
      };

      const existingIdx = state.sessions.findIndex((s) => s.id === sessionId);
      if (existingIdx >= 0) {
        state.sessions[existingIdx] = importedSession;
      } else {
        state.sessions.push(importedSession);
      }

      // Restore carried-over queued prompts (plus handoff prompt if context-handoff mode)
      const queuedPrompts: Parameters<ProtocolSessionManager["restoreQueue"]>[1] = [];
      if (bundle.resumeMode === "context-handoff" && bundle.handoffPrompt) {
        queuedPrompts.push({
          text: bundle.handoffPrompt,
          source: { kind: "system", label: "teleport-handoff" },
          preserveAcrossRestart: true,
        });
      }
      for (const q of bundle.queuedMessages ?? []) {
        if (q.text && q.text.trim().length > 0) {
          queuedPrompts.push({
            text: q.text,
            ...(q.source ? { source: q.source } : {}),
            preserveAcrossRestart: true,
          });
        }
      }
      if (queuedPrompts.length > 0 && this.host.supportsProtocol(importedSession.harness)) {
        this.host.protocolManager.restoreQueue(importedSession, queuedPrompts);
        importedSession.queuedMessagesCount = queuedPrompts.length;
      } else {
        importedSession.queuedMessagesCount = 0;
      }

      // Apply any outbox entries that arrived directly on target during `phase: "importing"`
      const targetImportingOutbox = [...(moveRecord.outbox ?? [])];
      this.deleteMoveRecord(sessionId);
      if (targetImportingOutbox.length > 0) {
        this.applyOutboxEntriesToOwnedSession(importedSession, targetImportingOutbox);
      }

      this.host.saveState();
      this.host.broadcast({
        type: "session.updated",
        session: this.host.enrichSession(importedSession),
      });
      this.host.broadcastSnapshot();

      if (
        importedSession.desiredState === "running" &&
        importedSession.queuedWakeups.length > 0
      ) {
        this.host.scheduleWakeupFlush(importedSession.id);
      }

      this.host.log(
        "info",
        `[teleport] Committed ${importedSession.name} (${sessionId}) gen=${bundle.nextGeneration} from ${bundle.fromHost} at ${finalTargetCwd} (${bundle.resumeMode})`,
      );

      return {
        ok: true,
        session: this.host.enrichSession(importedSession),
        targetCwd: finalTargetCwd,
        branch: finalBranch,
        headSha: finalHeadSha,
        autoCloned,
        appliedPatch,
        extractedUntrackedCount,
      };
    } catch (err) {
      let leftStagedOnDisk = false;
      if (stagedByTeleport && harnessImported) {
        cleanupStagedHarnessTranscript({
          harness: bundle.session.harness,
          harnessSessionId: bundle.session.harnessSessionId,
          targetHome: this.host.getHomeDir(),
          targetCwd: finalTargetCwd,
          stagedTranscriptPath: moveRecord.stagedTranscriptPath,
        });
        try {
          leftStagedOnDisk = probeHarnessTeleportCollision({
            harness: bundle.session.harness,
            harnessSessionId: bundle.session.harnessSessionId,
            targetHome: this.host.getHomeDir(),
            targetCwd: finalTargetCwd,
          }).collides;
        } catch {
          leftStagedOnDisk = false;
        }
      }

      const hasTargetOutbox = (moveRecord.outbox?.length ?? 0) > 0;
      if (state.teleportMoves?.[sessionId]?.moveId === bundle.moveId) {
        if (hasTargetOutbox) {
          // Preserve accepted target-side inputs in a durable `aborted` outbox so the
          // coordinator or reconnect reconciliation delivers them back to `sourceHost`!
          moveRecord.phase = "aborted";
          moveRecord.updatedAt = new Date().toISOString();
          state.teleportMoves = { ...(state.teleportMoves ?? {}), [sessionId]: moveRecord };
          this.host.saveState();
        } else if (!leftStagedOnDisk) {
          const nextMoves = { ...state.teleportMoves };
          delete nextMoves[sessionId];
          state.teleportMoves = Object.keys(nextMoves).length > 0 ? nextMoves : undefined;
          this.host.saveState();
        }
      }
      throw err;
    } finally {
      this.inFlightMoves.delete(sessionId);
    }
  }

  // ---------------------------------------------------------------------------
  // Source Finalization (Commit Retirement or Clean Abort): `session.teleportFinalize`
  // ---------------------------------------------------------------------------

  async handleTeleportFinalize(params: TeleportFinalizeParams): Promise<TeleportFinalizeResult> {
    const state = this.host.getState();
    const session = state.sessions.find((s) => s.id === params.sessionId);

    if (params.action === "commit") {
      if (!session) {
        const existingMove = state.teleportMoves?.[params.sessionId];
        this.inFlightMoves.delete(params.sessionId);
        this.savedDesiredStates.delete(params.sessionId);
        if (existingMove) {
          if (existingMove.moveId !== params.moveId) {
            throw new Error(
              `Refusing to finalize commit for "${params.sessionId}": moveId mismatch (expected ${existingMove.moveId}, got ${params.moveId}).`,
            );
          }
          if (
            params.expectedGeneration !== undefined &&
            existingMove.toGeneration !== params.expectedGeneration
          ) {
            throw new Error(
              `Refusing to finalize commit for "${params.sessionId}": generation mismatch (expected ${existingMove.toGeneration}, got ${params.expectedGeneration}).`,
            );
          }
          if ((existingMove.outbox?.length ?? 0) > 0) {
            return {
              ok: true,
              action: "commit",
              alreadyFinalized: true,
              outbox: [...existingMove.outbox!],
            };
          }
          this.deleteMoveRecord(params.sessionId);
          this.host.saveState();
        }
        return { ok: true, action: "commit", alreadyFinalized: true, outbox: [] };
      }

      // Guard: never retire a live session unless pendingTeleportMove matches moveId & expectedGeneration!
      if (!session.pendingTeleportMove) {
        throw new Error(
          `Refusing to finalize commit for live session "${session.name}" (${session.id}): no pending teleport move is active.`,
        );
      }
      if (session.pendingTeleportMove.moveId !== params.moveId) {
        throw new Error(
          `Refusing to finalize commit for session "${session.name}" (${session.id}): moveId mismatch (expected ${session.pendingTeleportMove.moveId}, got ${params.moveId}).`,
        );
      }
      if (
        params.expectedGeneration !== undefined &&
        session.pendingTeleportMove.nextGeneration !== params.expectedGeneration
      ) {
        throw new Error(
          `Refusing to finalize commit for session "${session.name}" (${session.id}): generation mismatch (expected ${session.pendingTeleportMove.nextGeneration}, got ${params.expectedGeneration}).`,
        );
      }

      const streamJsonl = readStreamItemsFile(this.host.hq2Home, session.id);
      const backupPath = writeTeleportBackup(this.host.hq2Home, session, streamJsonl);

      // Run async teardown WHILE `state.teleportMoves[session.id]` REMAINS ACTIVE so any
      // message/wakeup arriving during `stopSession` / `tmux.hasSession` / `tmux.killSession`
      // is captured directly in `moveRec.outbox`!
      this.host.clearFlushTimer(session.id);
      this.host.revokeMcpToken?.(session.id);
      await this.host.protocolManager.stopSession(session.id, { clearQueue: true });
      if (session.tmuxSession && (await this.host.tmux.hasSession(session.tmuxSession))) {
        await this.host.tmux.killSession(session.tmuxSession);
      }

      // Synchronously (ZERO awaits below) retire session & snapshot final durable outbox!
      const currentIdx = state.sessions.findIndex((s) => s.id === params.sessionId);
      if (currentIdx >= 0) {
        state.sessions.splice(currentIdx, 1);
      }
      this.inFlightMoves.delete(session.id);
      this.savedDesiredStates.delete(session.id);

      const currentMoveRec = state.teleportMoves?.[session.id];
      const outbox = [...(currentMoveRec?.outbox ?? [])];

      if (outbox.length > 0) {
        const now = new Date().toISOString();
        const persistedRecord: TeleportMoveRecord = {
          ...(currentMoveRec ?? {
            moveId: params.moveId,
            sessionId: session.id,
            sessionName: session.name,
            sourceHost: this.host.hostAlias,
            targetHost: session.pendingTeleportMove.targetHost,
            fromGeneration: session.teleport?.generation ?? 0,
            toGeneration: session.pendingTeleportMove.nextGeneration,
            startedAt: now,
          }),
          phase: "committed",
          updatedAt: now,
          outbox,
        };
        state.teleportMoves = { ...(state.teleportMoves ?? {}), [session.id]: persistedRecord };
      } else {
        this.deleteMoveRecord(session.id);
      }

      this.host.saveState();
      this.host.broadcast({ type: "session.removed", sessionId: session.id });
      this.host.broadcastSnapshot();
      this.host.log(
        "info",
        `[teleport] Retired source session ${session.name} (${session.id}) moveId=${params.moveId}${outbox.length > 0 ? ` (outbox=${outbox.length})` : ""}`,
      );
      return {
        ok: true,
        action: "commit",
        outbox,
        ...(backupPath ? { backupPath } : {}),
      };
    }

    // action === "abort"
    if (session) {
      if (!session.pendingTeleportMove) {
        throw new Error(
          `Refusing to abort teleport for live session "${session.name}" (${session.id}): no pending teleport move is active.`,
        );
      }
      if (session.pendingTeleportMove.moveId !== params.moveId) {
        throw new Error(
          `Refusing to abort teleport for session "${session.name}" (${session.id}): moveId mismatch (expected ${session.pendingTeleportMove.moveId}, got ${params.moveId}).`,
        );
      }
      if (
        params.expectedGeneration !== undefined &&
        session.pendingTeleportMove.nextGeneration !== params.expectedGeneration
      ) {
        throw new Error(
          `Refusing to abort teleport for session "${session.name}" (${session.id}): generation mismatch (expected ${session.pendingTeleportMove.nextGeneration}, got ${params.expectedGeneration}).`,
        );
      }
    }
    const restoreDesired = this.savedDesiredStates.get(params.sessionId);
    this.clearLocalFence(params.sessionId, params.moveId, restoreDesired);
    this.host.log(
      "warn",
      `[teleport] Aborted teleport move ${params.moveId} for ${params.sessionId}${params.reason ? `: ${params.reason}` : ""}`,
    );
    return { ok: true, action: "abort" };
  }

  // ---------------------------------------------------------------------------
  // Durable Outbox RPCs: List, Deliver & Ack
  // ---------------------------------------------------------------------------

  handleTeleportListPendingMoves(): TeleportMoveRecord[] {
    const moves = this.host.getState().teleportMoves ?? {};
    return Object.values(moves).map((m) => ({
      ...m,
      ...(m.outbox ? { outbox: [...m.outbox] } : {}),
    }));
  }

  private applyOutboxEntriesToOwnedSession(
    session: AgentSession,
    entries: readonly TeleportOutboxEntry[],
  ): { ackedIds: string[]; deliveredMessages: number; deliveredWakeups: number } {
    const deliveredSet = new Set(this.getDeliveredIds(session.id));
    const existingWakeupIds = new Set(session.queuedWakeups.map((w) => w.id));
    const existingBoardMsgIds = new Set(
      session.queuedWakeups
        .map((w) => w.messageId?.trim())
        .filter((x): x is string => Boolean(x)),
    );

    const ackedIds: string[] = [];
    const newlyDeliveredIds: string[] = [];
    let deliveredMessages = 0;
    let deliveredWakeups = 0;

    for (const entry of entries) {
      if (!entry?.id) continue;
      ackedIds.push(entry.id);
      if (deliveredSet.has(entry.id)) {
        continue;
      }
      if (entry.kind === "message") {
        if (entry.text && entry.text.trim().length > 0) {
          if (
            this.host.protocolManager.enqueueMessage(session, entry.text, {
              source: entry.source,
              preserveAcrossRestart: true,
            })
          ) {
            deliveredMessages += 1;
          }
        }
        deliveredSet.add(entry.id);
        newlyDeliveredIds.push(entry.id);
      } else if (entry.kind === "wakeup") {
        const w = entry.wakeup;
        const msgId = w?.messageId?.trim();
        const boardKey = msgId ? `board:${msgId}` : undefined;
        const alreadyQueued =
          existingWakeupIds.has(w.id) ||
          Boolean(msgId && existingBoardMsgIds.has(msgId)) ||
          Boolean(boardKey && deliveredSet.has(boardKey));
        if (!alreadyQueued) {
          session.queuedWakeups.push(w);
          existingWakeupIds.add(w.id);
          if (msgId) existingBoardMsgIds.add(msgId);
          deliveredWakeups += 1;
        }
        deliveredSet.add(entry.id);
        newlyDeliveredIds.push(entry.id);
        if (boardKey && !deliveredSet.has(boardKey)) {
          deliveredSet.add(boardKey);
          newlyDeliveredIds.push(boardKey);
        }
      }
    }

    if (newlyDeliveredIds.length > 0) {
      this.recordDeliveredIds(session.id, newlyDeliveredIds);
    }

    return { ackedIds, deliveredMessages, deliveredWakeups };
  }

  async handleTeleportDeliverOutbox(
    params: TeleportDeliverOutboxParams,
  ): Promise<TeleportDeliverOutboxResult> {
    const state = this.host.getState();
    const session = state.sessions.find((s) => s.id === params.sessionId);
    if (
      !session ||
      session.pendingTeleportMove ||
      (session.teleport?.generation ?? 0) < params.expectedGeneration
    ) {
      throw new Error(
        `Target host "${this.host.hostAlias}" does not own unfenced session "${params.sessionId}" at generation >= ${params.expectedGeneration}.`,
      );
    }

    const { ackedIds, deliveredMessages, deliveredWakeups } =
      this.applyOutboxEntriesToOwnedSession(session, params.entries ?? []);

    this.host.saveState();
    this.host.broadcast({
      type: "session.updated",
      session: this.host.enrichSession(session),
    });
    this.host.broadcastSnapshot();

    if (
      session.desiredState === "running" &&
      deliveredWakeups > 0 &&
      session.queuedWakeups.length > 0
    ) {
      this.host.scheduleWakeupFlush(session.id);
    }

    return {
      ok: true,
      ackedIds,
      deliveredMessages,
      deliveredWakeups,
    };
  }

  handleTeleportAckOutbox(params: TeleportAckOutboxParams): TeleportAckOutboxResult {
    const state = this.host.getState();
    const moveRec = state.teleportMoves?.[params.sessionId];
    if (!moveRec) {
      return { ok: true, remaining: 0, cleanedUp: true };
    }
    if (moveRec.moveId !== params.moveId) {
      throw new Error(
        `Refusing to ack outbox for "${params.sessionId}": moveId mismatch (expected ${moveRec.moveId}, got ${params.moveId}).`,
      );
    }
    const ackedSet = new Set(params.ackedIds ?? []);
    const remainingEntries = (moveRec.outbox ?? []).filter((e) => !ackedSet.has(e.id));
    const remaining = remainingEntries.length;
    const sessionStillPresent = state.sessions.some((s) => s.id === params.sessionId);

    const leftStagedOnDisk =
      Boolean(moveRec.stagedByTeleport && moveRec.stagedTranscriptPath) &&
      existsSync(moveRec.stagedTranscriptPath!);

    if (
      (moveRec.phase === "committed" || moveRec.phase === "aborted") &&
      remaining === 0 &&
      !sessionStillPresent &&
      !leftStagedOnDisk
    ) {
      this.deleteMoveRecord(params.sessionId);
      this.host.saveState();
      return { ok: true, remaining: 0, cleanedUp: true };
    }

    moveRec.outbox = remaining > 0 ? remainingEntries : undefined;
    moveRec.updatedAt = new Date().toISOString();
    this.host.saveState();
    return { ok: true, remaining, cleanedUp: false };
  }

  private async deliverOutboxLoop(
    sourceHost: string,
    targetHost: string,
    sessionId: string,
    moveId: string,
    expectedGeneration: number,
    initialEntries?: TeleportOutboxEntry[],
  ): Promise<boolean> {
    let entries = [...(initialEntries ?? [])];
    if (entries.length === 0) return true;

    for (let pass = 0; pass < 8 && entries.length > 0; pass++) {
      try {
        const delRes = await this.callHost<TeleportDeliverOutboxResult>(
          targetHost,
          "session.teleportDeliverOutbox",
          {
            sessionId,
            moveId,
            expectedGeneration,
            entries,
          } satisfies TeleportDeliverOutboxParams,
          TELEPORT_CONTROL_TIMEOUT_MS,
        );
        const ackRes = await this.callHost<TeleportAckOutboxResult>(
          sourceHost,
          "session.teleportAckOutbox",
          {
            sessionId,
            moveId,
            ackedIds: delRes.ackedIds,
          } satisfies TeleportAckOutboxParams,
          TELEPORT_CONTROL_TIMEOUT_MS,
        );
        if (ackRes.remaining === 0) {
          return true;
        }
        // New entries arrived on source while delivering; re-fetch and continue draining!
        const pending = await this.callHost<TeleportMoveRecord[]>(
          sourceHost,
          "session.teleportListPendingMoves",
          {},
          TELEPORT_CONTROL_TIMEOUT_MS,
        );
        const updated = pending.find((m) => m.sessionId === sessionId && m.moveId === moveId);
        entries = [...(updated?.outbox ?? [])];
      } catch (err) {
        this.host.log(
          "warn",
          `[teleport] Deferred outbox delivery for ${sessionId} (${moveId}) from "${sourceHost}" to "${targetHost}": ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    }
    return entries.length === 0;
  }

  // ---------------------------------------------------------------------------
  // Ownership Query: `session.teleportReconcile`
  // ---------------------------------------------------------------------------

  handleTeleportReconcile(params: TeleportReconcileParams): TeleportReconcileResult {
    const state = this.host.getState();
    const session = state.sessions.find((s) => s.id === params.sessionId);
    const moveRec = state.teleportMoves?.[params.sessionId];

    if (session && (session.teleport?.generation ?? 0) >= params.expectedGeneration) {
      return {
        owned: true,
        generation: session.teleport?.generation,
        moveId: session.teleport?.moveId,
        phase: "committed",
      };
    }

    if (moveRec && moveRec.moveId === params.moveId && moveRec.phase === "importing") {
      if (this.inFlightMoves.has(params.sessionId)) {
        return {
          owned: false,
          moveId: moveRec.moveId,
          phase: "importing",
        };
      }
      if (moveRec.stagedByTeleport && moveRec.stagedTranscriptPath) {
        try {
          if (existsSync(moveRec.stagedTranscriptPath)) {
            rmSync(moveRec.stagedTranscriptPath, { recursive: true, force: true });
          }
        } catch {
          // leave marker if unable to unlink
        }
      }
      const stillPresent =
        Boolean(moveRec.stagedByTeleport && moveRec.stagedTranscriptPath) &&
        existsSync(moveRec.stagedTranscriptPath!);
      const outbox = [...(moveRec.outbox ?? [])];
      if (outbox.length > 0) {
        moveRec.phase = "aborted";
        moveRec.updatedAt = new Date().toISOString();
        this.host.saveState();
      } else if (!stillPresent) {
        this.deleteMoveRecord(params.sessionId);
        this.host.saveState();
      }
      return {
        owned: false,
        moveId: moveRec.moveId,
        phase: "aborted",
        ...(outbox.length > 0 ? { outbox } : {}),
      };
    }

    const abortedOutbox =
      moveRec &&
      moveRec.moveId === params.moveId &&
      moveRec.phase === "aborted" &&
      (moveRec.outbox?.length ?? 0) > 0
        ? [...moveRec.outbox!]
        : undefined;

    return {
      owned: false,
      ...(session?.teleport?.generation !== undefined
        ? { generation: session.teleport.generation }
        : {}),
      ...(moveRec?.moveId ? { moveId: moveRec.moveId } : {}),
      ...(moveRec?.phase ? { phase: moveRec.phase } : {}),
      ...(abortedOutbox ? { outbox: abortedOutbox } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Symmetric Startup & Reconnect Reconciliation (Zero Split-Brain & Zero Stranded Outboxes)
  // ---------------------------------------------------------------------------

  private async reconcileMoveRecord(
    holdingHost: string,
    moveRec: TeleportMoveRecord,
  ): Promise<void> {
    const { sessionId, moveId, targetHost, toGeneration } = moveRec;
    if (
      this.inFlightMoves.has(sessionId) ||
      this.orchestratingSessions.has(sessionId) ||
      this.reconcilingSessions.has(sessionId)
    ) {
      return;
    }

    const isSource =
      this.canonicalHostAlias(moveRec.sourceHost) === this.canonicalHostAlias(holdingHost);
    const isAbortedTarget =
      moveRec.phase === "aborted" &&
      this.canonicalHostAlias(moveRec.targetHost) === this.canonicalHostAlias(holdingHost);

    if (!isSource && !isAbortedTarget) {
      return;
    }

    this.reconcilingSessions.add(sessionId);
    try {
      if (isAbortedTarget) {
        if ((moveRec.outbox?.length ?? 0) > 0) {
          await this.deliverOutboxLoop(
            holdingHost,
            moveRec.sourceHost,
            sessionId,
            moveId,
            moveRec.fromGeneration,
            moveRec.outbox,
          );
        } else {
          await this.callHost<TeleportAckOutboxResult>(
            holdingHost,
            "session.teleportAckOutbox",
            { sessionId, moveId, ackedIds: [] } satisfies TeleportAckOutboxParams,
            TELEPORT_CONTROL_TIMEOUT_MS,
          );
        }
        return;
      }

      if (moveRec.phase === "committed") {
        if ((moveRec.outbox?.length ?? 0) > 0) {
          await this.deliverOutboxLoop(
            holdingHost,
            targetHost,
            sessionId,
            moveId,
            toGeneration,
            moveRec.outbox,
          );
        } else {
          await this.callHost<TeleportAckOutboxResult>(
            holdingHost,
            "session.teleportAckOutbox",
            { sessionId, moveId, ackedIds: [] } satisfies TeleportAckOutboxParams,
            TELEPORT_CONTROL_TIMEOUT_MS,
          );
        }
        return;
      }

      if (moveRec.phase === "preparing" || moveRec.phase === "exported") {
        const res = await this.callHost<TeleportReconcileResult>(
          targetHost,
          "session.teleportReconcile",
          {
            sessionId,
            moveId,
            expectedGeneration: toGeneration,
          } satisfies TeleportReconcileParams,
          TELEPORT_CONTROL_TIMEOUT_MS,
        );
        if (res.owned) {
          const finRes = await this.callHost<TeleportFinalizeResult>(
            holdingHost,
            "session.teleportFinalize",
            {
              sessionId,
              moveId,
              action: "commit",
              expectedGeneration: toGeneration,
            } satisfies TeleportFinalizeParams,
            TELEPORT_CONTROL_TIMEOUT_MS,
          );
          await this.deliverOutboxLoop(
            holdingHost,
            targetHost,
            sessionId,
            moveId,
            toGeneration,
            finRes.outbox,
          );
        } else if (res.phase !== "importing") {
          await this.callHost<TeleportFinalizeResult>(
            holdingHost,
            "session.teleportFinalize",
            {
              sessionId,
              moveId,
              action: "abort",
              expectedGeneration: toGeneration,
              reason: `Target "${targetHost}" confirmed ownership not committed`,
            } satisfies TeleportFinalizeParams,
            TELEPORT_CONTROL_TIMEOUT_MS,
          );
          if (res.outbox && res.outbox.length > 0) {
            await this.deliverOutboxLoop(
              targetHost,
              holdingHost,
              sessionId,
              moveId,
              moveRec.fromGeneration,
              res.outbox,
            );
          }
        }
      }
    } catch {
      // Target or source host unreachable — keep move fenced / outbox durable until reconnect.
    } finally {
      this.reconcilingSessions.delete(sessionId);
    }
  }

  /**
   * Reconciles all locally persisted pending teleport moves & undelivered outboxes.
   */
  async reconcilePendingMoves(onlyTargetHost?: string): Promise<void> {
    const state = this.host.getState();

    // Include any move records persisted in `state.teleportMoves`
    const moveRecords = new Map<string, TeleportMoveRecord>();
    for (const rec of Object.values(state.teleportMoves ?? {})) {
      moveRecords.set(rec.sessionId, rec);
    }
    // Also synthesize for any fenced session whose `pendingTeleportMove` exists without a moveRecord
    for (const session of state.sessions) {
      if (session.pendingTeleportMove && !moveRecords.has(session.id)) {
        const now = new Date().toISOString();
        moveRecords.set(session.id, {
          moveId: session.pendingTeleportMove.moveId,
          sessionId: session.id,
          sessionName: session.name,
          sourceHost: this.host.hostAlias,
          targetHost: session.pendingTeleportMove.targetHost,
          fromGeneration: session.teleport?.generation ?? 0,
          toGeneration: session.pendingTeleportMove.nextGeneration,
          phase: session.pendingTeleportMove.phase,
          startedAt: now,
          updatedAt: now,
        });
      }
    }

    for (const rec of moveRecords.values()) {
      if (onlyTargetHost) {
        const peerMatchesTarget =
          this.canonicalHostAlias(rec.targetHost) === this.canonicalHostAlias(onlyTargetHost);
        const peerMatchesAbortedSource =
          rec.phase === "aborted" &&
          this.canonicalHostAlias(rec.sourceHost) === this.canonicalHostAlias(onlyTargetHost);
        if (!peerMatchesTarget && !peerMatchesAbortedSource) {
          continue;
        }
      }
      await this.reconcileMoveRecord(this.host.hostAlias, rec);
    }
  }

  /**
   * Symmetric hub discovery on remote connect/reconnect: queries `session.teleportListPendingMoves`
   * on `remoteAlias` so even already-retired remote sessions with stranded outboxes (after a
   * dropped finalize ack or full restart) are discovered and drained cleanly!
   */
  async reconcileRemotePendingMoves(
    remoteAlias: string,
    proxy?: RemoteHostProxy,
  ): Promise<void> {
    const p = proxy ?? this.host.getRemoteProxy(remoteAlias);
    if (!p || p.state.status !== "connected") return;

    let remoteMoves: TeleportMoveRecord[] = [];
    try {
      remoteMoves =
        (await p.call<TeleportMoveRecord[]>(
          "session.teleportListPendingMoves",
          {},
          TELEPORT_CONTROL_TIMEOUT_MS,
        )) ?? [];
    } catch {
      // Fallback for older remote daemon without `session.teleportListPendingMoves`
      const remoteSnap = this.host.getRemoteSnapshot(remoteAlias);
      if (remoteSnap) {
        const now = new Date().toISOString();
        for (const s of remoteSnap.sessions) {
          if (!s.pendingTeleportMove) continue;
          remoteMoves.push({
            moveId: s.pendingTeleportMove.moveId,
            sessionId: s.id,
            sessionName: s.name,
            sourceHost: remoteAlias,
            targetHost: s.pendingTeleportMove.targetHost,
            fromGeneration: s.teleport?.generation ?? 0,
            toGeneration: s.pendingTeleportMove.nextGeneration,
            phase: s.pendingTeleportMove.phase,
            startedAt: now,
            updatedAt: now,
          });
        }
      }
    }

    if (remoteMoves.length === 0) return;

    let anyReconciled = false;
    for (const moveRec of remoteMoves) {
      await this.reconcileMoveRecord(remoteAlias, moveRec);
      anyReconciled = true;
    }

    if (anyReconciled) {
      await this.host.refreshRemoteSnapshot(remoteAlias);
      this.host.broadcastSnapshot();
    }
  }

  // ---------------------------------------------------------------------------
  // Internal Cleanup
  // ---------------------------------------------------------------------------

  private clearLocalFence(
    sessionId: string,
    moveId: string,
    restoreDesiredState?: "running" | "stopped",
  ): void {
    const state = this.host.getState();
    const session = state.sessions.find((s) => s.id === sessionId);
    const moveRec = state.teleportMoves?.[sessionId];
    const outboxToDrain =
      moveRec && moveRec.moveId === moveId ? [...(moveRec.outbox ?? [])] : [];

    if (session && (!session.pendingTeleportMove || session.pendingTeleportMove.moveId === moveId)) {
      session.pendingTeleportMove = undefined;
      if (restoreDesiredState) {
        session.desiredState = restoreDesiredState;
      }
    }
    this.deleteMoveRecord(sessionId);
    this.inFlightMoves.delete(sessionId);
    this.savedDesiredStates.delete(sessionId);

    // Drain any outbox entries back into the original source session in exact arrival order
    if (session && outboxToDrain.length > 0) {
      const existingWakeupIds = new Set(session.queuedWakeups.map((w) => w.id));
      const existingBoardMsgIds = new Set(
        session.queuedWakeups
          .map((w) => w.messageId?.trim())
          .filter((x): x is string => Boolean(x)),
      );
      for (const entry of outboxToDrain) {
        if (entry.kind === "message") {
          this.host.protocolManager.enqueueMessage(session, entry.text, {
            source: entry.source,
            preserveAcrossRestart: true,
          });
        } else if (entry.kind === "wakeup") {
          const w = entry.wakeup;
          const msgId = w.messageId?.trim();
          if (!existingWakeupIds.has(w.id) && (!msgId || !existingBoardMsgIds.has(msgId))) {
            session.queuedWakeups.push(w);
            existingWakeupIds.add(w.id);
            if (msgId) existingBoardMsgIds.add(msgId);
          }
        }
      }
    }

    this.host.saveState();
    if (session) {
      this.host.broadcast({
        type: "session.updated",
        session: this.host.enrichSession(session),
      });
    }
    this.host.broadcastSnapshot();
  }

  private deleteMoveRecord(sessionId: string): void {
    const state = this.host.getState();
    if (!state.teleportMoves || !(sessionId in state.teleportMoves)) return;
    const next = { ...state.teleportMoves };
    delete next[sessionId];
    state.teleportMoves = Object.keys(next).length > 0 ? next : undefined;
  }
}
