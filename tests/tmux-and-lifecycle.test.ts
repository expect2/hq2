import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hq2Client } from "../src/daemon/client.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import type { HarnessAdapter } from "../src/daemon/harnesses/types.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { TmuxController } from "../src/daemon/tmux.js";
import type { DaemonEvent } from "../src/shared/protocol.js";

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
