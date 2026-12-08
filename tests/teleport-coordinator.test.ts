import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { encodeClaudeProjectKey } from "../src/daemon/teleport-harnesses.js";
import { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  HarnessProbeResult,
  Hq2DaemonState,
  PendingWorkCleanupRequest,
  Team,
} from "../src/shared/protocol.js";
import { NdjsonRpcPeer } from "../src/shared/rpc-stdio.js";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "hq2-test",
      GIT_AUTHOR_EMAIL: "test@hq2.local",
      GIT_COMMITTER_NAME: "hq2-test",
      GIT_COMMITTER_EMAIL: "test@hq2.local",
    },
  }).trim();
}

function makeFakeProbes(): HarnessProbeResult[] {
  return [
    { id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" },
    { id: "codex", name: "Codex CLI", available: true, binary: "codex", source: "builtin" },
    { id: "agy", name: "Antigravity", available: true, binary: "agy", source: "builtin" },
    { id: "grok", name: "Grok Build", available: true, binary: "grok", source: "builtin" },
  ];
}

function createFakeRegistry(): HarnessRegistry {
  const reg = new HarnessRegistry();
  reg.probeAll = async () => makeFakeProbes();
  return reg;
}

type FaultAction = "pass" | "drop-before" | "drop-after";

function createLoopbackTransport(
  targetDaemon: Hq2Daemon,
  options?: {
    onRpc?: (
      method: string,
      params: unknown,
      disconnect: () => void,
    ) => Promise<FaultAction> | FaultAction;
  },
): {
  spawnTransport: () => ChildProcess;
  disconnectAll: () => void;
  setOffline: (offline: boolean) => void;
} {
  let offline = false;
  const activeDisconnects = new Set<() => void>();

  const spawnTransport = (): ChildProcess => {
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    const stderr = new PassThrough();

    if (offline) {
      setImmediate(() => {
        stderr.write("ssh: connect to host remote port 22: Connection refused\n");
        stderr.end();
        s2c.end();
        c2s.end();
      });
      return Object.assign(new PassThrough(), {
        stdin: c2s,
        stdout: s2c,
        stderr,
        kill: () => true,
      }) as unknown as ChildProcess;
    }

    let closed = false;
    const disconnect = () => {
      if (closed) return;
      closed = true;
      activeDisconnects.delete(disconnect);
      serverPeer.dispose(new Error("Simulated SSH transport disconnect"));
      s2c.end();
      c2s.end();
      stderr.end();
    };
    activeDisconnects.add(disconnect);

    const serverPeer = new NdjsonRpcPeer(c2s, s2c, {
      role: "server",
      onRequest: async (method, params) => {
        const action = options?.onRpc ? await options.onRpc(method, params, disconnect) : "pass";
        if (action === "drop-before") {
          disconnect();
          throw new Error("Simulated transport drop before execution");
        }
        const res = await (
          targetDaemon as unknown as {
            handleRpcRequest: (m: string, p: unknown) => Promise<unknown>;
          }
        ).handleRpcRequest(method, params);
        if (action === "drop-after") {
          // Target already committed — sever transport before writing the ack frame!
          disconnect();
          throw new Error("Simulated transport drop after commit before ack");
        }
        return res;
      },
    });

    setImmediate(() => {
      if (!closed) {
        serverPeer.sendHandshake({
          version: "0.1.0",
          protocolVersion: 1,
          pid: process.pid,
          platform: process.platform,
          hostAlias: targetDaemon.hostAlias,
          capabilities: ["stdio-socket-bridge", "teleport-v1"],
        });
      }
    });

    return Object.assign(new PassThrough(), {
      stdin: c2s,
      stdout: s2c,
      stderr,
      kill: () => {
        disconnect();
        return true;
      },
    }) as unknown as ChildProcess;
  };

  return {
    spawnTransport,
    disconnectAll: () => {
      for (const fn of [...activeDisconnects]) fn();
    },
    setOffline: (next: boolean) => {
      offline = next;
      if (next) {
        for (const fn of [...activeDisconnects]) fn();
      }
    },
  };
}

function makeClaudeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  const now = new Date().toISOString();
  return {
    id: "s_miles",
    name: "miles",
    kind: "agent",
    title: "Teleport Feature",
    role: "driver",
    teamId: "t_core",
    boardProfile: "miles",
    host: "local",
    harness: "claude",
    settings: {},
    model: "claude-opus-4-6",
    cwd: "/tmp/repo",
    branch: "main",
    tmuxSession: "hq2-miles",
    harnessSessionId: "claude-sid-001",
    runtimeMode: "protocol",
    harnessSessionPersisted: true,
    autoApprovePermissions: true,
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: now,
    lastActivityAt: now,
    lastMessageAt: now,
    ...overrides,
  };
}

function seedClaudeTranscript(homeDir: string, cwd: string, sid: string, body = "hello from claude"): string {
  const projectKey = encodeClaudeProjectKey(cwd);
  const projectDir = join(homeDir, ".claude", "projects", projectKey);
  mkdirSync(join(projectDir, "memory"), { recursive: true });
  const jsonlPath = join(projectDir, `${sid}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "user",
      sessionId: sid,
      cwd,
      message: { role: "user", content: body },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: sid,
      cwd,
      message: { role: "assistant", content: [{ type: "text", text: `Working in ${cwd}` }] },
    }),
  ];
  writeFileSync(jsonlPath, `${lines.join("\n")}\n`, "utf8");
  writeFileSync(join(projectDir, "memory", "MEMORY.md"), "# Project Memory\nRemember teleport.\n", "utf8");
  return jsonlPath;
}

function seedStreamItems(hq2Home: string, sessionId: string, text: string): string {
  const streamsDir = join(hq2Home, "streams");
  mkdirSync(streamsDir, { recursive: true });
  const filePath = join(streamsDir, `${sessionId}.items.jsonl`);
  const items = [
    {
      id: "u-1",
      kind: "user",
      text,
      timestamp: "2026-12-08T10:00:00.000Z",
    },
    {
      id: "a-1",
      kind: "assistant",
      text: "Acknowledged, implementing now.",
      timestamp: "2026-12-08T10:00:05.000Z",
    },
  ];
  writeFileSync(filePath, `${items.map((i) => JSON.stringify(i)).join("\n")}\n`, "utf8");
  return filePath;
}

function seedDaemonState(hq2Home: string, partial: Partial<Hq2DaemonState>): void {
  mkdirSync(hq2Home, { recursive: true });
  const state: Hq2DaemonState = {
    version: 1,
    sessions: [],
    teams: [],
    hosts: [],
    ...partial,
  };
  writeFileSync(join(hq2Home, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function createTestRepoPair(base: string, localHome: string): {
  originBare: string;
  localRepo: string;
} {
  const originBare = join(base, "origin.git");
  const localRepo = join(localHome, "git", "demo-app");
  mkdirSync(originBare, { recursive: true });
  mkdirSync(localRepo, { recursive: true });
  runGit(originBare, ["init", "--bare", "-b", "main"]);
  runGit(localRepo, ["init", "-b", "main"]);
  writeFileSync(join(localRepo, "README.md"), "# Demo App\n", "utf8");
  writeFileSync(join(localRepo, "app.ts"), "export const v = 1;\n", "utf8");
  runGit(localRepo, ["add", "."]);
  runGit(localRepo, ["commit", "-m", "initial commit"]);
  runGit(localRepo, ["remote", "add", "origin", originBare]);
  runGit(localRepo, ["push", "-u", "origin", "main"]);
  return { originBare, localRepo };
}

async function createDaemonPair(
  base: string,
  options?: {
    localState?: Partial<Hq2DaemonState>;
    remoteState?: Partial<Hq2DaemonState>;
    onRpc?: (
      method: string,
      params: unknown,
      disconnect: () => void,
    ) => Promise<FaultAction> | FaultAction;
  },
) {
  const localHome = join(base, "home-local");
  const remoteHome = join(base, "home-remote");
  const localHq2Home = join(localHome, ".hq2");
  const remoteHq2Home = join(remoteHome, ".hq2");
  mkdirSync(localHq2Home, { recursive: true });
  mkdirSync(remoteHq2Home, { recursive: true });

  if (options?.localState) seedDaemonState(localHq2Home, options.localState);
  if (options?.remoteState) seedDaemonState(remoteHq2Home, options.remoteState);

  const remoteDaemon = new Hq2Daemon({
    hq2Home: remoteHq2Home,
    homeDir: remoteHome,
    hostAlias: "remote",
    registry: createFakeRegistry(),
    tmux: new TmuxController({ socketName: `hq2-tp-rem-${process.pid}-${Date.now()}`, hq2Home: remoteHq2Home }),
    enableBoardPolling: false,
    enablePlugins: false,
    installGlobalHooks: false,
    watchdogIntervalMs: 60_000,
    wakeupFlushDelayMs: 60_000,
  });

  const loopback = createLoopbackTransport(remoteDaemon, { onRpc: options?.onRpc });

  const localDaemon = new Hq2Daemon({
    hq2Home: localHq2Home,
    homeDir: localHome,
    hostAlias: "local",
    registry: createFakeRegistry(),
    tmux: new TmuxController({ socketName: `hq2-tp-loc-${process.pid}-${Date.now()}`, hq2Home: localHq2Home }),
    enableBoardPolling: false,
    enablePlugins: false,
    installGlobalHooks: false,
    watchdogIntervalMs: 60_000,
    wakeupFlushDelayMs: 60_000,
    spawnRemoteTransport: loopback.spawnTransport,
  });

  await remoteDaemon.start({ listenSocket: false });
  await localDaemon.start({ listenSocket: false });
  await localDaemon.addHost(
    { alias: "remote", target: "ops@remote.tailnet", addedAt: new Date().toISOString() },
    { skipBootstrap: true },
  );

  return {
    localHome,
    remoteHome,
    localHq2Home,
    remoteHq2Home,
    localDaemon,
    remoteDaemon,
    loopback,
  };
}

describe("Wave 2A: Daemon Teleport Coordinator, Crash-Safe Cutover & Remote Helper Hub Sync", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        try {
          await fn();
        } catch {
          // ignore cleanup errors
        }
      }
    }
  });

  it("completes full local -> remote -> local round-trip preserving state, streams, queued messages, git diff, and rewritten native transcript", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-rt-")));
    const localHome = join(base, "home-local");
    const remoteHome = join(base, "home-remote");
    const localHq2Home = join(localHome, ".hq2");
    mkdirSync(localHq2Home, { recursive: true });

    const { originBare, localRepo } = createTestRepoPair(base, localHome);
    // Dirty tracked edit + untracked file so default gitMode picks "patch"
    writeFileSync(join(localRepo, "app.ts"), "export const v = 2;\n", "utf8");
    writeFileSync(join(localRepo, "notes.txt"), "untracked teleport note\n", "utf8");

    const team: Team = {
      id: "t_core",
      name: "core-sync",
      templateName: "jam",
      cwd: localRepo,
      boardChannel: "core-sync",
      createdAt: "2026-12-08T09:00:00.000Z",
    };
    const session = makeClaudeSession({
      id: "s_miles",
      name: "miles",
      teamId: team.id,
      boardProfile: "miles",
      model: "claude-opus-4-6",
      cwd: localRepo,
      repoRoot: localRepo,
      repoOriginUrl: originBare,
      branch: "main",
      harnessSessionId: "claude-sid-rt",
    });

    seedClaudeTranscript(localHome, localRepo, "claude-sid-rt", "Build teleport coordinator");
    seedStreamItems(localHq2Home, session.id, "Build teleport coordinator");

    const pair = await createDaemonPair(base, {
      localState: { sessions: [session], teams: [team] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    // Queue a follow-up message on source before teleporting
    pair.localDaemon.protocolManager.restoreQueue(session, [
      { text: "Follow-up task after teleport", source: { kind: "human", label: "meir" } },
    ]);

    // 1. Teleport local -> remote
    const res1 = await pair.localDaemon.teleportSession({
      target: "miles",
      toHost: "remote",
    });

    expect(res1.ok).toBe(true);
    expect(res1.kind).toBe("session");
    expect(res1.moved).toHaveLength(1);
    const m1 = res1.moved[0]!;
    const expectedRemoteRepo = join(remoteHome, "git", "demo-app");
    expect(m1.fromHost).toBe("local");
    expect(m1.toHost).toBe("remote");
    expect(m1.toCwd).toBe(expectedRemoteRepo);
    expect(m1.gitMode).toBe("patch");
    expect(m1.resumeMode).toBe("native");
    expect(m1.generation).toBe(1);

    // Verify source retired cleanly and wrote safety backup
    expect(pair.localDaemon.getSnapshot().sessions.filter((s) => s.id === "s_miles")).toHaveLength(1);
    expect(pair.localDaemon.getSnapshot().sessions.find((s) => s.id === "s_miles")?.host).toBe("remote");
    expect(existsSync(join(pair.localHq2Home, "teleport-backups", "s_miles.tgz"))).toBe(true);

    // Verify target session identity, metadata, team, queued messages, stream, and rewritten transcript
    const remoteSnap = pair.remoteDaemon.getSnapshot();
    const remoteSess = remoteSnap.sessions.find((s) => s.id === "s_miles")!;
    expect(remoteSess).toBeDefined();
    expect(remoteSess.name).toBe("miles");
    expect(remoteSess.teamId).toBe("t_core");
    expect(remoteSess.boardProfile).toBe("miles");
    expect(remoteSess.model).toBe("claude-opus-4-6");
    expect(remoteSess.harnessSessionId).toBe("claude-sid-rt");
    expect(remoteSess.autoApprovePermissions).toBe(true);
    expect(remoteSess.teleport?.generation).toBe(1);
    expect(remoteSess.teleport?.resumeMode).toBe("native");
    expect(remoteSnap.teams.some((t) => t.id === "t_core")).toBe(true);

    // Queued message carried over
    const remoteQueue = pair.remoteDaemon.protocolManager.getQueueSnapshot("s_miles");
    expect(remoteQueue.map((q) => q.text)).toEqual(["Follow-up task after teleport"]);

    // .items.jsonl preserved + teleport notice appended
    const remoteStream = readFileSync(join(pair.remoteHq2Home, "streams", "s_miles.items.jsonl"), "utf8");
    expect(remoteStream).toContain("Build teleport coordinator");
    expect(remoteStream).toContain("── Teleported local → remote");
    expect(remoteStream).toContain("native");

    // Native Claude transcript & memory rewritten to remote path
    const remoteClaudeKey = encodeClaudeProjectKey(expectedRemoteRepo);
    const remoteTranscriptPath = join(
      remoteHome,
      ".claude",
      "projects",
      remoteClaudeKey,
      "claude-sid-rt.jsonl",
    );
    expect(existsSync(remoteTranscriptPath)).toBe(true);
    const remoteTranscript = readFileSync(remoteTranscriptPath, "utf8");
    expect(remoteTranscript).toContain(`"cwd":"${expectedRemoteRepo}"`);
    expect(remoteTranscript).not.toContain(`"cwd":"${localRepo}"`);
    expect(
      existsSync(join(remoteHome, ".claude", "projects", remoteClaudeKey, "memory", "MEMORY.md")),
    ).toBe(true);

    // Git working tree materialized with dirty edit + untracked file
    expect(readFileSync(join(expectedRemoteRepo, "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(readFileSync(join(expectedRemoteRepo, "notes.txt"), "utf8")).toBe("untracked teleport note\n");

    // 2. Clean localRepo so round-trip back can cleanly materialize updated remote edits
    runGit(localRepo, ["checkout", "--", "."]);
    rmSync(join(localRepo, "notes.txt"), { force: true });
    // Make an additional edit on remote before pulling back to local
    writeFileSync(join(expectedRemoteRepo, "app.ts"), "export const v = 3;\n", "utf8");

    const res2 = await pair.localDaemon.teleportSession({
      target: "miles",
      toHost: "local",
    });
    expect(res2.ok).toBe(true);
    expect(res2.moved[0]!.fromHost).toBe("remote");
    expect(res2.moved[0]!.toHost).toBe("local");
    expect(res2.moved[0]!.generation).toBe(2);
    expect(res2.moved[0]!.toCwd).toBe(localRepo);

    // Verify local owns gen 2, remote retired, transcript rewritten back, queued message preserved
    expect(pair.remoteDaemon.getSnapshot().sessions.some((s) => s.id === "s_miles")).toBe(false);
    const localSess = pair.localDaemon.getSnapshot().sessions.find((s) => s.id === "s_miles")!;
    expect(localSess.host).toBe("local");
    expect(localSess.teleport?.generation).toBe(2);
    expect(readFileSync(join(localRepo, "app.ts"), "utf8")).toBe("export const v = 3;\n");
    expect(pair.localDaemon.protocolManager.getQueueSnapshot("s_miles").map((q) => q.text)).toEqual([
      "Follow-up task after teleport",
    ]);
    const localStream = readFileSync(join(pair.localHq2Home, "streams", "s_miles.items.jsonl"), "utf8");
    expect(localStream).toContain("── Teleported remote → local");
    const localTranscriptPath = join(
      localHome,
      ".claude",
      "projects",
      encodeClaudeProjectKey(localRepo),
      "claude-sid-rt.jsonl",
    );
    expect(readFileSync(localTranscriptPath, "utf8")).toContain(`"cwd":"${localRepo}"`);
  });

  it("converges cleanly with zero split-brain on dropped-ack faults: (a) before staging, (b) after staging before commit, and (c) after target activation before ack", async () => {
    // --- Case (a): Drop transport BEFORE target stages/imports ---
    {
      const base = mkdtempSync(join("/tmp", "hq2-tp-fa-"));
      const localHome = join(base, "home-local");
      const localRepo = join(localHome, "work-a");
      mkdirSync(localRepo, { recursive: true });
      const sess = makeClaudeSession({
        id: "s_fa",
        name: "miles-a",
        cwd: localRepo,
        harnessSessionId: "sid-fa",
      });
      seedClaudeTranscript(localHome, localRepo, "sid-fa");

      let dropOnce = true;
      const pair = await createDaemonPair(base, {
        localState: { sessions: [sess] },
        onRpc: (method) => {
          if (method === "session.teleportImport" && dropOnce) {
            dropOnce = false;
            pair.loopback.setOffline(true);
            return "drop-before";
          }
          return "pass";
        },
      });
      cleanups.push(async () => {
        await pair.localDaemon.shutdown({ stopSessions: true });
        await pair.remoteDaemon.shutdown({ stopSessions: true });
        rmSync(base, { recursive: true, force: true });
      });

      await expect(
        pair.localDaemon.teleportSession({ target: "s_fa", toHost: "remote", gitMode: "none" }),
      ).rejects.toThrow();

      // While remote is offline, source stays fenced and boot reconcile does NOT restart it
      const fenced = pair.localDaemon.getSnapshot().sessions.find((s) => s.id === "s_fa")!;
      expect(fenced.pendingTeleportMove?.phase).toBe("exported");
      await pair.localDaemon.reconcileTmuxAndRecover({ isBoot: true });
      expect(pair.localDaemon.getSnapshot().sessions.find((s) => s.id === "s_fa")?.pendingTeleportMove).toBeDefined();

      // Reconnect remote + reconcile -> target confirms owned: false -> source cleanly aborts & clears fence!
      pair.loopback.setOffline(false);
      await pair.localDaemon["remoteProxies"].get("remote")!.connect();
      await pair.localDaemon.reconcileTeleportMoves("remote");

      const recovered = pair.localDaemon.getSnapshot().sessions.find((s) => s.id === "s_fa")!;
      expect(recovered.pendingTeleportMove).toBeUndefined();
      expect(recovered.desiredState).toBe("running");
      expect(pair.remoteDaemon.getSnapshot().sessions.some((s) => s.id === "s_fa")).toBe(false);
    }

    // --- Case (b): Crash/interrupt AFTER staging BEFORE target commits state.json ---
    {
      const base = mkdtempSync(join("/tmp", "hq2-tp-fb-"));
      const localHome = join(base, "home-local");
      const localRepo = join(localHome, "work-b");
      mkdirSync(localRepo, { recursive: true });
      const sess = makeClaudeSession({
        id: "s_fb",
        name: "miles-b",
        cwd: localRepo,
        harnessSessionId: "sid-fb",
      });
      seedClaudeTranscript(localHome, localRepo, "sid-fb");

      const pair = await createDaemonPair(base, {
        localState: { sessions: [sess] },
      });
      cleanups.push(async () => {
        await pair.localDaemon.shutdown({ stopSessions: true });
        await pair.remoteDaemon.shutdown({ stopSessions: true });
        rmSync(base, { recursive: true, force: true });
      });

      pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = () => {
        pair.loopback.setOffline(true);
        throw new Error("Simulated crash after staging before commit");
      };

      await expect(
        pair.localDaemon.teleportSession({ target: "s_fb", toHost: "remote", gitMode: "none" }),
      ).rejects.toThrow();

      // Target never committed
      expect(pair.remoteDaemon.getSnapshot().sessions.some((s) => s.id === "s_fb")).toBe(false);
      // Source stays fenced while offline
      expect(pair.localDaemon.getSnapshot().sessions.find((s) => s.id === "s_fb")?.pendingTeleportMove).toBeDefined();

      // Reconnect + reconcile -> source aborts cleanly and remains sole owner
      pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = undefined;
      pair.loopback.setOffline(false);
      await pair.localDaemon["remoteProxies"].get("remote")!.connect();
      await pair.localDaemon.reconcileTeleportMoves("remote");

      expect(pair.localDaemon.getSnapshot().sessions.find((s) => s.id === "s_fb")?.pendingTeleportMove).toBeUndefined();
      expect(pair.remoteDaemon.getSnapshot().sessions.some((s) => s.id === "s_fb")).toBe(false);
    }

    // --- Case (c): Dropped ack AFTER target activates generation N+1 BEFORE ack returns to source ---
    {
      const base = mkdtempSync(join("/tmp", "hq2-tp-fc-"));
      const localHome = join(base, "home-local");
      const localRepo = join(localHome, "work-c");
      mkdirSync(localRepo, { recursive: true });
      const sess = makeClaudeSession({
        id: "s_fc",
        name: "miles-c",
        cwd: localRepo,
        harnessSessionId: "sid-fc",
      });
      seedClaudeTranscript(localHome, localRepo, "sid-fc");

      let dropAfterCommitOnce = true;
      const pair = await createDaemonPair(base, {
        localState: { sessions: [sess] },
        onRpc: (method) => {
          if (method === "session.teleportImport" && dropAfterCommitOnce) {
            dropAfterCommitOnce = false;
            return "drop-after";
          }
          return "pass";
        },
      });
      cleanups.push(async () => {
        await pair.localDaemon.shutdown({ stopSessions: true });
        await pair.remoteDaemon.shutdown({ stopSessions: true });
        rmSync(base, { recursive: true, force: true });
      });

      // Keep remote offline right after the dropped ack to simulate prolonged network partition
      pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = () => {
        // After commit finishes and drop-after fires, reject reconnects until we flip offline=false
      };
      const origOnRpc = pair.loopback;

      // Trigger move — target WILL commit gen 1, then transport drops before ack returns!
      const movePromise = pair.localDaemon.teleportSession({
        target: "s_fc",
        toHost: "remote",
        gitMode: "none",
      });
      await expect(movePromise).rejects.toThrow();

      // Immediately take remote offline to verify source stays fenced and refuses start/delivery
      origOnRpc.setOffline(true);

      // Target ALREADY owns generation 1!
      const remoteOwned = pair.remoteDaemon.getSnapshot().sessions.find((s) => s.id === "s_fc");
      expect(remoteOwned).toBeDefined();
      expect(remoteOwned!.teleport?.generation).toBe(1);

      // Source MUST NOT start or deliver messages while fenced (zero duplicate delivery)
      const localBeforeReconcile = (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
        (s) => s.id === "s_fc",
      );
      if (localBeforeReconcile) {
        expect(localBeforeReconcile.pendingTeleportMove?.nextGeneration).toBe(1);
        await expect(pair.localDaemon.startSession("s_fc")).rejects.toThrow(/unresolved teleport move/i);
        // Boot reconcile must NOT restart fenced source
        await pair.localDaemon.reconcileTmuxAndRecover({ isBoot: true });
        expect(localBeforeReconcile.status).not.toBe("working");
      }

      // Now reconnect remote & run reconciliation -> source MUST retire cleanly WITHOUT restarting!
      origOnRpc.setOffline(false);
      await pair.localDaemon["remoteProxies"].get("remote")!.connect();
      await pair.localDaemon.reconcileTeleportMoves("remote");

      const localSessionsAfter = (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions;
      const remoteSessionsAfter = (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions;

      // EXACTLY ONE OWNER across both daemons: remote owns generation 1, source retired!
      expect(localSessionsAfter.some((s) => s.id === "s_fc")).toBe(false);
      expect(remoteSessionsAfter.filter((s) => s.id === "s_fc")).toHaveLength(1);
      expect(remoteSessionsAfter.find((s) => s.id === "s_fc")?.teleport?.generation).toBe(1);
      expect(existsSync(join(pair.localHq2Home, "teleport-backups", "s_fc.tgz"))).toBe(true);
    }
  });

  it("rejects overlapping concurrent teleport calls for the same session without corrupting state", async () => {
    const base = mkdtempSync(join("/tmp", "hq2-tp-conc-"));
    const localHome = join(base, "home-local");
    const localRepo = join(localHome, "work-conc");
    mkdirSync(localRepo, { recursive: true });
    const sess = makeClaudeSession({
      id: "s_conc",
      name: "miles-conc",
      cwd: localRepo,
      harnessSessionId: "sid-conc",
    });
    seedClaudeTranscript(localHome, localRepo, "sid-conc");

    let releaseImport!: () => void;
    const importGate = new Promise<void>((r) => {
      releaseImport = r;
    });
    let reachedImport!: () => void;
    const importReached = new Promise<void>((r) => {
      reachedImport = r;
    });

    const pair = await createDaemonPair(base, {
      localState: { sessions: [sess] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = async () => {
      reachedImport();
      await importGate;
    };

    const first = pair.localDaemon.teleportSession({
      target: "s_conc",
      toHost: "remote",
      gitMode: "none",
    });
    await importReached;

    // Second overlapping move MUST fail cleanly while first is still in flight
    await expect(
      pair.localDaemon.teleportSession({
        target: "s_conc",
        toHost: "remote",
        gitMode: "none",
      }),
    ).rejects.toThrow(/already in progress/i);

    releaseImport();
    const res = await first;
    expect(res.ok).toBe(true);
    expect(res.moved[0]!.generation).toBe(1);
    expect((pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.some((s) => s.id === "s_conc")).toBe(false);
    expect((pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions.some((s) => s.id === "s_conc")).toBe(true);
  });

  it("enforces guards: assistant/work refusal, active helper refusal, pending approval refusal, attached terminal refusal, and fallback-only opt-in", async () => {
    const base = mkdtempSync(join("/tmp", "hq2-tp-guards-"));
    const localHome = join(base, "home-local");
    const repoDir = join(localHome, "work-g");
    mkdirSync(repoDir, { recursive: true });

    const assistantSess = makeClaudeSession({ id: "s_asst", name: "assistant", kind: "assistant", cwd: repoDir });
    const ownerWithHelper = makeClaudeSession({ id: "s_owner", name: "owner", teamId: undefined, cwd: repoDir, harnessSessionId: "sid-owner" });
    const activeHelper = makeClaudeSession({
      id: "s_work1",
      name: "w-abc123",
      kind: "work",
      teamId: undefined,
      cwd: repoDir,
      work: {
        workId: "wabc123",
        ownerSessionId: "s_owner",
        ownerName: "owner",
        title: "Fix flaky test",
        brief: "Fix flaky test",
        worktreePath: join(base, "wt-abc123"),
        branch: "hq2-work/wabc123",
        baseRef: "main",
        state: "running",
        subagentsAllowed: true,
        passSeq: 1,
      },
    });
    const pendingPermSess = makeClaudeSession({
      id: "s_perm",
      name: "perm-agent",
      cwd: repoDir,
      status: "waiting_for_input",
      harnessSessionId: "sid-perm",
    });
    const attachedSess = makeClaudeSession({
      id: "s_att",
      name: "att-agent",
      cwd: repoDir,
      attachedClients: 1,
      harnessSessionId: "sid-att",
    });
    // Fallback-only: no native transcript file on disk for this session
    const fallbackSess = makeClaudeSession({
      id: "s_fb_only",
      name: "fallback-agent",
      cwd: repoDir,
      harnessSessionId: undefined,
    });
    seedClaudeTranscript(localHome, repoDir, "sid-att");

    const pair = await createDaemonPair(base, {
      localState: {
        sessions: [assistantSess, ownerWithHelper, activeHelper, pendingPermSess, attachedSess, fallbackSess],
      },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    seedStreamItems(pair.localHq2Home, "s_fb_only", "Investigate memory leak in worker");

    // 1. Assistant & work sessions refused
    await expect(
      pair.localDaemon.teleportSession({ target: "s_asst", toHost: "remote", gitMode: "none" }),
    ).rejects.toThrow(/cannot teleport assistant/i);
    await expect(
      pair.localDaemon.teleportSession({ target: "s_work1", toHost: "remote", gitMode: "none" }),
    ).rejects.toThrow(/cannot teleport work/i);

    // 2. Active ephemeral helper refusal names the open helper
    await expect(
      pair.localDaemon.teleportSession({ target: "s_owner", toHost: "remote", gitMode: "none" }),
    ).rejects.toThrow(/wabc123.*Fix flaky test/i);

    // 3. Pending interaction / approval refusal preserves request intact
    const livePermSess = (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === "s_perm",
    )!;
    livePermSess.status = "waiting_for_input";
    await expect(
      pair.localDaemon.teleportSession({ target: "s_perm", toHost: "remote", gitMode: "none" }),
    ).rejects.toThrow(/pending permission\/interaction/i);
    expect(pair.localDaemon.getSnapshot().sessions.find((s) => s.id === "s_perm")?.status).toBe("waiting_for_input");

    // 4. Attached terminal refusal unless forceDetach: true
    await expect(
      pair.localDaemon.teleportSession({ target: "s_att", toHost: "remote", gitMode: "none" }),
    ).rejects.toThrow(/attached/i);
    const forcedRes = await pair.localDaemon.teleportSession({
      target: "s_att",
      toHost: "remote",
      gitMode: "none",
      forceDetach: true,
    });
    expect(forcedRes.ok).toBe(true);
    expect(forcedRes.moved[0]!.resumeMode).toBe("native");

    // 5. Fallback-only refusal without allowContextHandoffFallback, then labeled "context-handoff" with opt-in
    await expect(
      pair.localDaemon.teleportSession({ target: "s_fb_only", toHost: "remote", gitMode: "none" }),
    ).rejects.toThrow(/--handoff|allowContextHandoffFallback/i);

    const handoffRes = await pair.localDaemon.teleportSession({
      target: "s_fb_only",
      toHost: "remote",
      gitMode: "none",
      allowContextHandoffFallback: true,
    });
    expect(handoffRes.ok).toBe(true);
    expect(handoffRes.moved[0]!.resumeMode).toBe("context-handoff");
    expect(handoffRes.moved[0]!.session.harnessSessionId).toBeUndefined();
    expect(handoffRes.moved[0]!.session.teleport?.resumeMode).toBe("context-handoff");
    const targetQueue = pair.remoteDaemon.protocolManager.getQueueSnapshot("s_fb_only");
    expect(targetQueue).toHaveLength(1);
    expect(targetQueue[0]!.text).toContain("Teleported Session Context Handoff");
    expect(targetQueue[0]!.text).toContain("Investigate memory leak in worker");
  });

  it("teleports an entire team moving all persistent members cleanly", async () => {
    const base = mkdtempSync(join("/tmp", "hq2-tp-team-"));
    const localHome = join(base, "home-local");
    const repoDir = join(localHome, "work-team");
    mkdirSync(repoDir, { recursive: true });

    const team: Team = {
      id: "t_alpha",
      name: "alpha-squad",
      templateName: "jam",
      cwd: repoDir,
      boardChannel: "alpha-squad",
      createdAt: "2026-12-08T09:00:00.000Z",
    };
    const m1 = makeClaudeSession({
      id: "s_m1",
      name: "miles",
      teamId: team.id,
      cwd: repoDir,
      harnessSessionId: "sid-m1",
    });
    const m2 = makeClaudeSession({
      id: "s_m2",
      name: "evans",
      teamId: team.id,
      cwd: repoDir,
      harnessSessionId: "sid-m2",
    });
    seedClaudeTranscript(localHome, repoDir, "sid-m1");
    seedClaudeTranscript(localHome, repoDir, "sid-m2");

    const pair = await createDaemonPair(base, {
      localState: { sessions: [m1, m2], teams: [team] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    const teamRes = await pair.localDaemon.teleportSession({
      target: "alpha-squad",
      targetKind: "team",
      toHost: "remote",
      gitMode: "none",
    });

    expect(teamRes.ok).toBe(true);
    expect(teamRes.kind).toBe("team");
    expect(teamRes.targetName).toBe("alpha-squad");
    expect(teamRes.moved).toHaveLength(2);
    expect(teamRes.moved.map((m) => m.sessionId).sort()).toEqual(["s_m1", "s_m2"]);
    expect((pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions).toHaveLength(0);
    expect((pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions).toHaveLength(2);
    expect(pair.remoteDaemon.getSnapshot().teams.some((t) => t.id === "t_alpha")).toBe(true);
  });

  it("syncs remote helper works & pendingWorkCleanups into hub, forwards cleanup answers, and preserves cleanup when remote is offline", async () => {
    const base = mkdtempSync(join("/tmp", "hq2-tp-work-sync-"));
    mkdirSync(join(base, "wt-rem"), { recursive: true });
    mkdirSync(join(base, "wt-rem-done2"), { recursive: true });
    const now = new Date().toISOString();

    const localWork = makeClaudeSession({
      id: "s_w_local",
      name: "w-loc1",
      kind: "work",
      host: "local",
      work: {
        workId: "wloc1",
        ownerSessionId: "s_owner_l",
        ownerName: "miles",
        title: "Local helper task",
        brief: "Local helper task",
        worktreePath: join(base, "wt-loc"),
        branch: "hq2-work/wloc1",
        baseRef: "main",
        state: "running",
        subagentsAllowed: true,
        passSeq: 1,
      },
    });
    const remoteWork = makeClaudeSession({
      id: "s_w_remote",
      name: "w-rem1",
      kind: "work",
      host: "remote",
      work: {
        workId: "wrem1",
        ownerSessionId: "s_owner_r",
        ownerName: "evans",
        title: "Remote helper task",
        brief: "Remote helper task",
        worktreePath: join(base, "wt-rem"),
        branch: "hq2-work/wrem1",
        baseRef: "main",
        state: "done",
        subagentsAllowed: true,
        passSeq: 1,
        cleanupBlockedReason: "uncommitted changes",
      },
    });
    const remoteWorkActive = makeClaudeSession({
      id: "s_w_remote_active",
      name: "w-rem2",
      kind: "work",
      host: "remote",
      work: {
        workId: "wrem2",
        ownerSessionId: "s_owner_r",
        ownerName: "evans",
        title: "Remote active helper",
        brief: "Remote active helper",
        worktreePath: join(base, "wt-rem2"),
        branch: "hq2-work/wrem2",
        baseRef: "main",
        state: "running",
        subagentsAllowed: true,
        passSeq: 1,
      },
    });
    const remoteWorkDone2 = makeClaudeSession({
      id: "s_w_remote_done2",
      name: "w-rem3",
      kind: "work",
      host: "remote",
      work: {
        workId: "wrem3",
        ownerSessionId: "s_owner_r",
        ownerName: "evans",
        title: "Remote unmerged helper",
        brief: "Remote unmerged helper",
        worktreePath: join(base, "wt-rem-done2"),
        branch: "hq2-work/wrem3",
        baseRef: "main",
        state: "done",
        subagentsAllowed: true,
        passSeq: 1,
        cleanupBlockedReason: "unmerged commits",
      },
    });
    const remoteCleanup1: PendingWorkCleanupRequest = {
      id: "work-cleanup-wrem1",
      workId: "wrem1",
      workSessionId: "s_w_remote",
      workTitle: "Remote helper task",
      ownerSessionId: "s_owner_r",
      ownerName: "evans",
      worktreePath: join(base, "wt-rem"),
      branch: "hq2-work/wrem1",
      baseRef: "main",
      dirty: true,
      unmerged: false,
      reason: "uncommitted changes",
      requestedAt: now,
    };
    const remoteCleanup2: PendingWorkCleanupRequest = {
      id: "work-cleanup-wrem2",
      workId: "wrem3",
      workSessionId: "s_w_remote_done2",
      workTitle: "Remote unmerged helper",
      ownerSessionId: "s_owner_r",
      ownerName: "evans",
      worktreePath: join(base, "wt-rem-done2"),
      branch: "hq2-work/wrem3",
      baseRef: "main",
      dirty: false,
      unmerged: true,
      reason: "unmerged commits",
      requestedAt: now,
    };

    const pair = await createDaemonPair(base, {
      localState: { sessions: [localWork] },
      remoteState: {
        sessions: [remoteWork, remoteWorkActive, remoteWorkDone2],
        pendingWorkCleanups: [remoteCleanup1, remoteCleanup2],
      },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    // 1. Hub getSnapshot() surfaces remote pendingWorkCleanups tagged with host: "remote"
    const hubSnap = pair.localDaemon.getSnapshot();
    const mergedCleanups = hubSnap.pendingWorkCleanups ?? [];
    expect(mergedCleanups.some((c) => c.id === "work-cleanup-wrem1" && c.host === "remote")).toBe(true);
    expect(mergedCleanups.some((c) => c.id === "work-cleanup-wrem2" && c.host === "remote")).toBe(true);

    // 2. Hub listWorks() merges local + remote active works preserving host
    const works = await pair.localDaemon.listWorks();
    expect(works.some((w) => w.workId === "wloc1" && w.host === "local")).toBe(true);
    expect(works.some((w) => w.workId === "wrem2" && w.host === "remote")).toBe(true);

    // 3. Forwarding respondWorkCleanup("keep") resolves on remote host and updates hub snapshot
    const fwdRes = await pair.localDaemon.respondWorkCleanup({
      requestId: "work-cleanup-wrem1",
      action: "keep",
    });
    expect(fwdRes.ok).toBe(true);
    expect(fwdRes.workId).toBe("wrem1");
    expect(
      (pair.remoteDaemon.getSnapshot().pendingWorkCleanups ?? []).some(
        (c) => c.id === "work-cleanup-wrem1",
      ),
    ).toBe(false);
    expect(
      (pair.localDaemon.getSnapshot().pendingWorkCleanups ?? []).some(
        (c) => c.id === "work-cleanup-wrem1",
      ),
    ).toBe(false);

    // 4. When remote host goes offline: listWorks skips gracefully, and respondWorkCleanup returns
    //    explicit error while NEVER dropping the cleanup request!
    pair.loopback.setOffline(true);
    await new Promise((r) => setTimeout(r, 30));

    const worksOffline = await pair.localDaemon.listWorks();
    expect(worksOffline.some((w) => w.workId === "wloc1")).toBe(true);
    expect(worksOffline.some((w) => w.workId === "wrem2")).toBe(false);

    const offlineAnswer = await pair.localDaemon.respondWorkCleanup({
      requestId: "work-cleanup-wrem2",
      action: "remove",
    });
    expect(offlineAnswer.ok).toBe(false);
    expect(offlineAnswer.removed).toBe(false);
    expect(offlineAnswer.reason).toMatch(/offline|preserved/i);
    // Cleanup request MUST still be preserved on BOTH hub snapshot and remote daemon!
    expect(
      (pair.localDaemon.getSnapshot().pendingWorkCleanups ?? []).some(
        (c) => c.id === "work-cleanup-wrem2",
      ),
    ).toBe(true);
    expect(
      (pair.remoteDaemon.getSnapshot().pendingWorkCleanups ?? []).some(
        (c) => c.id === "work-cleanup-wrem2",
      ),
    ).toBe(true);
  });

  it("delivers late human messages and Board wakeups arriving during import commit exactly once without loss (Astra _26)", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-late-")));
    const localHome = join(base, "home-local");
    const repoDir = join(localHome, "work-late");
    mkdirSync(repoDir, { recursive: true });

    const sess = makeClaudeSession({
      id: "s_late",
      name: "miles-late",
      cwd: repoDir,
      harnessSessionId: "sid-late",
    });
    seedClaudeTranscript(localHome, repoDir, "sid-late");

    const pair = await createDaemonPair(base, {
      localState: { sessions: [sess] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    let humanReceipt: { delivered: boolean; queued: boolean } | undefined;
    let wakeupReceipt: { delivered: boolean; queued: boolean } | undefined;

    pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = async () => {
      // Exact Astra _26 race: human correction + Board wakeup arrive on source AFTER export,
      // while destination is inside handleTeleportImport before committing!
      humanReceipt = await pair.localDaemon.sendInputToSession(
        sess.id,
        "keep this correction",
        { textOnly: true },
      );
      wakeupReceipt = await pair.localDaemon.sendWakeupToSession(sess.id, {
        id: "wk_late_1",
        channel: "core-sync",
        threadId: "th_late_1",
        messageId: "msg_late_1",
        reason: "mention",
        summary: "Late board mention",
        receivedAt: "2026-12-08T10:50:00.000Z",
        isHuman: true,
      });
    };

    const res = await pair.localDaemon.teleportSession({
      target: sess.id,
      toHost: "remote",
      gitMode: "none",
    });

    expect(res.ok).toBe(true);
    expect(humanReceipt).toMatchObject({ queued: true });
    expect(wakeupReceipt).toMatchObject({ queued: true });

    // Destination MUST have received the late human correction and late Board wakeup ONCE!
    expect(
      pair.remoteDaemon.protocolManager.getQueueSnapshot(sess.id).map((m) => m.text),
    ).toEqual(["keep this correction"]);

    const remoteSess = (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === sess.id,
    )!;
    expect(remoteSess.queuedWakeups.map((w) => w.id)).toEqual(["wk_late_1"]);

    // Source move record is cleaned up after confirmed late delivery
    expect(
      (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id],
    ).toBeUndefined();

    // Replaying teleportDeliverOutbox with the same Board key MUST be an idempotent no-op (no duplicates!)
    const replay = await pair.remoteDaemon.teleportCoordinator.handleTeleportDeliverOutbox({
      sessionId: sess.id,
      moveId: res.moved[0]!.moveId,
      expectedGeneration: res.moved[0]!.generation,
      entries: [
        {
          id: "board:msg_late_1",
          kind: "wakeup",
          wakeup: {
            id: "wk_late_replay",
            channel: "core-sync",
            threadId: "th_late_1",
            messageId: "msg_late_1",
            reason: "mention",
            summary: "Late board mention",
            receivedAt: "2026-12-08T10:50:00.000Z",
            isHuman: true,
          },
          createdAt: "2026-12-08T10:50:00.000Z",
        },
      ],
    });
    expect(replay.ok).toBe(true);
    expect(replay.ackedIds).toEqual(["board:msg_late_1"]);
    expect(replay.deliveredMessages).toBe(0);
    expect(replay.deliveredWakeups).toBe(0);
    expect(
      pair.remoteDaemon.protocolManager.getQueueSnapshot(sess.id).map((m) => m.text),
    ).toEqual(["keep this correction"]);
    expect(remoteSess.queuedWakeups.map((w) => w.id)).toEqual(["wk_late_1"]);
  });

  it("delivers late messages arriving after a dropped-ack crash exactly once on reconnect/reconcile without duplicating on replay", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-late-drop-")));
    const localHome = join(base, "home-local");
    const repoDir = join(localHome, "work-late-drop");
    mkdirSync(repoDir, { recursive: true });

    const sess = makeClaudeSession({
      id: "s_late_drop",
      name: "miles-late-drop",
      cwd: repoDir,
      harnessSessionId: "sid-late-drop",
    });
    seedClaudeTranscript(localHome, repoDir, "sid-late-drop");

    let dropAfterOnce = true;
    const pair = await createDaemonPair(base, {
      localState: { sessions: [sess] },
      onRpc: (method) => {
        if (method === "session.teleportImport" && dropAfterOnce) {
          dropAfterOnce = false;
          return "drop-after";
        }
        return "pass";
      },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    // Seed one pre-export queued message so we also prove pre-export items are NOT duplicated
    pair.localDaemon.protocolManager.restoreQueue(sess, [
      { text: "pre-export prompt", source: { kind: "human", label: "meir" } },
    ]);

    // Trigger teleport: target commits gen 1, then transport drops before ack returns!
    await expect(
      pair.localDaemon.teleportSession({
        target: sess.id,
        toHost: "remote",
        gitMode: "none",
      }),
    ).rejects.toThrow();

    // Keep remote partitioned while a late human correction arrives on fenced source!
    pair.loopback.setOffline(true);
    const lateReceipt = await pair.localDaemon.sendInputToSession(
      sess.id,
      "late correction during partition",
      { textOnly: true },
    );
    expect(lateReceipt).toMatchObject({ queued: true });

    // Reconnect and reconcile -> source retires AND forwards ONLY the late correction to destination!
    pair.loopback.setOffline(false);
    await pair.localDaemon["remoteProxies"].get("remote")!.connect();
    await pair.localDaemon.reconcileTeleportMoves("remote");

    expect(
      (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.some(
        (s) => s.id === sess.id,
      ),
    ).toBe(false);
    expect(
      pair.remoteDaemon.protocolManager.getQueueSnapshot(sess.id).map((m) => m.text),
    ).toEqual(["pre-export prompt", "late correction during partition"]);

    // Replaying reconcile MUST NOT duplicate either message!
    await pair.localDaemon.reconcileTeleportMoves("remote");
    expect(
      pair.remoteDaemon.protocolManager.getQueueSnapshot(sess.id).map((m) => m.text),
    ).toEqual(["pre-export prompt", "late correction during partition"]);
  });

  it("recovers cleanly on retry after an abandoned import staged a Claude transcript while still refusing unrelated pre-existing transcripts (Astra _28)", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-abandoned-")));
    const localHome = join(base, "home-local");
    const remoteHome = join(base, "home-remote");
    const localRepo = join(localHome, "work-retry");
    const remoteRepo = join(remoteHome, "work-retry");
    mkdirSync(localRepo, { recursive: true });

    const sess = makeClaudeSession({
      id: "s_retry",
      name: "miles-retry",
      cwd: localRepo,
      harnessSessionId: "sid-retry",
    });
    const unrelatedSess = makeClaudeSession({
      id: "s_unrelated",
      name: "miles-unrelated",
      cwd: localRepo,
      harnessSessionId: "sid-unrelated",
    });
    seedClaudeTranscript(localHome, localRepo, "sid-retry", "Retryable transcript");
    seedClaudeTranscript(localHome, localRepo, "sid-unrelated", "Source transcript");

    const pair = await createDaemonPair(base, {
      localState: { sessions: [sess, unrelatedSess] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    // 1. Interrupt import at onBeforeImportCommit AFTER Claude transcript has been written on target
    const remoteStagedPath = join(
      remoteHome,
      ".claude",
      "projects",
      encodeClaudeProjectKey(remoteRepo),
      "sid-retry.jsonl",
    );
    let sawStagedFileDuringAttempt1 = false;
    pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = () => {
      sawStagedFileDuringAttempt1 = existsSync(remoteStagedPath);
      throw new Error("Simulated interruption after staging transcript");
    };

    await expect(
      pair.localDaemon.teleportSession({
        target: sess.id,
        toHost: "remote",
        gitMode: "none",
      }),
    ).rejects.toThrow(/Simulated interruption after staging transcript/);
    expect(sawStagedFileDuringAttempt1).toBe(true);
    // Catch block cleaned up the staged transcript so it doesn't collide on retry!
    expect(existsSync(remoteStagedPath)).toBe(false);

    // 2. Also simulate a hard-crash orphan where the staged file remained on disk with stagedByTeleport: true
    seedClaudeTranscript(remoteHome, remoteRepo, "sid-retry", "Orphaned staged file");
    const remoteState = (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state;
    remoteState.teleportMoves = {
      ...(remoteState.teleportMoves ?? {}),
      [sess.id]: {
        moveId: "tp_orphan",
        sessionId: sess.id,
        sessionName: sess.name,
        sourceHost: "local",
        targetHost: "remote",
        fromGeneration: 0,
        toGeneration: 1,
        phase: "importing",
        stagedByTeleport: true,
        stagedTranscriptPath: remoteStagedPath,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    };

    // Normal retry (NO forceOverwrite!) MUST succeed cleanly over the orphaned staged file!
    pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = undefined;
    const retryRes = await pair.localDaemon.teleportSession({
      target: sess.id,
      toHost: "remote",
      gitMode: "none",
    });
    expect(retryRes.ok).toBe(true);
    expect(retryRes.moved[0]!.resumeMode).toBe("native");
    expect(readFileSync(remoteStagedPath, "utf8")).toContain("Retryable transcript");

    // 3. Unrelated pre-existing transcript on target MUST still be refused without forceOverwrite and left intact!
    const unrelatedRemotePath = seedClaudeTranscript(
      remoteHome,
      remoteRepo,
      "sid-unrelated",
      "PRE-EXISTING UNRELATED DATA",
    );
    await expect(
      pair.localDaemon.teleportSession({
        target: unrelatedSess.id,
        toHost: "remote",
        gitMode: "none",
      }),
    ).rejects.toThrow(/Existing Claude transcript found/i);
    expect(readFileSync(unrelatedRemotePath, "utf8")).toContain("PRE-EXISTING UNRELATED DATA");
  });

  it("refuses handleTeleportFinalize with mismatched moveId, mismatched expectedGeneration, or missing pendingTeleportMove (Astra _28)", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-guard-fin-")));
    const localHome = join(base, "home-local");
    const localRepo = join(localHome, "work-fin");
    mkdirSync(localRepo, { recursive: true });

    const liveSess = makeClaudeSession({
      id: "s_fin_live",
      name: "miles-fin",
      cwd: localRepo,
      harnessSessionId: "sid-fin",
    });
    const fencedSess = makeClaudeSession({
      id: "s_fin_fenced",
      name: "evans-fin",
      cwd: localRepo,
      harnessSessionId: "sid-fin-2",
      pendingTeleportMove: {
        moveId: "tp_expected",
        targetHost: "remote",
        nextGeneration: 2,
        phase: "exported",
      },
    });

    const pair = await createDaemonPair(base, {
      localState: { sessions: [liveSess, fencedSess] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    // 1. Live session with NO pendingTeleportMove refuses both commit and abort
    await expect(
      pair.localDaemon.teleportCoordinator.handleTeleportFinalize({
        sessionId: liveSess.id,
        moveId: "tp_bogus",
        action: "commit",
        expectedGeneration: 1,
      }),
    ).rejects.toThrow(/no pending teleport move/i);
    await expect(
      pair.localDaemon.teleportCoordinator.handleTeleportFinalize({
        sessionId: liveSess.id,
        moveId: "tp_bogus",
        action: "abort",
      }),
    ).rejects.toThrow(/no pending teleport move/i);
    expect(
      (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.some(
        (s) => s.id === liveSess.id,
      ),
    ).toBe(true);

    // 2. Fenced session refuses mismatched moveId (install active fence after initial connect)
    const liveFenced = (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === fencedSess.id,
    )!;
    liveFenced.pendingTeleportMove = {
      moveId: "tp_expected",
      targetHost: "remote",
      nextGeneration: 2,
      phase: "exported",
    };

    await expect(
      pair.localDaemon.teleportCoordinator.handleTeleportFinalize({
        sessionId: fencedSess.id,
        moveId: "tp_wrong_id",
        action: "commit",
        expectedGeneration: 2,
      }),
    ).rejects.toThrow(/moveId mismatch/i);
    await expect(
      pair.localDaemon.teleportCoordinator.handleTeleportFinalize({
        sessionId: fencedSess.id,
        moveId: "tp_wrong_id",
        action: "abort",
        expectedGeneration: 2,
      }),
    ).rejects.toThrow(/moveId mismatch/i);

    // 3. Fenced session refuses mismatched expectedGeneration
    await expect(
      pair.localDaemon.teleportCoordinator.handleTeleportFinalize({
        sessionId: fencedSess.id,
        moveId: "tp_expected",
        action: "commit",
        expectedGeneration: 99,
      }),
    ).rejects.toThrow(/generation mismatch/i);
    await expect(
      pair.localDaemon.teleportCoordinator.handleTeleportFinalize({
        sessionId: fencedSess.id,
        moveId: "tp_expected",
        action: "abort",
        expectedGeneration: 99,
      }),
    ).rejects.toThrow(/generation mismatch/i);

    // Fenced session MUST remain completely untouched after all rejected calls!
    const untouched = (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === fencedSess.id,
    );
    expect(untouched).toBeDefined();
    expect(untouched!.pendingTeleportMove?.moveId).toBe("tp_expected");
    expect(untouched!.pendingTeleportMove?.nextGeneration).toBe(2);
  });

  it("A14@6 (a): rollback on refused import preserves 3 private sends (including 2 identical) + 1 Board wakeup, and retry transfers all 4 once", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-a14a-")));
    const localHome = join(base, "home-local");
    const localRepo = join(localHome, "work-a14a");
    mkdirSync(localRepo, { recursive: true });

    const sess = makeClaudeSession({
      id: "s_a14a",
      name: "miles-a14a",
      cwd: localRepo,
      harnessSessionId: "sid-a14a",
    });
    seedClaudeTranscript(localHome, localRepo, "sid-a14a", "Initial transcript");

    const pair = await createDaemonPair(base, {
      localState: { sessions: [sess] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    // Attempt 1: during import before commit, 3 private sends (2 identical) + 1 Board wakeup arrive, then import fails!
    pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = async () => {
      const r1 = await pair.localDaemon.sendInputToSession(sess.id, "same text", { textOnly: true });
      const r2 = await pair.localDaemon.sendInputToSession(sess.id, "same text", { textOnly: true });
      const r3 = await pair.localDaemon.sendInputToSession(sess.id, "third distinct", { textOnly: true });
      const rw = await pair.localDaemon.sendWakeupToSession(sess.id, {
        id: "wk_a14a_1",
        channel: "core-sync",
        threadId: "th_a14a",
        messageId: "bm_a14a_1",
        reason: "human_reply",
        summary: "Board reply during failed import",
        receivedAt: "2026-12-08T11:00:00.000Z",
        isHuman: true,
      });
      expect(r1).toMatchObject({ queued: true });
      expect(r2).toMatchObject({ queued: true });
      expect(r3).toMatchObject({ queued: true });
      expect(rw).toMatchObject({ queued: true });
      throw new Error("Simulated refused import before commit");
    };

    await expect(
      pair.localDaemon.teleportSession({ target: sess.id, toHost: "remote", gitMode: "none" }),
    ).rejects.toThrow(/Simulated refused import before commit/);

    // Original source owner MUST retain all 3 private sends (both identical!) + 1 Board wakeup
    expect(
      pair.localDaemon.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text),
    ).toEqual(["same text", "same text", "third distinct"]);
    const localAfterAbort = (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === sess.id,
    )!;
    expect(localAfterAbort.pendingTeleportMove).toBeUndefined();
    expect(localAfterAbort.queuedWakeups.map((w) => w.messageId)).toEqual(["bm_a14a_1"]);

    // Ordinary retry transfers all 4 items strictly once to destination!
    pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = undefined;
    const retryRes = await pair.localDaemon.teleportSession({
      target: sess.id,
      toHost: "remote",
      gitMode: "none",
    });
    expect(retryRes.ok).toBe(true);
    expect(
      pair.remoteDaemon.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text),
    ).toEqual(["same text", "same text", "third distinct"]);
    const remoteAfterRetry = (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === sess.id,
    )!;
    expect(remoteAfterRetry.queuedWakeups.map((w) => w.messageId)).toEqual(["bm_a14a_1"]);
  });

  it("A14@6 (b): same Board messageId observed independently by both hosts across local -> remote -> local round trip yields strictly ONE wakeup", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-a14b-")));
    const localHome = join(base, "home-local");
    const localRepo = join(localHome, "work-a14b");
    mkdirSync(localRepo, { recursive: true });

    const sess = makeClaudeSession({
      id: "s_a14b",
      name: "miles-a14b",
      cwd: localRepo,
      harnessSessionId: "sid-a14b",
      desiredState: "running",
      status: "completed",
    });
    seedClaudeTranscript(localHome, localRepo, "sid-a14b", "Round-trip dedupe");

    const pair = await createDaemonPair(base, {
      localState: { sessions: [sess] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    // During local -> remote, local observes Board message `bm_shared_42` with wakeup ID `wk_loc_1`
    pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = async () => {
      await pair.localDaemon.sendWakeupToSession(sess.id, {
        id: "wk_loc_1",
        channel: "core-sync",
        threadId: "th_shared",
        messageId: "bm_shared_42",
        reason: "mention",
        summary: "Shared Board post",
        receivedAt: "2026-12-08T11:01:00.000Z",
        isHuman: true,
      });
    };

    const res1 = await pair.localDaemon.teleportSession({
      target: sess.id,
      toHost: "remote",
      gitMode: "none",
    });
    expect(res1.ok).toBe(true);

    // Remote router independently observes the EXACT SAME Board message `bm_shared_42` with a brand-new wakeup ID!
    const dupOnRemote = await pair.remoteDaemon.sendWakeupToSession(sess.id, {
      id: "wk_rem_99",
      channel: "core-sync",
      threadId: "th_shared",
      messageId: "bm_shared_42",
      reason: "mention",
      summary: "Shared Board post",
      receivedAt: "2026-12-08T11:01:02.000Z",
      isHuman: true,
    });
    expect(dupOnRemote.queued).toBe(false);
    expect(dupOnRemote.delivered).toBe(false);

    const remoteSess = (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === sess.id,
    )!;
    expect(remoteSess.queuedWakeups.map((w) => w.messageId)).toEqual(["bm_shared_42"]);

    // Now teleport BACK remote -> local, and have local observe `bm_shared_42` AGAIN with yet another wakeup ID!
    pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = undefined;
    const res2 = await pair.localDaemon.teleportSession({
      target: sess.id,
      toHost: "local",
      gitMode: "none",
    });
    expect(res2.ok).toBe(true);

    const dupBackOnLocal = await pair.localDaemon.sendWakeupToSession(sess.id, {
      id: "wk_loc_again",
      channel: "core-sync",
      threadId: "th_shared",
      messageId: "bm_shared_42",
      reason: "mention",
      summary: "Shared Board post",
      receivedAt: "2026-12-08T11:01:05.000Z",
      isHuman: true,
    });
    expect(dupBackOnLocal.queued).toBe(false);
    expect(dupBackOnLocal.delivered).toBe(false);

    const localSess = (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === sess.id,
    )!;
    expect(localSess.queuedWakeups).toHaveLength(1);
    expect(localSess.queuedWakeups[0]!.messageId).toBe("bm_shared_42");
  });

  it("A14@6 (c): private correction and Board wakeup arriving while handleTeleportFinalize awaits tmux.hasSession both arrive once on destination", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-a14c-")));
    const localHome = join(base, "home-local");
    const localRepo = join(localHome, "work-a14c");
    mkdirSync(localRepo, { recursive: true });

    const sess = makeClaudeSession({
      id: "s_a14c",
      name: "miles-a14c",
      cwd: localRepo,
      harnessSessionId: "sid-a14c",
    });
    seedClaudeTranscript(localHome, localRepo, "sid-a14c", "Finalize race");

    const pair = await createDaemonPair(base, {
      localState: { sessions: [sess] },
    });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    // Intercept `localDaemon.tmux.hasSession` during finalize (2nd call: 1st is during export, 2nd is during finalize!)
    let hasSessionCalls = 0;
    const origHasSession = pair.localDaemon.tmux.hasSession.bind(pair.localDaemon.tmux);
    let midFinalizeInputReceipt: { queued: boolean } | undefined;
    let midFinalizeWakeupReceipt: { queued: boolean } | undefined;

    pair.localDaemon.tmux.hasSession = async (name: string) => {
      hasSessionCalls += 1;
      if (hasSessionCalls === 2) {
        // Inject private correction + Board wakeup RIGHT INSIDE handleTeleportFinalize's await!
        midFinalizeInputReceipt = await pair.localDaemon.sendInputToSession(
          sess.id,
          "arrived during tmux.hasSession",
          { textOnly: true },
        );
        midFinalizeWakeupReceipt = await pair.localDaemon.sendWakeupToSession(sess.id, {
          id: "wk_tmux_race",
          channel: "core-sync",
          threadId: "th_tmux",
          messageId: "bm_tmux_race",
          reason: "human_reply",
          summary: "Wakeup during finalize tmux check",
          receivedAt: "2026-12-08T11:02:00.000Z",
          isHuman: true,
        });
      }
      return origHasSession(name);
    };

    const res = await pair.localDaemon.teleportSession({
      target: sess.id,
      toHost: "remote",
      gitMode: "none",
    });
    expect(res.ok).toBe(true);
    expect(hasSessionCalls).toBeGreaterThanOrEqual(2);
    expect(midFinalizeInputReceipt).toMatchObject({ queued: true });
    expect(midFinalizeWakeupReceipt).toMatchObject({ queued: true });

    // Both arrivals MUST land strictly once on destination and source outbox MUST be empty!
    expect(
      pair.remoteDaemon.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text),
    ).toEqual(["arrived during tmux.hasSession"]);
    const remoteSess = (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
      (s) => s.id === sess.id,
    )!;
    expect(remoteSess.queuedWakeups.map((w) => w.messageId)).toEqual(["bm_tmux_race"]);
    expect(
      (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id],
    ).toBeUndefined();
  });

  it("A14@6 (d): remote -> local return trip with pass, drop-before, and drop-after (including full daemon pair restart from disk) delivers 'bring this home' strictly once and drains remote outbox", async () => {
    for (const mode of ["pass", "drop-before", "drop-after"] as const) {
      const base = realpathSync(mkdtempSync(join("/tmp", `hq2-tp-a14d-${mode}-`)));
      const localHome = join(base, "home-local");
      const remoteHome = join(base, "home-remote");
      const remoteRepo = join(remoteHome, "work-return");
      mkdirSync(remoteRepo, { recursive: true });

      const sess = makeClaudeSession({
        id: `s_ret_${mode}`,
        name: `miles-ret-${mode}`,
        host: "remote",
        cwd: remoteRepo,
        harnessSessionId: `sid-ret-${mode}`,
        teleport: {
          fromHost: "local",
          fromCwd: join(localHome, "work-return"),
          teleportedAt: "2026-12-08T10:00:00.000Z",
          generation: 1,
          moveId: "tp_initial",
          resumeMode: "native",
        },
      });
      seedClaudeTranscript(remoteHome, remoteRepo, `sid-ret-${mode}`, "On remote host");

      let faultFired = false;
      const pair = await createDaemonPair(base, {
        remoteState: { sessions: [sess] },
        onRpc: (method) => {
          if (method === "session.teleportFinalize" && mode !== "pass" && !faultFired) {
            faultFired = true;
            if (mode === "drop-before") {
              pair.loopback.setOffline(true);
            }
            return mode;
          }
          return "pass";
        },
      });

      const registerCleanup = (
        dLocal: Hq2Daemon,
        dRemote: Hq2Daemon,
        removeDir: boolean,
      ) => {
        cleanups.push(async () => {
          await dLocal.shutdown({ stopSessions: true });
          await dRemote.shutdown({ stopSessions: true });
          if (removeDir) rmSync(base, { recursive: true, force: true });
        });
      };

      // Inject "bring this home" on REMOTE source while LOCAL target is in onBeforeImportCommit!
      pair.localDaemon.teleportCoordinator.onBeforeImportCommit = async () => {
        const rec = await pair.remoteDaemon.sendInputToSession(sess.id, "bring this home", {
          textOnly: true,
        });
        expect(rec).toMatchObject({ queued: true });
      };

      if (mode === "pass") {
        registerCleanup(pair.localDaemon, pair.remoteDaemon, true);
        const res = await pair.localDaemon.teleportSession({
          target: sess.id,
          toHost: "local",
          gitMode: "none",
        });
        expect(res.ok).toBe(true);
        expect(
          pair.localDaemon.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text),
        ).toEqual(["bring this home"]);
        expect(
          (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions.some(
            (s) => s.id === sess.id,
          ),
        ).toBe(false);
        expect(
          (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id],
        ).toBeUndefined();
      } else if (mode === "drop-before") {
        registerCleanup(pair.localDaemon, pair.remoteDaemon, true);
        await expect(
          pair.localDaemon.teleportSession({
            target: sess.id,
            toHost: "local",
            gitMode: "none",
          }),
        ).rejects.toThrow();

        // Local already owns gen 2; remote never ran finalize yet -> reconnect + reconcile drains it!
        pair.loopback.setOffline(false);
        await pair.localDaemon["remoteProxies"].get("remote")!.connect();
        await pair.localDaemon.reconcileTeleportMoves("remote");

        expect(
          pair.localDaemon.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text),
        ).toEqual(["bring this home"]);
        expect(
          (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions.some(
            (s) => s.id === sess.id,
          ),
        ).toBe(false);
        expect(
          (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id],
        ).toBeUndefined();
      } else {
        // mode === "drop-after": remote ALREADY ran finalize, spliced session out, persisted committed outbox,
        // then ack dropped! Now perform a FULL DAEMON PAIR RESTART FROM DISK before reconnecting!
        await expect(
          pair.localDaemon.teleportSession({
            target: sess.id,
            toHost: "local",
            gitMode: "none",
          }),
        ).rejects.toThrow();

        // Verify remote retired the session AND persisted the outbox on disk before shutdown!
        expect(
          (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.sessions.some(
            (s) => s.id === sess.id,
          ),
        ).toBe(false);
        expect(
          (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id]?.outbox?.length,
        ).toBe(1);

        // Shut down BOTH daemons cleanly and restart brand-new daemon instances from the same disk state!
        await pair.localDaemon.shutdown({ stopSessions: true });
        await pair.remoteDaemon.shutdown({ stopSessions: true });

        const restartedRemote = new Hq2Daemon({
          hq2Home: pair.remoteHq2Home,
          homeDir: remoteHome,
          hostAlias: "remote",
          registry: createFakeRegistry(),
          tmux: new TmuxController({
            socketName: `hq2-tp-rem-r2-${process.pid}-${Date.now()}`,
            hq2Home: pair.remoteHq2Home,
          }),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          watchdogIntervalMs: 60_000,
          wakeupFlushDelayMs: 60_000,
        });
        const restartedLoopback = createLoopbackTransport(restartedRemote);
        const restartedLocal = new Hq2Daemon({
          hq2Home: pair.localHq2Home,
          homeDir: localHome,
          hostAlias: "local",
          registry: createFakeRegistry(),
          tmux: new TmuxController({
            socketName: `hq2-tp-loc-r2-${process.pid}-${Date.now()}`,
            hq2Home: pair.localHq2Home,
          }),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          watchdogIntervalMs: 60_000,
          wakeupFlushDelayMs: 60_000,
          spawnRemoteTransport: restartedLoopback.spawnTransport,
        });
        registerCleanup(restartedLocal, restartedRemote, true);

        await restartedRemote.start({ listenSocket: false });
        await restartedLocal.start({ listenSocket: false });

        // Wait for auto-connect triggered by `restartedLocal.start()` (or connect if still offline)
        const proxy = restartedLocal["remoteProxies"].get("remote")!;
        const connectDeadline = Date.now() + 5_000;
        while (proxy.state.status !== "connected" && Date.now() < connectDeadline) {
          if (proxy.state.status === "offline" || proxy.state.status === "error") {
            await proxy.connect();
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        await restartedLocal.reconcileTeleportMoves("remote");

        expect(
          restartedLocal.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text),
        ).toEqual(["bring this home"]);
        expect(
          (restartedRemote as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id],
        ).toBeUndefined();

        // Repeated reconcile is strictly idempotent (zero duplicate delivery)
        await restartedLocal.reconcileTeleportMoves("remote");
        expect(
          restartedLocal.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text),
        ).toEqual(["bring this home"]);
      }
    }
  });

  it("15. Preserves destination-accepted arrivals across import commit, import abort, and offline reconnect bounce-back (A14@7)", async () => {
    for (const mode of ["commit", "abort", "abort-after-disconnect"] as const) {
      const base = realpathSync(mkdtempSync(join("/tmp", `hq2-tp-target-in-${mode}-`)));
      const localHome = join(base, "home-local");
      const localRepo = join(localHome, "git", "demo-app");
      mkdirSync(localRepo, { recursive: true });

      const sess = makeClaudeSession({ cwd: localRepo });
      seedClaudeTranscript(localHome, localRepo, sess.harnessSessionId!);

      let dropReconcileOnce = mode === "abort-after-disconnect";
      const pair = await createDaemonPair(base, {
        localState: { sessions: [sess] },
        onRpc: (method) => {
          if (dropReconcileOnce && method === "session.teleportReconcile") {
            dropReconcileOnce = false;
            return "drop-before";
          }
          return "pass";
        },
      });
      cleanups.push(async () => {
        await pair.localDaemon.shutdown({ stopSessions: true });
        await pair.remoteDaemon.shutdown({ stopSessions: true });
        rmSync(base, { recursive: true, force: true });
      });

      const boardWakeup = {
        id: `w-import-${mode}`,
        messageId: `msg-import-${mode}`,
        threadId: "thread-import",
        channel: "hq/test",
        reason: "human_reply" as const,
        summary: "destination-side Board reply",
        author: "meir",
        receivedAt: new Date().toISOString(),
      };
      const receipts: boolean[] = [];

      pair.remoteDaemon.teleportCoordinator.onBeforeImportCommit = async () => {
        receipts.push(
          (await pair.remoteDaemon.sendInputToSession(sess.id, "target correction", { textOnly: true }))
            .queued,
        );
        receipts.push((await pair.remoteDaemon.sendWakeupToSession(sess.id, boardWakeup)).queued);
        if (mode !== "commit") {
          throw new Error("simulated import failure");
        }
      };

      const movePromise = pair.localDaemon.teleportSession({
        target: sess.id,
        toHost: "remote",
        gitMode: "none",
      });
      if (mode === "commit") {
        await expect(movePromise).resolves.toMatchObject({ ok: true });
      } else {
        await expect(movePromise).rejects.toThrow(/simulated import failure/);
      }

      if (mode === "abort-after-disconnect") {
        const proxy = pair.localDaemon["remoteProxies"].get("remote")!;
        await proxy.connect();
      }
      await pair.localDaemon.reconcileRemoteHost("remote");

      const owner = mode === "commit" ? pair.remoteDaemon : pair.localDaemon;
      expect(receipts).toEqual([true, true]);
      expect(owner.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text)).toEqual([
        "target correction",
      ]);
      expect(
        (owner as unknown as { state: Hq2DaemonState }).state.sessions
          .find((s) => s.id === sess.id)
          ?.queuedWakeups.map((w) => w.messageId),
      ).toEqual([boardWakeup.messageId]);
      expect(
        (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id],
      ).toBeUndefined();
      expect(
        (pair.localDaemon as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id],
      ).toBeUndefined();
    }
  });

  it("16. Retains acknowledged teleported private corrections on a stopped owner across graceful daemon restart without starting it (A14@7)", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-stopped-restart-")));
    const localHome = join(base, "home-local");
    const remoteHome = join(base, "home-remote");
    const localRepo = join(localHome, "git", "demo-app");
    mkdirSync(localRepo, { recursive: true });

    const sess = makeClaudeSession({
      cwd: localRepo,
      desiredState: "stopped",
      status: "stopped",
    });
    seedClaudeTranscript(localHome, localRepo, sess.harnessSessionId!);

    const pair = await createDaemonPair(base, { localState: { sessions: [sess] } });

    // Move local -> remote, then return remote -> local while a late private correction arrives on remote
    await pair.localDaemon.teleportSession({ target: sess.id, toHost: "remote", gitMode: "none" });
    pair.localDaemon.teleportCoordinator.onBeforeImportCommit = async () => {
      const res = await pair.remoteDaemon.sendInputToSession(sess.id, "keep after restart", {
        textOnly: true,
      });
      expect(res.queued).toBe(true);
    };
    await pair.localDaemon.teleportSession({ target: sess.id, toHost: "local", gitMode: "none" });

    expect(pair.localDaemon.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text)).toEqual([
      "keep after restart",
    ]);
    expect(
      (pair.remoteDaemon as unknown as { state: Hq2DaemonState }).state.teleportMoves?.[sess.id],
    ).toBeUndefined();

    // Graceful restart of local daemon from disk (stopped owner)
    await pair.localDaemon.shutdown({ stopSessions: false });
    await pair.remoteDaemon.shutdown({ stopSessions: false });

    const restartedLocal = new Hq2Daemon({
      hq2Home: pair.localHq2Home,
      homeDir: localHome,
      hostAlias: "local",
      registry: createFakeRegistry(),
      tmux: new TmuxController({
        socketName: `hq2-tp-stopped-loc-${process.pid}-${Date.now()}`,
        hq2Home: pair.localHq2Home,
      }),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      wakeupFlushDelayMs: 60_000,
    });
    cleanups.push(async () => {
      await restartedLocal.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    await restartedLocal.start({ listenSocket: false });
    const restoredSession = restartedLocal.getSnapshot().sessions.find((s) => s.id === sess.id)!;
    expect(restoredSession.desiredState).toBe("stopped");
    expect(restoredSession.status).toBe("stopped");
    expect(restartedLocal.protocolManager.getQueueSnapshot(sess.id).map((q) => q.text)).toEqual([
      "keep after restart",
    ]);
    expect(restoredSession.queuedMessagesCount).toBe(1);
    expect(restartedLocal.protocolManager.isBusy(sess.id)).toBe(false);
    // Keep remoteHome variable referenced so linter/ts stays happy
    expect(remoteHome.length).toBeGreaterThan(0);
  });

  it("17. Daemon refuses every session.teleport* RPC from agent, assistant, or work callers (operator-only guard)", async () => {
    const base = realpathSync(mkdtempSync(join("/tmp", "hq2-tp-op-only-")));
    const localHome = join(base, "home-local");
    const localRepo = join(localHome, "git", "demo-app");
    mkdirSync(localRepo, { recursive: true });

    const sess = makeClaudeSession({ cwd: localRepo });
    const pair = await createDaemonPair(base, { localState: { sessions: [sess] } });
    cleanups.push(async () => {
      await pair.localDaemon.shutdown({ stopSessions: true });
      await pair.remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    const methods = [
      "session.teleport",
      "session.teleportProbe",
      "session.teleportExport",
      "session.teleportImport",
      "session.teleportFinalize",
      "session.teleportListPendingMoves",
      "session.teleportDeliverOutbox",
      "session.teleportAckOutbox",
      "session.teleportReconcile",
    ] as const;

    for (const method of methods) {
      await expect(
        pair.localDaemon.handleRpcRequest(method, {
          target: sess.id,
          toHost: "remote",
          callerSessionId: "s_miles",
        }),
      ).rejects.toThrow(/Refused to run `session\.teleport.*` from an agent session.*operator/i);

      await expect(
        pair.localDaemon.handleRpcRequest(method, {
          callerSessionKind: "work",
        }),
      ).rejects.toThrow(/Refused to run `session\.teleport.*` from an agent session/i);

      await expect(
        pair.localDaemon.handleRpcRequest(method, {
          callerProfile: "hq2-improve-neon",
        }),
      ).rejects.toThrow(/Refused to run `session\.teleport.*` from an agent session/i);
    }

    // Operator call (no callerSessionId/Kind/Profile) still works normally!
    const pending = await pair.localDaemon.handleRpcRequest("session.teleportListPendingMoves", {});
    expect(Array.isArray(pending)).toBe(true);
  });
});
