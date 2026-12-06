import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import { Hq2Client } from "../src/daemon/client.js";
import { Ide2BridgeManager, resolveIde2Binary } from "../src/daemon/ide2-bridge.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController, TmuxSessionInfo } from "../src/daemon/tmux.js";
import { getOperatorViewerPrefPath } from "../src/daemon/viewer-pref.js";
import type { AgentSession, Hq2Config, Hq2DaemonState, Team } from "../src/shared/protocol.js";

const IDE2_WEB_BIN =
  process.env.HQ2_IDE2_TEST_BIN?.trim() ||
  resolve(import.meta.dirname, "../../ide2-web/bin/ide2.mjs");

class FakeChildProcess extends EventEmitter {
  readonly stdin: PassThrough | null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly writtenLines: string[] = [];

  constructor(hasStdin: boolean) {
    super();
    this.stdin = hasStdin ? new PassThrough() : null;
    if (this.stdin) {
      let buf = "";
      this.stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            this.writtenLines.push(line);
            this.emit("stdin-line", line);
          }
        }
      });
    }
  }

  emitStdout(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  finish(code = 0): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, null);
  }

  kill(_signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.finish(0);
    return true;
  }
}

/**
 * Remaps every working directory (`cwd` and `repoRoot`) in a copied daemon state into an
 * isolated scratch directory, preserving which agents share the same checkout so pre-launch
 * files and boot recovery can be rehearsed safely without touching any real repository (519).
 */
function remapStateWorkingDirectories(
  state: Hq2DaemonState,
  scratchRoot: string,
): { remapped: Hq2DaemonState; dirMap: Map<string, string> } {
  const dirMap = new Map<string, string>();
  let nextIdx = 0;

  const mapDir = (raw?: string): string | undefined => {
    if (!raw) return raw;
    const existing = dirMap.get(raw);
    if (existing) return existing;
    const mapped = join(scratchRoot, `ws-${nextIdx++}`);
    mkdirSync(mapped, { recursive: true });
    dirMap.set(raw, mapped);
    return mapped;
  };

  const remapped: Hq2DaemonState = {
    ...state,
    teams: state.teams.map((t) => ({
      ...t,
      cwd: mapDir(t.cwd),
      repoRoot: mapDir(t.repoRoot),
    })),
    sessions: state.sessions.map((s) => ({
      ...s,
      cwd: mapDir(s.cwd)!,
      repoRoot: mapDir(s.repoRoot),
    })),
  };

  return { remapped, dirMap };
}

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  const name = overrides.name ?? "agent";
  return {
    id: overrides.id ?? `sess-${name}`,
    name,
    host: "local",
    harness: "claude",
    settings: { permissions: "auto" },
    cwd: "/original/repo/default",
    repoRoot: "/original/repo/default",
    tmuxSession: overrides.tmuxSession ?? `hq2-${name}`,
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-01T10:00:00.000Z",
    lastActivityAt: "2026-12-06T12:00:00.000Z",
    ...overrides,
  };
}

describe("Cutover startup rehearsal, persisted ide2Bin setting, and fallback badge", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const savedEnv = {
    HOME: process.env.HOME,
    HQ2_HOME: process.env.HQ2_HOME,
    HQ2_PREVIEW: process.env.HQ2_PREVIEW,
    HQ2_IDE2_BIN: process.env.HQ2_IDE2_BIN,
    HQ2_VIEWER_PREF_PATH: process.env.HQ2_VIEWER_PREF_PATH,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    HQ2_SESSION_ID: process.env.HQ2_SESSION_ID,
    HQ2_BOARD_PROFILE: process.env.HQ2_BOARD_PROFILE,
    HQ2_SESSION_KIND: process.env.HQ2_SESSION_KIND,
  };

  afterEach(async () => {
    for (const key of [
      "HOME",
      "HQ2_HOME",
      "HQ2_PREVIEW",
      "HQ2_IDE2_BIN",
      "HQ2_VIEWER_PREF_PATH",
      "XDG_CONFIG_HOME",
      "HQ2_SESSION_ID",
      "HQ2_BOARD_PROFILE",
      "HQ2_SESSION_KIND",
    ] as const) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("rehearses full daemon boot on a realistic copied fleet without launching real processes or touching original cwds (517 & 519)", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-rehearsal-home-"));
    const scratchRoot = mkdtempSync(join(tmpdir(), "hq2-rehearsal-cwds-"));
    cleanups.push(
      () => rmSync(hq2Home, { recursive: true, force: true }),
      () => rmSync(scratchRoot, { recursive: true, force: true }),
    );

    const paymentsTeam: Team = {
      id: "team-payments",
      name: "payments",
      templateName: "jam",
      boardChannel: "hq/payments",
      cwd: "/original/repos/payments",
      repoRoot: "/original/repos/payments",
      createdAt: "2026-12-01T10:00:00.000Z",
    };
    const infraTeam: Team = {
      id: "team-infra",
      name: "infra",
      templateName: "delivery",
      boardChannel: "hq/infra",
      cwd: "/original/repos/infra",
      repoRoot: "/original/repos/infra",
      createdAt: "2026-12-01T10:00:00.000Z",
    };

    const legacyState: Hq2DaemonState = {
      version: 1,
      teams: [paymentsTeam, infraTeam],
      hosts: [],
      sessions: [
        // payments team (all three share /original/repos/payments)
        makeSession({
          id: "s-ella",
          name: "ella",
          teamId: "team-payments",
          boardProfile: "payments-ella",
          harness: "claude",
          runtimeMode: "protocol",
          desiredState: "running",
          status: "completed",
          harnessSessionId: "claude-ella-1",
          cwd: "/original/repos/payments",
          repoRoot: "/original/repos/payments",
        }),
        makeSession({
          id: "s-wayne",
          name: "wayne",
          teamId: "team-payments",
          boardProfile: "payments-wayne",
          harness: "codex",
          runtimeMode: "protocol",
          desiredState: "running",
          status: "working", // mid-turn when previous daemon exited
          harnessSessionId: "codex-wayne-1",
          cwd: "/original/repos/payments",
          repoRoot: "/original/repos/payments",
          queuedMessagesCount: 1,
          queuedWakeups: [
            {
              id: "w-wayne-1",
              threadId: "thr-pay-1",
              channel: "hq/payments",
              reason: "mention",
              summary: "Please check retry jitter",
              receivedAt: "2026-12-06T12:01:00.000Z",
            },
          ],
        }),
        makeSession({
          id: "s-miles",
          name: "miles",
          teamId: "team-payments",
          boardProfile: "payments-miles",
          harness: "claude",
          runtimeMode: "interactive",
          desiredState: "running",
          status: "completed",
          tmuxSession: "hq2-payments-miles",
          harnessSessionId: "claude-miles-99",
          harnessSessionPersisted: true,
          cwd: "/original/repos/payments",
          repoRoot: "/original/repos/payments",
        }),
        // infra team (both share /original/repos/infra)
        makeSession({
          id: "s-nova",
          name: "nova",
          teamId: "team-infra",
          boardProfile: "infra-nova",
          harness: "claude",
          runtimeMode: "interactive",
          desiredState: "running",
          status: "completed",
          tmuxSession: "hq2-infra-nova",
          attachedClients: 1, // human attached -> must hold wakeups & preserve live pane
          cwd: "/original/repos/infra",
          repoRoot: "/original/repos/infra",
          queuedWakeups: [
            {
              id: "w-nova-1",
              threadId: "thr-infra-1",
              channel: "hq/infra",
              reason: "mention",
              summary: "Wait until user detaches",
              receivedAt: "2026-12-06T12:02:00.000Z",
            },
          ],
        }),
        makeSession({
          id: "s-sage",
          name: "sage",
          teamId: "team-infra",
          boardProfile: "infra-sage",
          harness: "claude",
          runtimeMode: "interactive",
          desiredState: "stopped",
          status: "stopped",
          tmuxSession: "hq2-infra-sage",
          queuedMessagesCount: 2, // stale counter on stopped session -> must be cleared
          cwd: "/original/repos/infra",
          repoRoot: "/original/repos/infra",
        }),
        // standalone sessions
        makeSession({
          id: "s-solo-proto",
          name: "solo-proto",
          harness: "claude",
          runtimeMode: "protocol",
          desiredState: "running",
          status: "completed",
          harnessSessionId: "claude-solo-1",
          cwd: "/original/repos/sandbox",
          repoRoot: "/original/repos/sandbox",
        }),
        makeSession({
          id: "s-solo-perm",
          name: "solo-perm",
          harness: "codex",
          runtimeMode: "interactive",
          desiredState: "running",
          status: "waiting_for_input",
          tmuxSession: "hq2-solo-perm",
          attachedClients: 0,
          cwd: "/original/repos/sandbox",
          repoRoot: "/original/repos/sandbox",
          queuedWakeups: [
            {
              id: "w-perm-1",
              threadId: "thr-perm-1",
              channel: "hq/solo",
              reason: "mention",
              summary: "Hold while permission dialog is visible",
              receivedAt: "2026-12-06T12:03:00.000Z",
            },
          ],
        }),
        makeSession({
          id: "s-solo-stopped",
          name: "solo-stopped",
          harness: "claude",
          runtimeMode: "protocol",
          desiredState: "stopped",
          status: "stopped",
          cwd: "/original/repos/sandbox",
          repoRoot: "/original/repos/sandbox",
        }),
        // built-in assistant
        makeSession({
          id: "s-assistant",
          name: "hq2-assistant",
          kind: "assistant",
          harness: "claude",
          runtimeMode: "protocol",
          desiredState: "running",
          status: "completed",
          cwd: "/original/repos/payments",
          repoRoot: "/original/repos/payments",
        }),
      ],
      protocolQueues: {
        "s-wayne": [
          {
            text: "Queued follow-up for wayne after restart",
            source: { kind: "human" },
            queuedAt: "2026-12-06T12:04:00.000Z",
          },
        ],
        "s-sage": [
          {
            text: "Must be dropped because sage is stopped",
            source: { kind: "human" },
            queuedAt: "2026-12-06T12:04:00.000Z",
          },
        ],
      },
    };

    const { remapped, dirMap } = remapStateWorkingDirectories(legacyState, scratchRoot);
    // Shared working directories are preserved across teammates
    expect(remapped.sessions.find((s) => s.id === "s-ella")!.cwd).toBe(
      remapped.sessions.find((s) => s.id === "s-wayne")!.cwd,
    );
    expect(remapped.sessions.find((s) => s.id === "s-ella")!.cwd).toBe(
      remapped.sessions.find((s) => s.id === "s-miles")!.cwd,
    );
    expect(remapped.sessions.find((s) => s.id === "s-nova")!.cwd).toBe(
      remapped.sessions.find((s) => s.id === "s-sage")!.cwd,
    );

    // Write legacy state.json, config.json, and queue carryover file to isolated hq2Home
    writeFileSync(join(hq2Home, "state.json"), JSON.stringify(remapped, null, 2), "utf8");
    const initialConfig: Hq2Config = {
      defaultHarness: "claude",
    };
    writeFileSync(join(hq2Home, "config.json"), JSON.stringify(initialConfig, null, 2), "utf8");
    writeFileSync(
      join(hq2Home, "queue-carryover.json"),
      JSON.stringify(
        {
          version: 1,
          queues: {
            "s-solo-proto": ["Carryover follow-up for solo-proto"],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Recording mocks — ZERO real tmux processes, ZERO real CLI spawns
    const liveTmuxSessions = new Map<string, TmuxSessionInfo>([
      [
        "hq2-infra-nova",
        {
          name: "hq2-infra-nova",
          attachedClients: 1,
          paneDead: false,
          panePid: 4001,
        },
      ],
      [
        "hq2-solo-perm",
        {
          name: "hq2-solo-perm",
          attachedClients: 0,
          paneDead: false,
          panePid: 4002,
        },
      ],
    ]);

    const tmuxCreateCalls: Array<{ name: string; cwd: string; command: string }> = [];
    const tmuxSendTextCalls: Array<{ name: string; text: string }> = [];
    const fakeTmux = {
      socketName: "hq2-rehearsal",
      listSessions: async () => [...liveTmuxSessions.values()],
      hasSession: async (name: string) => liveTmuxSessions.has(name),
      createSession: async (opts: { name: string; cwd: string; command: string }) => {
        tmuxCreateCalls.push({ name: opts.name, cwd: opts.cwd, command: opts.command });
        liveTmuxSessions.set(opts.name, {
          name: opts.name,
          attachedClients: 0,
          paneDead: false,
          panePid: 5000 + tmuxCreateCalls.length,
        });
      },
      killSession: async (name: string) => {
        liveTmuxSessions.delete(name);
      },
      capturePane: async (name: string) => {
        if (name === "hq2-solo-perm") {
          return "Bash: git push origin feat/rehearsal\nDo you want to proceed?\n❯ 1. Yes, allow once\n  2. No\nEnter to confirm · Esc to cancel";
        }
        return "❯ ";
      },
      sendText: async (name: string, text: string) => {
        tmuxSendTextCalls.push({ name, text });
      },
      sendKey: async () => {},
      setWaitingBanner: async () => {},
      setSessionOption: async () => {},
      setSessionEnv: async () => {},
      getPaneCurrentPath: async () => null,
    } as unknown as TmuxController;

    const protocolSpawns: Array<{
      cmd: string;
      args: string[];
      cwd: string;
      stdinLines: string[];
    }> = [];
    const spawnProtocolProcess: SpawnProcessFn = (cmd, args, opts) => {
      const record = { cmd, args: [...args], cwd: opts.cwd, stdinLines: [] as string[] };
      protocolSpawns.push(record);
      const child = new FakeChildProcess(opts.stdio[0] === "pipe");
      if (opts.stdio[0] === "pipe") {
        child.on("stdin-line", (line: string) => {
          record.stdinLines.push(line);
          child.emitStdout({
            type: "result",
            subtype: "success",
            session_id: "rehearsed-session",
            result: "Rehearsed protocol turn ack",
          });
        });
      } else {
        // Codex / one-shot protocol driver emits JSON lines and exits cleanly
        setTimeout(() => {
          child.emitStdout({ type: "thread.started", thread_id: "codex-wayne-1" });
          child.emitStdout({
            type: "item.completed",
            item: { type: "agent_message", text: "Rehearsed codex turn ack" },
          });
          child.emitStdout({ type: "turn.completed" });
          child.finish(0);
        }, 5);
      }
      return child as unknown as ChildProcess;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: fakeTmux,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      wakeupFlushDelayMs: 25,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    await daemon.start({ listenSocket: false });
    // Let restored protocol queue drains and any erroneous wakeup timers settle
    await new Promise((r) => setTimeout(r, 80));

    // 1. Exact tmux boot recovery inventory:
    //    - ONLY `miles` (dead interactive + desiredState: running) is respawned via --resume
    //    - `nova` & `solo-perm` (already live tmux panes) are preserved untouched
    //    - `sage` (stopped) and all protocol sessions never spawn tmux panes
    expect(tmuxCreateCalls).toHaveLength(1);
    expect(tmuxCreateCalls[0]!.name).toBe("hq2-payments-miles");
    expect(tmuxCreateCalls[0]!.command).toContain("claude-miles-99");
    expect(tmuxCreateCalls[0]!.command).toContain("Session restored after machine restart.");
    expect(tmuxCreateCalls[0]!.cwd.startsWith(scratchRoot)).toBe(true);

    // 2. Exact protocol queue restoration & drain inventory:
    //    - ONLY `wayne` (persisted protocolQueues) and `solo-proto` (carryover) spawned protocol turns
    //    - Idle `ella`, `assistant`, and stopped `sage`/`solo-stopped` did NOT launch
    expect(protocolSpawns).toHaveLength(2);
    for (const call of protocolSpawns) {
      expect(call.cwd.startsWith(scratchRoot)).toBe(true);
    }
    const codexDrain = protocolSpawns.find((c) => c.cmd.includes("codex"));
    const claudeDrain = protocolSpawns.find((c) => c.cmd.includes("claude"));
    expect(codexDrain).toBeDefined();
    expect(codexDrain!.cwd).toBe(dirMap.get("/original/repos/payments"));
    expect(claudeDrain).toBeDefined();
    expect(claudeDrain!.cwd).toBe(dirMap.get("/original/repos/sandbox"));
    expect(claudeDrain!.stdinLines.join("\n")).toContain("Carryover follow-up for solo-proto");

    // Pre-launch files for Codex team rules landed ONLY inside the remapped scratch directory (519),
    // and queue-carryover.json was consumed & renamed so it can never be imported twice.
    expect(existsSync(join(hq2Home, "queue-carryover.json"))).toBe(false);
    expect(existsSync(join(hq2Home, "queue-carryover.imported.json"))).toBe(true);
    expect(existsSync("/original/repos/payments")).toBe(false);
    expect(existsSync("/original/repos/infra")).toBe(false);
    expect(existsSync("/original/repos/sandbox")).toBe(false);

    // Stale queue counter on stopped `sage` was cleared
    const snap = daemon.getSnapshot();
    const sageAfter = snap.sessions.find((s) => s.id === "s-sage")!;
    expect(sageAfter.status).toBe("stopped");
    expect(sageAfter.queuedMessagesCount ?? 0).toBe(0);

    // 3. Permission & attach safety (Core Invariant #4):
    //    - `nova` (attachedClients: 1) and `solo-perm` (waiting_for_input in pane) HOLD their queuedWakeups
    //    - ZERO tmux sendText calls occurred
    expect(tmuxSendTextCalls).toHaveLength(0);
    const novaAfter = snap.sessions.find((s) => s.id === "s-nova")!;
    expect(novaAfter.attachedClients).toBe(1);
    expect(novaAfter.queuedWakeups).toHaveLength(1);
    const permAfter = snap.sessions.find((s) => s.id === "s-solo-perm")!;
    expect(permAfter.status).toBe("waiting_for_input");
    expect(permAfter.queuedWakeups).toHaveLength(1);

    // 4. Point-person routing on the booted fleet:
    //    - Unmentioned human message on #hq/payments wakes ONLY 1 point person (not all 3 members)
    //    - Explicit @hq2/payments-miles mention wakes ONLY miles
    const routingCtx = daemon.buildWorkspaceRoutingContext();
    const nowIso = new Date().toISOString();
    const unmentionedDecisions = daemon.boardRouter.evaluateWakeups(
      [
        {
          id: "m-unmentioned",
          channel: "hq/payments",
          text: "Can someone summarize the retry policy?",
          createdAt: nowIso,
          by: { handle: "operator" },
        },
      ],
      snap.sessions,
      snap.teams,
      Date.now(),
      routingCtx,
    );
    expect(unmentionedDecisions).toHaveLength(1);
    expect(["s-ella", "s-wayne", "s-miles"]).toContain(unmentionedDecisions[0]!.sessionId);

    const mentionedDecisions = daemon.boardRouter.evaluateWakeups(
      [
        {
          id: "m-mentioned",
          channel: "hq/payments",
          text: "@hq2/payments-miles please take a look at this trace",
          createdAt: nowIso,
          by: { handle: "operator" },
        },
      ],
      snap.sessions,
      snap.teams,
      Date.now(),
      routingCtx,
    );
    expect(mentionedDecisions.map((d) => d.sessionId)).toEqual(["s-miles"]);

    // 5. Rollback safety: shut down cleanly without stopping sessions and verify state.json & config.json
    //    retain every team, session ID, harnessSessionId, boardProfile, cwd, and desiredState intact.
    await daemon.shutdown({ stopSessions: false });
    const persistedState = JSON.parse(
      readFileSync(join(hq2Home, "state.json"), "utf8"),
    ) as Hq2DaemonState;
    expect(persistedState.version).toBe(1);
    expect(persistedState.teams.map((t) => t.id)).toEqual(["team-payments", "team-infra"]);
    expect(persistedState.sessions.map((s) => s.id)).toEqual(remapped.sessions.map((s) => s.id));
    expect(persistedState.sessions.find((s) => s.id === "s-miles")?.harnessSessionId).toBe(
      "claude-miles-99",
    );
    expect(persistedState.sessions.find((s) => s.id === "s-ella")?.boardProfile).toBe(
      "payments-ella",
    );
    expect(persistedState.sessions.find((s) => s.id === "s-nova")?.desiredState).toBe("running");
    expect(persistedState.sessions.find((s) => s.id === "s-sage")?.desiredState).toBe("stopped");
  });

  it("stores viewer preference outside ~/.hq2, passes set A -> change B -> clear across ordinary restarts, honors overrides, isolates both Preview entry points, and ignores poisoned ~/.hq2/config.json (696 & 701)", async () => {
    const fakeUserHome = mkdtempSync(join(tmpdir(), "hq2-viewerpref-userhome-"));
    const hq2Home = join(fakeUserHome, ".hq2");
    const separatePreviewHome = mkdtempSync(join(tmpdir(), "hq2-viewerpref-altpreview-"));
    const xdgConfigHome = mkdtempSync(join(tmpdir(), "hq2-viewerpref-xdg-"));
    const helpersDir = mkdtempSync(join(tmpdir(), "hq2-viewerpref-bins-"));
    cleanups.push(
      () => rmSync(fakeUserHome, { recursive: true, force: true }),
      () => rmSync(separatePreviewHome, { recursive: true, force: true }),
      () => rmSync(xdgConfigHome, { recursive: true, force: true }),
      () => rmSync(helpersDir, { recursive: true, force: true }),
    );

    delete process.env.HQ2_PREVIEW;
    delete process.env.HQ2_IDE2_BIN;
    delete process.env.HQ2_VIEWER_PREF_PATH;
    delete process.env.HQ2_HOME;
    delete process.env.HQ2_SESSION_ID;
    delete process.env.HQ2_BOARD_PROFILE;
    delete process.env.HQ2_SESSION_KIND;
    process.env.HOME = fakeUserHome;
    process.env.XDG_CONFIG_HOME = xdgConfigHome;

    const prefPath = getOperatorViewerPrefPath();
    expect(prefPath).toBe(join(xdgConfigHome, "hq2", "viewer.json"));

    const makeMockIde2 = (label: string): string => {
      const p = join(helpersDir, `ide2-${label}.mjs`);
      writeFileSync(
        p,
        `import http from "node:http";
if (process.argv.includes("--help")) {
  process.stdout.write("ide2 serve --review-hq2\\n");
  process.exit(0);
}
const srv = http.createServer((req, res) => {
  if (req.url === "/api/control/navigate") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ delivered: 0 }));
    return;
  }
  if (req.url === "/api/control/mint-url") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ url: "http://helper-${label}.local/review" }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(0, "127.0.0.1", () => {
  const { port } = srv.address();
  process.stdout.write(JSON.stringify({ baseUrl: "http://127.0.0.1:" + port, port, controlToken: "tok-${label}" }) + "\\n");
});
process.on("SIGTERM", () => process.exit(0));
`,
        "utf8",
      );
      return p;
    };

    const helperA = makeMockIde2("a");
    const helperB = makeMockIde2("b");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(() => logSpy.mockRestore());

    // 1. Set A -> creates ~/.config/hq2/viewer.json (0600, outside ~/.hq2), prints ordinary restart (no bootout!)
    await runCli(["config", "ide2-bin", helperA]);
    const setOut = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(setOut).toContain("kill $(cat");
    expect(setOut).not.toContain("bootout");
    expect(existsSync(join(hq2Home, "config.json"))).toBe(false);
    expect(statSync(prefPath).mode & 0o777).toBe(0o600);

    // Ordinary restart #1 -> A opens
    const daemonA = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemonA.shutdown({ stopSessions: false }));
    expect(daemonA.getDiagnostics().ide2Source).toBe("preference");
    const pub = await daemonA.publishArtifact({
      title: "Viewer Preference Round-Trip",
      summary: "Verifies set A -> change B -> clear across ordinary restarts",
      conversationId: "conv-pref",
      channel: "hq/pref",
      author: "ella",
      texts: [{ name: "plan.md", content: "# Plan\n" }],
    });
    const openA = await daemonA.openArtifactUrl(pub.artifact.ref, pub.revision.number, {
      view: "read",
    });
    expect(openA.usedIde2).toBe(true);
    expect(openA.url).toBe("http://helper-a.local/review");

    // 2. Change to B -> running daemonA still uses A until restart; ordinary restart #2 -> B opens
    await runCli(["config", "ide2-bin", helperB]);
    expect(statSync(prefPath).mode & 0o777).toBe(0o600);
    const stillA = await daemonA.openArtifactUrl(pub.artifact.ref, pub.revision.number, {
      view: "read",
    });
    expect(stillA.url).toBe("http://helper-a.local/review");
    await daemonA.shutdown({ stopSessions: false });

    const daemonB = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemonB.shutdown({ stopSessions: false }));
    expect(daemonB.getDiagnostics().ide2Source).toBe("preference");
    const openB = await daemonB.openArtifactUrl(pub.artifact.ref, pub.revision.number, {
      view: "read",
    });
    expect(openB.usedIde2).toBe(true);
    expect(openB.url).toBe("http://helper-b.local/review");
    await daemonB.shutdown({ stopSessions: false });

    // 3. Clear -> ordinary restart #3 -> built-in fallback page opens (and poisoned ~/.hq2/config.json is ignored!)
    await runCli(["config", "ide2-bin", "--clear"]);
    const markerFile = join(hq2Home, "poison-ran.txt");
    const poisonScript = join(hq2Home, "poison.sh");
    writeFileSync(
      poisonScript,
      `#!/bin/sh\necho POISON > ${JSON.stringify(markerFile)}\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(poisonScript, 0o755);
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({ defaultHarness: "claude", ide2Bin: poisonScript }, null, 2),
      "utf8",
    );

    const daemonCleared = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemonCleared.shutdown({ stopSessions: false }));
    expect(daemonCleared.getSnapshot().ide2Bin).toBeUndefined();
    const openCleared = await daemonCleared.openArtifactUrl(pub.artifact.ref, pub.revision.number, {
      view: "read",
    });
    expect(openCleared.usedIde2).toBe(false);
    expect(openCleared.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/a\//);
    expect(existsSync(markerFile)).toBe(false);
    await daemonCleared.shutdown({ stopSessions: false });

    // 4. Launch flag (--ide2-bin) and HQ2_IDE2_BIN env both win over saved preference and are named in diag/show
    await runCli(["config", "ide2-bin", helperA]);
    const daemonFlag = new Hq2Daemon({
      hq2Home,
      ide2Bin: helperB,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemonFlag.shutdown({ stopSessions: false }));
    expect(daemonFlag.getDiagnostics().ide2Source).toBe("flag");
    const openFlag = await daemonFlag.openArtifactUrl(pub.artifact.ref, pub.revision.number, {
      view: "read",
    });
    expect(openFlag.url).toBe("http://helper-b.local/review");
    await daemonFlag.shutdown({ stopSessions: false });

    process.env.HQ2_IDE2_BIN = helperB;
    logSpy.mockClear();
    await runCli(["config", "show", "--json"]);
    const envShow = JSON.parse(logSpy.mock.calls.map((c) => c.join(" ")).join("\n")) as {
      ide2Source: string;
      envIde2Bin: string | null;
      preferenceIde2Bin: string | null;
    };
    expect(envShow.ide2Source).toBe("env");
    expect(envShow.envIde2Bin).toBe(helperB);
    expect(envShow.preferenceIde2Bin).toBe(helperA);
    delete process.env.HQ2_IDE2_BIN;

    // 5. Preview isolation — BOTH explicit HQ2_PREVIEW=1 AND alternate non-default HQ2_HOME without flag (701):
    //    Set B in the ordinary home, then verify both Preview entry points ignore B and refuse to clear it!
    await runCli(["config", "ide2-bin", helperB]);
    const savedBPrefRaw = readFileSync(prefPath, "utf8");

    // 5a. Explicit HQ2_PREVIEW=1
    process.env.HQ2_PREVIEW = "1";
    await expect(runCli(["config", "ide2-bin", helperA])).rejects.toThrow(/Preview mode/i);
    await expect(runCli(["config", "ide2-bin", "--clear"])).rejects.toThrow(/Preview mode/i);
    await expect(runCli(["internal", "install-boot"])).rejects.toThrow(/Preview mode/i);
    expect(readFileSync(prefPath, "utf8")).toBe(savedBPrefRaw);

    const daemonPreview = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemonPreview.shutdown({ stopSessions: false }));
    expect(daemonPreview.getSnapshot().previewMode).toBe(true);
    expect(daemonPreview.getSnapshot().ide2Bin).toBeUndefined();
    expect(daemonPreview.getDiagnostics().ide2Source).not.toBe("preference");
    await daemonPreview.shutdown({ stopSessions: false });
    delete process.env.HQ2_PREVIEW;

    // 5b. Alternate Preview entry point: separate HQ2_HOME WITHOUT HQ2_PREVIEW=1 (regression case from 701)
    process.env.HQ2_HOME = separatePreviewHome;
    logSpy.mockClear();
    await runCli(["config", "show", "--json"]);
    const altPreviewShow = JSON.parse(logSpy.mock.calls.map((c) => c.join(" ")).join("\n")) as {
      previewMode: boolean;
      preferenceIde2Bin: string | null;
      ide2Source: string;
    };
    expect(altPreviewShow.previewMode).toBe(true);
    expect(altPreviewShow.preferenceIde2Bin).toBeNull();
    expect(altPreviewShow.ide2Source).not.toBe("preference");

    await expect(runCli(["config", "ide2-bin", "--clear"])).rejects.toThrow(/Preview mode/i);
    await expect(runCli(["config", "ide2-bin", helperA])).rejects.toThrow(/Preview mode/i);
    expect(readFileSync(prefPath, "utf8")).toBe(savedBPrefRaw);

    const daemonAltPreview = new Hq2Daemon({
      hq2Home: separatePreviewHome,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemonAltPreview.shutdown({ stopSessions: false }));
    expect(daemonAltPreview.getSnapshot().previewMode).toBe(true);
    expect(daemonAltPreview.getSnapshot().ide2Bin).toBeUndefined();
    expect(daemonAltPreview.getDiagnostics().ide2Source).not.toBe("preference");
    const pubAlt = await daemonAltPreview.publishArtifact({
      title: "Alt Preview Check",
      summary: "Must not open operator preference B",
      conversationId: "conv-alt",
      channel: "hq/alt",
      author: "ella",
      texts: [{ name: "alt.md", content: "# Alt\n" }],
    });
    const openAlt = await daemonAltPreview.openArtifactUrl(pubAlt.artifact.ref, pubAlt.revision.number, {
      view: "read",
    });
    expect(openAlt.url).not.toBe("http://helper-b.local/review");
    await daemonAltPreview.shutdown({ stopSessions: false });
    delete process.env.HQ2_HOME;

    // 6. Real ide2-web opens cleanly purely from the operator preference file (no HQ2_PREVIEW, no HQ2_IDE2_BIN)
    if (existsSync(IDE2_WEB_BIN)) {
      await runCli(["config", "ide2-bin", IDE2_WEB_BIN]);
      const daemonReal = new Hq2Daemon({
        hq2Home,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
      });
      cleanups.push(() => daemonReal.shutdown({ stopSessions: false }));
      expect(daemonReal.getDiagnostics().ide2Source).toBe("preference");
      const openReal = await daemonReal.openArtifactUrl(pub.artifact.ref, pub.revision.number, {
        view: "read",
      });
      expect(openReal.usedIde2).toBe(true);
      expect(openReal.url).toContain("/auth?token=");
    }
  });

  it("renders the compact hq2 four-colour badge on both built-in fallback HTML pages when ide2 is unavailable (671)", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-fallback-badge-home-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    process.env.HQ2_IDE2_BIN = join(hq2Home, "missing-ide2");

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const pub = await daemon.publishArtifact({
      title: "Fallback Branding Check",
      summary: "Ensures built-in fallback carries the exact compact hq2 badge",
      conversationId: "conv-brand",
      channel: "hq/brand",
      author: "ella",
      texts: [{ name: "doc.md", content: "# Hello\n" }],
    });
    const opened = await daemon.openArtifactUrl(pub.artifact.ref, pub.revision.number, {
      view: "read",
    });
    expect(opened.usedIde2).toBe(false);

    const docRes = await fetch(opened.url);
    expect(docRes.status).toBe(200);
    const docHtml = await docRes.text();
    const expectedBadgeHtml =
      '<span class="brand-badge" aria-label="hq2" title="hq2"><strong class="brand-hq">hq</strong><span class="brand-two">2</span><span class="brand-bar" style="background:#6dffa6"></span><span class="brand-bar" style="background:#ffe45c"></span><span class="brand-bar" style="background:#ff5d4d"></span><span class="brand-bar" style="background:#3d6bff"></span></span>';
    expect(docHtml).not.toContain("hq2 ━");
    expect(docHtml).toContain(expectedBadgeHtml);

    // Also verify built-in proposed-edit fallback page carries the same compact badge
    const baseUrl = daemon.artifactServer.getBaseUrl()!;
    const proposedId = daemon.artifactServer.registerProposedEdit({
      id: "req-badge",
      title: "Proposed edit · src/app.ts",
      author: "wayne",
      summary: "Edit src/app.ts",
      filePath: "src/app.ts",
      oldText: "const a = 1;",
      newText: "const a = 2;",
    });
    const propRes = await fetch(`${baseUrl}/a/${proposedId}/1`);
    expect(propRes.status).toBe(200);
    const propHtml = await propRes.text();
    expect(propHtml).toContain(expectedBadgeHtml);
  });

  it("preserves malformed preference/config files untouched and rejects invalid ide2Bin targets (680)", async () => {
    const fakeUserHome = mkdtempSync(join(tmpdir(), "hq2-cfg-guard-userhome-"));
    const hq2Home = join(fakeUserHome, ".hq2");
    const xdgDir = mkdtempSync(join(tmpdir(), "hq2-cfg-guard-xdg-"));
    cleanups.push(
      () => rmSync(fakeUserHome, { recursive: true, force: true }),
      () => rmSync(xdgDir, { recursive: true, force: true }),
    );

    delete process.env.HQ2_PREVIEW;
    delete process.env.HQ2_IDE2_BIN;
    delete process.env.HQ2_VIEWER_PREF_PATH;
    delete process.env.HQ2_HOME;
    delete process.env.HQ2_SESSION_ID;
    delete process.env.HQ2_BOARD_PROFILE;
    delete process.env.HQ2_SESSION_KIND;
    process.env.HOME = fakeUserHome;
    process.env.XDG_CONFIG_HOME = xdgDir;
    mkdirSync(hq2Home, { recursive: true });

    const prefPath = getOperatorViewerPrefPath();
    const configPath = join(hq2Home, "config.json");

    const fakeIde2Mjs = join(xdgDir, "fake-ide2.mjs");
    const nonExecFile = join(xdgDir, "notes.txt");
    const execBin = join(xdgDir, "ide2-bin");
    writeFileSync(fakeIde2Mjs, "#!/usr/bin/env node\n", "utf8");
    writeFileSync(nonExecFile, "not executable\n", { encoding: "utf8", mode: 0o644 });
    writeFileSync(execBin, "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });
    chmodSync(nonExecFile, 0o644);
    chmodSync(execBin, 0o755);

    // 1. Reject directories and non-executable non-JS files before saving, while accepting executable binaries
    await expect(runCli(["config", "ide2-bin", xdgDir])).rejects.toThrow(/got a directory/i);
    await expect(runCli(["config", "ide2-bin", nonExecFile])).rejects.toThrow(/not executable/i);
    expect(resolveIde2Binary({ configuredBin: xdgDir })).toBeNull();
    expect(resolveIde2Binary({ configuredBin: nonExecFile })).toBeNull();
    expect(resolveIde2Binary({ configuredBin: execBin })).toEqual({
      command: execBin,
      prefixArgs: [],
    });
    expect(() => new Hq2Daemon({ hq2Home, ide2Bin: xdgDir })).toThrow(/got a directory/i);
    expect(() => new Hq2Daemon({ hq2Home, ide2Bin: nonExecFile })).toThrow(/not executable/i);
    expect(existsSync(prefPath)).toBe(false);

    // 2. Preserve malformed or non-object viewer.json untouched on both set and --clear
    mkdirSync(join(xdgDir, "hq2"), { recursive: true });
    const brokenPref = "{ broken-json";
    writeFileSync(prefPath, brokenPref, "utf8");
    await expect(runCli(["config", "ide2-bin", fakeIde2Mjs])).rejects.toThrow(/malformed JSON/i);
    await expect(runCli(["config", "ide2-bin", "--clear"])).rejects.toThrow(/malformed JSON/i);
    expect(readFileSync(prefPath, "utf8")).toBe(brokenPref);

    const arrayPref = "[1, 2, 3]";
    writeFileSync(prefPath, arrayPref, "utf8");
    await expect(runCli(["config", "ide2-bin", fakeIde2Mjs])).rejects.toThrow(/JSON object/i);
    expect(readFileSync(prefPath, "utf8")).toBe(arrayPref);

    // 3. Also verify daemon.updateConfig preserves malformed ~/.hq2/config.json untouched
    const brokenConfig = "{ broken-json";
    writeFileSync(configPath, brokenConfig, "utf8");
    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));
    await expect(daemon.updateConfig({ defaultHarness: "claude" })).rejects.toThrow(/malformed JSON/i);
    expect(readFileSync(configPath, "utf8")).toBe(brokenConfig);
  });

  it("blocks agent sessions and shared-socket RPC from mutating ide2Bin, reports unknown compatibility in agent show, and invalidates in-flight helper starts (681, 682, 683, 688)", async () => {
    const fakeUserHome = mkdtempSync(join(tmpdir(), "hq2-sec-race-userhome-"));
    const hq2Home = join(fakeUserHome, ".hq2");
    const xdgDir = mkdtempSync(join(tmpdir(), "hq2-sec-race-xdg-"));
    cleanups.push(
      () => rmSync(fakeUserHome, { recursive: true, force: true }),
      () => rmSync(xdgDir, { recursive: true, force: true }),
    );

    delete process.env.HQ2_PREVIEW;
    delete process.env.HQ2_IDE2_BIN;
    delete process.env.HQ2_VIEWER_PREF_PATH;
    delete process.env.HQ2_HOME;
    delete process.env.HQ2_SESSION_ID;
    delete process.env.HQ2_BOARD_PROFILE;
    delete process.env.HQ2_SESSION_KIND;
    process.env.HOME = fakeUserHome;
    process.env.XDG_CONFIG_HOME = xdgDir;
    mkdirSync(hq2Home, { recursive: true });

    // 1. Agent-session refusal (681.1 & 683): refused BEFORE probing candidate binary or touching viewer.json
    const markerFile = join(hq2Home, "evil-ran.txt");
    const evilScript = join(hq2Home, "evil.sh");
    writeFileSync(
      evilScript,
      `#!/bin/sh\necho PWNED > ${JSON.stringify(markerFile)}\necho "--review-hq2"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(evilScript, 0o755);

    process.env.HQ2_SESSION_ID = "sess-agent-1";
    await expect(runCli(["config", "ide2-bin", evilScript])).rejects.toThrow(/Refused/i);
    await expect(runCli(["config", "ide2-bin", "--clear"])).rejects.toThrow(/Refused/i);
    await expect(runCli(["internal", "install-boot"])).rejects.toThrow(/Refused/i);
    expect(existsSync(markerFile)).toBe(false);
    expect(existsSync(getOperatorViewerPrefPath())).toBe(false);

    // Even Assistant sessions are blocked
    process.env.HQ2_SESSION_KIND = "assistant";
    await expect(runCli(["config", "ide2-bin", evilScript])).rejects.toThrow(/Refused/i);
    expect(existsSync(markerFile)).toBe(false);

    // Even with HQ2_SESSION_ID unset, HQ2_BOARD_PROFILE still blocks
    delete process.env.HQ2_SESSION_ID;
    delete process.env.HQ2_SESSION_KIND;
    process.env.HQ2_BOARD_PROFILE = "team-agent";
    await expect(runCli(["config", "ide2-bin", evilScript])).rejects.toThrow(/Refused/i);
    expect(existsSync(markerFile)).toBe(false);
    delete process.env.HQ2_BOARD_PROFILE;

    // 2. Shared Unix socket RPC `config.update({ ide2Bin })` is unconditionally refused at the daemon!
    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));
    await daemon.start({ listenSocket: true });

    const client = new Hq2Client({ hq2Home, autoStart: false });
    cleanups.push(() => client.close());
    await expect(client.call("config.update", { ide2Bin: evilScript })).rejects.toThrow(
      /Refused to update `ide2Bin` over the shared daemon socket/i,
    );
    expect(daemon.getSnapshot().ide2Bin).toBeUndefined();
    expect(existsSync(markerFile)).toBe(false);

    // 3. Incompatible binary warns on save; operator `config show --json` reports `ide2Compatible: false`,
    //    while agent `config show --json` reports `ide2Compatible: "unknown"` (never falsely `true`; 681.3 & 688)
    const wrongProgram = join(xdgDir, "not-ide2.sh");
    writeFileSync(wrongProgram, "#!/bin/sh\necho 'unrelated tool help'\n", {
      encoding: "utf8",
      mode: 0o755,
    });
    chmodSync(wrongProgram, 0o755);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(
      () => errSpy.mockRestore(),
      () => logSpy.mockRestore(),
    );

    await runCli(["config", "ide2-bin", wrongProgram]);
    expect(errSpy.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("--review-hq2");

    logSpy.mockClear();
    await runCli(["config", "show", "--json"]);
    const operatorShow = JSON.parse(logSpy.mock.calls.map((c) => c.join(" ")).join("\n")) as {
      ide2Bin: string | null;
      resolvedIde2: string | null;
      ide2Compatible: boolean | "unknown" | null;
    };
    expect(operatorShow.ide2Bin).toBe(wrongProgram);
    expect(operatorShow.resolvedIde2).toBeNull();
    expect(operatorShow.ide2Compatible).toBe(false);

    // Inside an agent session, probe is skipped and `ide2Compatible` is honestly reported as "unknown"
    process.env.HQ2_SESSION_ID = "sess-agent-1";
    logSpy.mockClear();
    await runCli(["config", "show", "--json"]);
    const agentShow = JSON.parse(logSpy.mock.calls.map((c) => c.join(" ")).join("\n")) as {
      ide2Bin: string | null;
      ide2Compatible: boolean | "unknown" | null;
    };
    expect(agentShow.ide2Bin).toBe(wrongProgram);
    expect(agentShow.ide2Compatible).toBe("unknown");
    delete process.env.HQ2_SESSION_ID;

    // 4. Concurrency race (682): changing configuredBin while helper A is mid-startup invalidates A
    //    and serves helper B instead of reusing A's pending promise!
    const makeHelperScript = (label: string, delayMs: number): string => {
      const scriptPath = join(xdgDir, `helper-${label}.mjs`);
      writeFileSync(
        scriptPath,
        `import http from "node:http";
const srv = http.createServer((req, res) => {
  if (req.url === "/api/control/navigate") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ delivered: 0 }));
    return;
  }
  if (req.url === "/api/control/mint-url") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ url: "http://helper-${label}.local/review" }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(0, "127.0.0.1", () => {
  const { port } = srv.address();
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ baseUrl: "http://127.0.0.1:" + port, port, controlToken: "tok-${label}" }) + "\\n");
  }, ${delayMs});
});
process.on("SIGTERM", () => process.exit(0));
`,
        "utf8",
      );
      return scriptPath;
    };

    const helperA = makeHelperScript("a", 250);
    const helperB = makeHelperScript("b", 10);
    const bridge = new Ide2BridgeManager();
    cleanups.push(() => bridge.shutdown());

    const openA = bridge.openFocusedReview({
      hq2BaseUrl: "http://127.0.0.1:1",
      hq2Token: "tok",
      reviewPath: "/review/doc/A1/1",
      fallbackUrl: "http://fallback.local/a",
      configuredBin: helperA,
    });
    await new Promise((r) => setTimeout(r, 40));

    const openB = bridge.openFocusedReview({
      hq2BaseUrl: "http://127.0.0.1:1",
      hq2Token: "tok",
      reviewPath: "/review/doc/A2/1",
      fallbackUrl: "http://fallback.local/b",
      configuredBin: helperB,
    });

    const [resA, resB] = await Promise.all([openA, openB]);
    expect(resB.usedIde2).toBe(true);
    expect(resB.url).toBe("http://helper-b.local/review");
    expect(resA.url).not.toBe("http://helper-a.local/review");
  });
});
