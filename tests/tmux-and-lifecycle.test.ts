import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hq2Client } from "../src/daemon/client.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import type { HarnessAdapter } from "../src/daemon/harnesses/types.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { TmuxController } from "../src/daemon/tmux.js";
import type { DaemonEvent, WakeupEvent } from "../src/shared/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function createMockHarnessAdapter(scriptPath: string): HarnessAdapter {
  return {
    id: "mock",
    name: "Mock Harness",
    binary: scriptPath,
    source: "builtin",
    probe: async () => ({
      id: "mock",
      name: "Mock Harness",
      available: true,
      binary: scriptPath,
      version: "1.0.0",
      source: "builtin",
    }),
    buildStartCommand: (ctx) => ({
      argv: [scriptPath, "start", ctx.name],
      env: { HQ2_SESSION_ID: ctx.hq2SessionId, HQ2_SOCKET: ctx.socketPath },
      preassignedSessionId: "mock-native-sess-1",
    }),
    buildResumeCommand: (ctx) => ({
      argv: [scriptPath, "resume", ctx.session.harnessSessionId ?? "none"],
      env: { HQ2_SESSION_ID: ctx.session.id, HQ2_SOCKET: ctx.socketPath },
      preassignedSessionId: ctx.session.harnessSessionId,
    }),
    buildImportCommand: (ctx) => ({
      argv: [scriptPath, "import", ctx.originalSessionId],
      env: { HQ2_SESSION_ID: ctx.hq2SessionId, HQ2_SOCKET: ctx.socketPath },
      preassignedSessionId: ctx.originalSessionId,
    }),
    discoverExternalSessions: async () => [],
  };
}

describe("Real tmux -L hq2 lifecycle, hooks, held wakeups, crash --resume & circuit breaker", () => {
  it("runs a real tmux session, holds wakeups during needs_permission, flushes after Stop, syncs two clients, and enforces 4-crash circuit breaker", async () => {
    const tmp = mkdtempSync(join("/tmp", "hq2-e2e-"));
    const socketName = `hq2-test-${process.pid}-${Date.now()}`;
    const scriptPath = join(tmp, "mock-agent.sh");

    writeFileSync(
      scriptPath,
      `#!/usr/bin/env bash
echo "MOCK_HARNESS mode=$1 arg=$2"
while IFS= read -r line; do
  echo "RECV: $line"
done
`,
      "utf8",
    );
    chmodSync(scriptPath, 0o755);

    const tmux = new TmuxController({ socketName, hq2Home: tmp });
    const registry = new HarnessRegistry(tmp);
    registry.register(createMockHarnessAdapter(scriptPath));

    const daemon = new Hq2Daemon({
      hq2Home: tmp,
      tmux,
      registry,
      watchdogIntervalMs: 60_000, // We drive reconcile explicitly for determinism
      wakeupFlushDelayMs: 80,
      enableBoardPolling: false,
      enablePlugins: false,
    });

    cleanups.push(async () => {
      await daemon.shutdown({ stopSessions: true });
      await tmux.killServer();
      rmSync(tmp, { recursive: true, force: true });
    });

    await daemon.start({ listenSocket: true });

    // Connect two concurrent hq2 clients to verify multi-instance live sync
    const c1 = new Hq2Client({ hq2Home: tmp, autoStart: false });
    const c2 = new Hq2Client({ hq2Home: tmp, autoStart: false });
    cleanups.push(() => {
      c1.close();
      c2.close();
    });
    await c1.connect();
    await c2.connect();

    const c2Events: DaemonEvent[] = [];
    c2.onEvent((evt) => c2Events.push(evt));

    // Create session via client 1
    const session = await daemon.createSession({
      name: "miles",
      harness: "mock",
      cwd: tmp,
    });

    expect(await tmux.hasSession(session.tmuxSession)).toBe(true);
    await waitFor(async () => (await tmux.capturePane(session.tmuxSession)).includes("MOCK_HARNESS mode=start"));

    // Emit SessionStart -> PermissionRequest
    daemon.handleHookEvent({
      hq2SessionId: session.id,
      harness: "mock",
      event: "SessionStart",
      harnessSessionId: "native-uuid-42",
    });
    daemon.handleHookEvent({
      hq2SessionId: session.id,
      harness: "mock",
      event: "PermissionRequest",
      toolName: "Bash",
      toolInputSummary: "git push -u origin hq/billing/miles",
    });

    // Client 2 received live broadcast!
    await waitFor(() =>
      c2Events.some(
        (e) => e.type === "session.updated" && e.session.status === "waiting_for_input",
      ),
    );

    // Send a Board wakeup while waiting_for_input -> MUST BE HELD in queuedWakeups!
    const wakeRes = await daemon.sendWakeupToSession(session.id, {
      id: "w1",
      threadId: "msg_99",
      channel: "hq/billing",
      reason: "mention",
      summary: "@miles check this",
      receivedAt: new Date().toISOString(),
    });
    expect(wakeRes).toEqual({ delivered: false, queued: true });
    const paneWhileBlocked = await tmux.capturePane(session.tmuxSession, { ansi: false });
    expect(paneWhileBlocked).not.toContain("msg_99");

    // Emit Stop -> transitions to idle and flushes queued wakeup after 80ms!
    daemon.handleHookEvent({
      hq2SessionId: session.id,
      harness: "mock",
      event: "Stop",
    });

    await waitFor(async () =>
      (await tmux.capturePane(session.tmuxSession, { ansi: false })).includes("RECV: New activity on Vercel Board in thread msg_99"),
    );

    // Crash recovery: kill tmux session -> reconcile respawns via `--resume native-uuid-42`!
    await tmux.killSession(session.tmuxSession);
    expect(await tmux.hasSession(session.tmuxSession)).toBe(false);

    const t0 = Date.now();
    await daemon.reconcileTmuxAndRecover({ isBoot: false, nowMs: t0 });
    expect(await tmux.hasSession(session.tmuxSession)).toBe(true);
    await waitFor(async () =>
      (await tmux.capturePane(session.tmuxSession, { ansi: false })).includes("MOCK_HARNESS mode=resume arg=native-uuid-42"),
    );

    // Circuit breaker: 3 more crashes within 120s (total 4) -> status === "crashed" & stops respawning!
    for (let i = 1; i <= 3; i++) {
      await tmux.killSession(session.tmuxSession);
      await daemon.reconcileTmuxAndRecover({ isBoot: false, nowMs: t0 + i * 1_000 });
    }

    const snap = daemon.getSnapshot();
    const crashed = snap.sessions.find((s) => s.id === session.id)!;
    expect(crashed.status).toBe("crashed");
    expect(await tmux.hasSession(session.tmuxSession)).toBe(false);

    // Manual startSession resets circuit breaker & resumes!
    await daemon.startSession(session.id);
    expect(await tmux.hasSession(session.tmuxSession)).toBe(true);
  });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function createFakeTmux(hq2Home: string): { tmux: TmuxController; sendTextCalls: string[] } {
  const sessions = new Set<string>();
  const sendTextCalls: string[] = [];
  const tmux = {
    ensureConfig: () => join(hq2Home, "tmux.conf"),
    listSessions: async () =>
      [...sessions].map((name) => ({ name, attachedClients: 0, paneDead: false })),
    hasSession: async (name: string) => sessions.has(name),
    createSession: async (opts: { name: string }) => {
      sessions.add(opts.name);
    },
    killSession: async (name: string) => {
      sessions.delete(name);
    },
    capturePane: async () => "",
    sendText: async (_name: string, text: string) => {
      sendTextCalls.push(text);
    },
    sendKey: async () => {},
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
  } as unknown as TmuxController;
  return { tmux, sendTextCalls };
}

const wakeup = (id: string, threadId: string, author: string): WakeupEvent => ({
  id,
  threadId,
  channel: "hq/billing",
  reason: "mention",
  summary: `from ${author}`,
  author,
  receivedAt: new Date().toISOString(),
});

describe("Held board wakeups are kept as one pending note per thread", () => {
  function makeDaemon(tmp: string) {
    const { tmux, sendTextCalls } = createFakeTmux(tmp);
    const registry = new HarnessRegistry(tmp);
    registry.register(createMockHarnessAdapter(join(tmp, "mock-agent.sh")));
    const daemon = new Hq2Daemon({
      hq2Home: tmp,
      tmux,
      registry,
      watchdogIntervalMs: 60_000,
      wakeupFlushDelayMs: 10,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    return { daemon, sendTextCalls };
  }

  it("coalesces held wakeups per thread and delivers them as one prompt", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-coalesce-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const { daemon, sendTextCalls } = makeDaemon(tmp);
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));
    await daemon.start({ listenSocket: false });

    const session = await daemon.createSession({ name: "miles", harness: "mock", cwd: tmp });
    daemon.handleHookEvent({
      hq2SessionId: session.id,
      harness: "mock",
      event: "PermissionRequest",
      toolName: "Bash",
    });

    await daemon.sendWakeupToSession(session.id, wakeup("w1", "th-1", "keith"));
    await daemon.sendWakeupToSession(session.id, wakeup("w2", "th-2", "donna"));
    await daemon.sendWakeupToSession(session.id, wakeup("w3", "th-1", "donna"));

    const held = daemon.getSnapshot().sessions.find((s) => s.id === session.id)!.queuedWakeups;
    expect(held.map((w) => w.threadId)).toEqual(["th-1", "th-2"]);
    expect(held[0]!.count).toBe(2);
    expect(sendTextCalls).toHaveLength(0);

    daemon.handleHookEvent({ hq2SessionId: session.id, harness: "mock", event: "Stop" });
    await waitFor(() => sendTextCalls.length > 0);
    await new Promise((r) => setTimeout(r, 40));

    expect(sendTextCalls).toHaveLength(1);
    expect(sendTextCalls[0]).toContain("th-1 (#hq/billing): 2 new since");
    expect(sendTextCalls[0]).toContain("from keith, donna");
    expect(sendTextCalls[0]).toContain("th-2 (#hq/billing): 1 new since");
    expect(daemon.getSnapshot().sessions.find((s) => s.id === session.id)!.queuedWakeups).toEqual(
      [],
    );
  });

  it("uses the batch prompt for a single thread that has several new messages", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-coalesce-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const { daemon, sendTextCalls } = makeDaemon(tmp);
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));
    await daemon.start({ listenSocket: false });

    const session = await daemon.createSession({ name: "miles", harness: "mock", cwd: tmp });
    daemon.handleHookEvent({
      hq2SessionId: session.id,
      harness: "mock",
      event: "PermissionRequest",
      toolName: "Bash",
    });
    await daemon.sendWakeupToSession(session.id, wakeup("w1", "th-1", "keith"));
    await daemon.sendWakeupToSession(session.id, wakeup("w2", "th-1", "keith"));
    daemon.handleHookEvent({ hq2SessionId: session.id, harness: "mock", event: "Stop" });
    await waitFor(() => sendTextCalls.length > 0);

    expect(sendTextCalls[0]).toContain("th-1 (#hq/billing): 2 new since");
  });

  it("collapses a state file that holds several events for one thread", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-coalesce-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const first = makeDaemon(tmp);
    await first.daemon.start({ listenSocket: false });
    const session = await first.daemon.createSession({ name: "miles", harness: "mock", cwd: tmp });
    await first.daemon.shutdown({ stopSessions: false });

    const statePath = join(tmp, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.sessions[0].queuedWakeups = [1, 2, 3, 4, 5].map((n) =>
      wakeup(`w${n}`, "th-9", n % 2 ? "keith" : "donna"),
    );
    writeFileSync(statePath, JSON.stringify(state), "utf8");

    const second = makeDaemon(tmp);
    cleanups.push(() => second.daemon.shutdown({ stopSessions: true }));
    await second.daemon.start({ listenSocket: false });

    const held = second.daemon.getSnapshot().sessions.find((s) => s.id === session.id)!
      .queuedWakeups;
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ threadId: "th-9", count: 5, authors: ["keith", "donna"] });
  });
});
