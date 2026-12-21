import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { AgyHarnessAdapter } from "../src/daemon/harnesses/agy.js";
import { CodexHarnessAdapter } from "../src/daemon/harnesses/codex.js";
import { Hq2Client } from "../src/daemon/client.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { AcpProtocolDriver } from "../src/daemon/protocol/acp-driver.js";
import { ClaudeStreamDriver } from "../src/daemon/protocol/claude-stream-driver.js";
import { CodexAppServerDriver } from "../src/daemon/protocol/codex-app-server-driver.js";
import type { ProtocolDriverCallbacks, SpawnProcessFn } from "../src/daemon/protocol/types.js";
import { ProtocolSessionManager, STEERED_NOTICE } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  DaemonSnapshot,
  SessionTranscriptSnapshot,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState, teamConversationId } from "../src/shared/workspace.js";
import {
  canSessionSteerNow,
  formatDeliveryStatusToast,
  resolveComposerAudience,
} from "../src/tui/redesign/model.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

class FakeProtocolChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42424;
  exitCode: number | null = null;
  killed = false;
  readonly stdinLines: string[] = [];

  constructor(onLine?: (line: string, child: FakeProtocolChild) => void) {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        this.stdinLines.push(line);
        onLine?.(line, this);
      }
    });
  }

  emitJson(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("close", 0, null);
    return true;
  }
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-1",
    name: "miles",
    host: "local",
    harness: "claude",
    settings: {},
    cwd: "/tmp",
    tmuxSession: "hq2-solo-miles",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-07T15:00:00Z",
    lastActivityAt: "2026-12-07T15:00:00Z",
    ...overrides,
  };
}

function makeCallbacks(overrides: Partial<ProtocolDriverCallbacks> = {}): ProtocolDriverCallbacks {
  return {
    onSessionId: () => {},
    onModel: () => {},
    onActiveAction: () => {},
    onThinkingDelta: () => {},
    onThinkingComplete: () => {},
    onAssistantDelta: () => {},
    onAssistantMessage: () => {},
    onToolStart: () => {},
    onToolOutputDelta: () => {},
    onToolResult: () => {},
    onPlanUpdate: () => {},
    onContextUsage: () => {},
    onCompaction: () => {},
    onCommandsDiscovered: () => {},
    onInteractionRequest: () => {},
    onInteractionResolved: () => {},
    onNotice: () => {},
    onError: () => {},
    onTurnCompleted: () => {},
    onProcessExit: () => {},
    ...overrides,
  };
}

function makeFakeTmux(hq2Home: string): TmuxController {
  return {
    ensureConfig: () => join(hq2Home, "tmux.conf"),
    listSessions: async () => [],
    hasSession: async () => false,
    createSession: async () => {},
    killSession: async () => {},
    capturePane: async () => "",
    sendText: async () => {},
    sendKey: async () => {},
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
    switchClient: async () => {},
  } as unknown as TmuxController;
}

describe("Mid-run steering drivers (Claude, Codex, Antigravity ACP)", () => {
  it("ClaudeStreamDriver steers mid-run without interrupting or clearing active tool tracking, and blocks during pending permission", async () => {
    let child!: FakeProtocolChild;
    const toolStarts: string[] = [];
    const driver = new ClaudeStreamDriver({
      argv: ["claude", "-p"],
      cwd: tmpdir(),
      env: {},
      spawnProcess: () => {
        child = new FakeProtocolChild();
        return child as unknown as ChildProcess;
      },
      callbacks: makeCallbacks({
        onToolStart: (t) => toolStarts.push(t.callId ?? ""),
      }),
    });

    expect(driver.supportsSteer).toBe(true);
    await driver.startTurn("Run tests");

    // Simulate an in-flight tool call during the active turn
    child.emitJson({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "tool_1", name: "Bash", input: { command: "bun test" } }],
      },
    });
    expect(toolStarts).toEqual(["tool_1"]);

    // Two back-to-back mid-run steering corrections arrive in order without interrupting
    expect(await driver.steerTurn("use staging database")).toBe(true);
    expect(await driver.steerTurn("also keep fixtures clean")).toBe(true);

    // Re-emitting the same tool_use ID must still be deduplicated (renderedToolIds NOT cleared!)
    child.emitJson({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "tool_1", name: "Bash", input: { command: "bun test" } }],
      },
    });
    expect(toolStarts).toEqual(["tool_1"]);

    const userFrames = child.stdinLines
      .map((l) => JSON.parse(l) as { type: string; message?: { content?: string } })
      .filter((f) => f.type === "user");
    expect(userFrames.map((f) => f.message?.content)).toEqual([
      "Run tests",
      "use staging database",
      "also keep fixtures clean",
    ]);
    // Zero control_request interrupt frames sent
    expect(child.stdinLines.some((l) => l.includes('"subtype":"interrupt"'))).toBe(false);

    // Pending permission blocks native steering until answered
    child.emitJson({
      type: "control_request",
      request_id: "perm_1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf /tmp/x" } },
    });
    expect(await driver.steerTurn("should wait for permission")).toBe(false);
    await driver.stop(true);
  });

  it("AcpProtocolDriver handles overlapping steering session/prompt handoffs and emits onTurnCompleted exactly once", async () => {
    const promptResolvers = new Map<number, (stopReason?: string) => void>();
    const sentPrompts: string[] = [];
    const completions: number[] = [];
    let child!: FakeProtocolChild;

    const driver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd: tmpdir(),
      env: {},
      spawnProcess: () => {
        child = new FakeProtocolChild((line, c) => {
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: { prompt?: Array<{ text?: string }> };
          };
          if (msg.method === "initialize") {
            c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === "session/new") {
            c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s1" } });
          } else if (msg.method === "session/prompt" && typeof msg.id === "number") {
            const text = msg.params?.prompt?.[0]?.text ?? "";
            sentPrompts.push(text);
            // Mirror real `agy acp` 1.5.24 handoff: resolve any previous active prompt immediately!
            for (const [prevId, resolvePrev] of [...promptResolvers.entries()]) {
              promptResolvers.delete(prevId);
              resolvePrev("end_turn");
            }
            promptResolvers.set(msg.id, (stopReason = "end_turn") => {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { stopReason } });
            });
          }
        });
        return child as unknown as ChildProcess;
      },
      callbacks: makeCallbacks({
        onTurnCompleted: () => completions.push(Date.now()),
      }),
    });

    expect(driver.supportsSteer).toBe(true);
    await driver.startTurn("Run step 1");
    await new Promise((r) => setTimeout(r, 20));
    expect(sentPrompts).toEqual(["Run step 1"]);
    expect(completions).toHaveLength(0);

    // Send two back-to-back steering prompts; earlier prompts resolve immediately on handoff
    expect(await driver.steerTurn("correction 1")).toBe(true);
    expect(await driver.steerTurn("correction 2")).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    expect(sentPrompts).toEqual(["Run step 1", "correction 1", "correction 2"]);
    // Still active — earlier prompt handoffs must NOT fire onTurnCompleted!
    expect(completions).toHaveLength(0);

    // Final prompt finishes -> onTurnCompleted fires EXACTLY ONCE!
    for (const [, finish] of [...promptResolvers.entries()]) {
      finish("end_turn");
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(completions).toHaveLength(1);
    await driver.stop(true);
  });

  it("CodexAppServerDriver steers in place via turn/steer and refuses while a permission request is pending", async () => {
    const methods: Array<{ method: string; text?: string; expectedTurnId?: string }> = [];
    let child!: FakeProtocolChild;
    const driver = new CodexAppServerDriver({
      argv: ["codex", "app-server"],
      cwd: tmpdir(),
      env: {},
      spawnProcess: () => {
        child = new FakeProtocolChild((line, c) => {
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: { expectedTurnId?: string; input?: Array<{ text?: string }> };
          };
          if (msg.method) {
            methods.push({
              method: msg.method,
              text: msg.params?.input?.[0]?.text,
              expectedTurnId: msg.params?.expectedTurnId,
            });
          }
          if (msg.method === "initialize") {
            c.emitJson({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "thread/start") {
            c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" } } });
          } else if (msg.method === "turn/start") {
            c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });
          } else if (msg.method === "turn/steer") {
            c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
          }
        });
        return child as unknown as ChildProcess;
      },
      callbacks: makeCallbacks(),
    });

    await driver.startTurn("Initial task");
    expect(await driver.steerTurn("use staging")).toBe(true);
    expect(await driver.steerTurn("check logs")).toBe(true);
    expect(methods.filter((m) => m.method === "turn/steer")).toEqual([
      { method: "turn/steer", text: "use staging", expectedTurnId: "turn-1" },
      { method: "turn/steer", text: "check logs", expectedTurnId: "turn-1" },
    ]);
    expect(methods.some((m) => m.method === "turn/interrupt")).toBe(false);

    // Pending approval blocks steering
    child.emitJson({
      jsonrpc: "2.0",
      id: 99,
      method: "item/commandExecution/requestApproval",
      params: { itemId: "item-1", command: "rm -rf /tmp/z" },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(await driver.steerTurn("must queue while approval pending")).toBe(false);
    await driver.stop(true);
  });

  it("ProtocolSessionManager falls back to queueing without interrupting when driver lacks native steer", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-fallback-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    let child!: FakeProtocolChild;
    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async () => ({
          built: { transport: "turn-codex-exec-json", argv: ["grok", "-p"], env: {} },
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: () => {},
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
      },
      {
        hq2Home,
        spawnProcess: () => {
          child = new FakeProtocolChild();
          return child as unknown as ChildProcess;
        },
      },
    );
    const session: AgentSession = {
      id: "s-grok",
      name: "grok-1",
      host: "local",
      harness: "grok",
      settings: {},
      cwd: hq2Home,
      tmuxSession: "hq2-solo-grok",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-12-07T15:00:00Z",
      lastActivityAt: "2026-12-07T15:00:00Z",
    };

    const first = await mgr.sendMessage(session, "Run build", {
      source: { kind: "human" },
      steerIfBusy: true,
    });
    expect(first).toEqual({ queued: false, steered: false });

    const second = await mgr.sendMessage(session, "use staging", {
      source: { kind: "human" },
      steerIfBusy: true,
    });
    // Must queue cleanly and NEVER kill/interrupt the running turn-cli process!
    expect(second).toEqual({ queued: true, steered: false });
    expect(child.killed).toBe(false);
    expect(mgr.getQueuedMessages(session.id)).toEqual(["use staging"]);
    await mgr.shutdownAll();
  });

  it("keeps a delayed second Codex correction bound to its original run and never steers a later unrelated run", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-runseq-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const session = makeSession({ id: "s-codex-seq", harness: "codex", cwd: hq2Home });
    const adapter = new CodexHarnessAdapter(hq2Home);
    const wire: Array<Record<string, unknown>> = [];
    let turn = 0;
    let held: { id: number } | null = null;
    let proc!: FakeProtocolChild;

    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async (s, prompt) => ({
          built: adapter.buildProtocolCommand({
            session: s,
            prompt,
            socketPath: join(hq2Home, "unused.sock"),
          }),
          env: {},
        }),
        onSessionIdDiscovered() {},
        onSessionPersisted() {},
        onStatusChange() {},
        onQueueChanged() {},
        onTurnCompleted() {},
      },
      {
        hq2Home,
        spawnProcess: () => {
          proc = new FakeProtocolChild((line, c) => {
            const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
            wire.push(msg);
            if (msg.method === "initialize") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fixture" } });
            } else if (msg.method === "thread/start") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "codex-thread" } } });
            } else if (msg.method === "turn/start") {
              turn += 1;
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: `T${turn}` } } });
            } else if (msg.method === "turn/steer") {
              if (!held && typeof msg.id === "number") {
                held = { id: msg.id };
              } else {
                c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { turnId: msg.params?.expectedTurnId } });
              }
            }
          });
          return proc as unknown as ChildProcess;
        },
      },
    );

    await mgr.sendMessage(session, "work in A");
    const first = mgr.tryNativeSteer(session, "first correction for A");
    const second = mgr.tryNativeSteer(session, "second correction for A");
    await vi.waitFor(() => expect(held).toBeTruthy());

    // Turn 1 finishes and unrelated Turn 2 starts BEFORE the first steer ack returns
    proc.emitJson({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "codex-thread", turn: { id: "T1", status: "completed" } },
    });
    await vi.waitFor(() => expect(mgr.isBusy(session.id)).toBe(false));
    await mgr.sendMessage(session, "unrelated work in B");
    expect(turn).toBe(2);

    proc.emitJson({ jsonrpc: "2.0", id: held!.id, result: { turnId: "T1" } });
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toBe(true);
    expect(r2).toBe(false);
    const steeredTurns = wire
      .filter((m) => m.method === "turn/steer")
      .map((m) => (m.params as { expectedTurnId?: string } | undefined)?.expectedTurnId);
    expect(steeredTurns).toEqual(["T1"]);
    await mgr.shutdownAll();
  });

  it("keeps corrections recoverable when ACP explicitly rejects an overlapping prompt (both fast and delayed)", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-acp-reject-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const session = makeSession({ id: "s-acp-reject", harness: "agy", cwd: hq2Home });
    const adapter = new AgyHarnessAdapter(hq2Home);
    let attempts = 0;

    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async (s, prompt) => ({
          built: adapter.buildProtocolCommand({
            session: s,
            prompt,
            socketPath: join(hq2Home, "unused.sock"),
          }),
          env: {},
        }),
        onSessionIdDiscovered() {},
        onSessionPersisted() {},
        onStatusChange() {},
        onQueueChanged() {},
        onTurnCompleted() {},
      },
      {
        hq2Home,
        spawnProcess: () => {
          return new FakeProtocolChild((line, c) => {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === "initialize") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-reject-1" } });
            } else if (msg.method === "session/prompt") {
              attempts += 1;
              if (attempts === 2) {
                // Fast explicit rejection while prompt #1 keeps running
                c.emitJson({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32602, message: "Cannot accept this prompt while busy" },
                });
              } else if (attempts === 3) {
                // Delayed explicit rejection (>35ms grace window) while prompt #1 still runs
                setTimeout(() => {
                  c.emitJson({
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: { code: -32602, message: "Late busy rejection" },
                  });
                }, 60);
              }
            }
          }) as unknown as ChildProcess;
        },
      },
    );

    await mgr.sendMessage(session, "first work");
    const fastRejected = await mgr.sendMessage(session, "use staging", {
      steerIfBusy: true,
      source: { kind: "human" },
    });
    expect(fastRejected).toEqual({ queued: true, steered: false });
    expect(mgr.isBusy(session.id)).toBe(true);
    expect(mgr.getQueuedMessages(session.id)).toEqual(["use staging"]);
    expect(
      mgr.getTranscript(session).items.some((i) => i.kind === "notice" && i.text === STEERED_NOTICE),
    ).toBe(false);

    // Delayed rejection after steerTurn returned true still re-queues and warns instead of dropping
    await mgr.sendMessage(session, "late correction", {
      steerIfBusy: true,
      source: { kind: "human" },
    });
    await vi.waitFor(() =>
      expect(mgr.getQueuedMessages(session.id)).toEqual(["use staging", "late correction"]),
    );
    expect(mgr.isBusy(session.id)).toBe(true);
    expect(
      mgr
        .getTranscript(session)
        .items.some((i) => i.kind === "notice" && i.text.includes("Late busy rejection")),
    ).toBe(true);
    await mgr.shutdownAll();
  });

  it.each(["rejection first", "original finishes first"] as const)(
    "retries a late-rejected ACP correction exactly once in either response order (%s) while preserving genuine run errors",
    async (ordering) => {
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-acp-order-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const session = makeSession({ id: `s-acp-order-${ordering}`, harness: "agy", cwd: hq2Home });
      const adapter = new AgyHarnessAdapter(hq2Home);
      const wire: Array<Record<string, unknown>> = [];
      let proc!: FakeProtocolChild;

      const mgr = new ProtocolSessionManager(
        {
          buildCommand: async (s, prompt) => ({
            built: adapter.buildProtocolCommand({
              session: s,
              prompt,
              socketPath: join(hq2Home, "unused.sock"),
            }),
            env: {},
          }),
          onSessionIdDiscovered() {},
          onSessionPersisted() {},
          onStatusChange() {},
          onQueueChanged() {},
          onTurnCompleted() {},
        },
        {
          hq2Home,
          spawnProcess: () => {
            proc = new FakeProtocolChild((line, c) => {
              const msg = JSON.parse(line) as { id?: number; method?: string };
              wire.push(msg);
              if (msg.method === "initialize") {
                c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
              } else if (msg.method === "session/new") {
                c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-order-1" } });
              }
            });
            return proc as unknown as ChildProcess;
          },
        },
      );

      const prompts = () => wire.filter((r) => r.method === "session/prompt") as Array<{
        id: number;
        params: { prompt: Array<{ text: string }> };
      }>;
      const finish = (id: number) =>
        proc.emitJson({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });

      await mgr.sendMessage(session, "original task");
      const receipt = await mgr.sendMessage(session, "use staging", {
        steerIfBusy: true,
        source: { kind: "human", label: "direct" },
      });
      expect(receipt.steered).toBe(true);
      const [original, correction] = prompts();

      if (ordering === "original finishes first") {
        finish(original!.id);
      }
      proc.emitJson({
        jsonrpc: "2.0",
        id: correction!.id,
        error: { code: -32602, message: "busy when request arrived" },
      });
      if (ordering === "rejection first") {
        await vi.waitFor(() => expect(mgr.getQueuedCount(session.id)).toBe(1));
        finish(original!.id);
      }
      await vi.waitFor(() => expect(prompts().length).toBe(3));
      expect(prompts()[2]!.params.prompt[0]!.text).toBe("use staging");
      finish(prompts()[2]!.id);
      await vi.waitFor(() => expect(mgr.isBusy(session.id)).toBe(false));
      expect(prompts().length).toBe(3);
      expect(mgr.getQueuedCount(session.id)).toBe(0);

      // Genuine run failure (non-busy error) after original handoff must surface as an error and NOT retry
      if (ordering === "original finishes first") {
        await mgr.sendMessage(session, "second task");
        await mgr.sendMessage(session, "real steer", {
          steerIfBusy: true,
          source: { kind: "human", label: "direct" },
        });
        const allPrompts = prompts();
        finish(allPrompts[3]!.id);
        proc.emitJson({
          jsonrpc: "2.0",
          id: allPrompts[4]!.id,
          error: { code: -32000, message: "Upstream model provider 500" },
        });
        await vi.waitFor(() => expect(mgr.isBusy(session.id)).toBe(false));
        expect(prompts().length).toBe(5);
        expect(mgr.getQueuedCount(session.id)).toBe(0);
        expect(
          mgr
            .getTranscript(session)
            .items.some((i) => i.kind === "error" && i.text.includes("Upstream model provider 500")),
        ).toBe(true);
      }
      await mgr.shutdownAll();
    },
  );

  it("preserves each ACP correction's original source when an earlier correction rejects after a second steer", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-acp-source-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const session = makeSession({ id: "s-acp-source", harness: "agy", cwd: hq2Home });
    const adapter = new AgyHarnessAdapter(hq2Home);
    const wire: Array<Record<string, unknown>> = [];
    let proc!: FakeProtocolChild;

    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async (s, prompt) => ({
          built: adapter.buildProtocolCommand({
            session: s,
            prompt,
            socketPath: join(hq2Home, "unused.sock"),
          }),
          env: {},
        }),
        onSessionIdDiscovered() {},
        onSessionPersisted() {},
        onStatusChange() {},
        onQueueChanged() {},
        onTurnCompleted() {},
      },
      {
        hq2Home,
        spawnProcess: () => {
          proc = new FakeProtocolChild((line, c) => {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            wire.push(msg);
            if (msg.method === "initialize") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-source-1" } });
            }
          });
          return proc as unknown as ChildProcess;
        },
      },
    );

    await mgr.sendMessage(session, "original task");
    const boardSource = { kind: "board" as const, channel: "hq/core", label: "work thread" };
    await mgr.sendMessage(session, "first correction", { steerIfBusy: true, source: boardSource });
    await mgr.sendMessage(session, "second correction", {
      steerIfBusy: true,
      source: { kind: "human", label: "direct" },
    });
    const firstSteer = wire.filter((r) => r.method === "session/prompt")[1] as { id: number };
    proc.emitJson({
      jsonrpc: "2.0",
      id: firstSteer.id,
      error: { code: -32602, message: "previously busy" },
    });
    await vi.waitFor(() => expect(mgr.getQueuedCount(session.id)).toBe(1));
    const [queued] = mgr.takeQueuedPrompts(session.id);
    expect(queued).toMatchObject({ text: "first correction", source: boardSource });
    await mgr.shutdownAll();
  });

  it.each([
    ["original completed first", -32000, "Upstream model provider 500"],
    ["correction failed first", -32000, "Upstream model provider 500"],
    ["original completed first", -32602, "Invalid params: unsupported content block"],
    ["original completed first", -32000, "Model provider busy: service capacity exhausted"],
  ] as const)(
    "surfaces a genuine ACP error once without replay in either response order (%s; %s; %s)",
    async (order, code, message) => {
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-acp-err-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const session = makeSession({ id: `s-acp-err-${order}-${code}`, harness: "agy", cwd: hq2Home });
      const adapter = new AgyHarnessAdapter(hq2Home);
      const wire: Array<Record<string, unknown>> = [];
      let proc!: FakeProtocolChild;

      const mgr = new ProtocolSessionManager(
        {
          buildCommand: async (s, prompt) => ({
            built: adapter.buildProtocolCommand({
              session: s,
              prompt,
              socketPath: join(hq2Home, "unused.sock"),
            }),
            env: {},
          }),
          onSessionIdDiscovered() {},
          onSessionPersisted() {},
          onStatusChange() {},
          onQueueChanged() {},
          onTurnCompleted() {},
        },
        {
          hq2Home,
          spawnProcess: () => {
            proc = new FakeProtocolChild((line, c) => {
              const msg = JSON.parse(line) as { id?: number; method?: string };
              wire.push(msg);
              if (msg.method === "initialize") {
                c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
              } else if (msg.method === "session/new") {
                c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-err-1" } });
              }
            });
            return proc as unknown as ChildProcess;
          },
        },
      );

      const prompts = () => wire.filter((r) => r.method === "session/prompt") as Array<{ id: number }>;
      const finishOriginal = () =>
        proc.emitJson({ jsonrpc: "2.0", id: prompts()[0]!.id, result: { stopReason: "end_turn" } });

      await mgr.sendMessage(session, "prepare note");
      const receipt = await mgr.sendMessage(session, "amend the note", {
        steerIfBusy: true,
        source: { kind: "human" },
      });
      expect(receipt.steered).toBe(true);

      if (order === "original completed first") finishOriginal();
      proc.emitJson({ jsonrpc: "2.0", id: prompts()[1]!.id, error: { code, message } });
      if (order === "correction failed first") {
        await new Promise<void>((resolve) => setImmediate(resolve));
        finishOriginal();
      }
      await vi.waitFor(() => expect(prompts().length > 2 || !mgr.isBusy(session.id)).toBe(true));
      const errorVisible = mgr
        .getTranscript(session)
        .items.some((item) => item.kind === "error" && item.text.includes(message));
      expect({ attempts: prompts().length, errorVisible }).toEqual({
        attempts: 2,
        errorVisible: true,
      });
      await mgr.shutdownAll();
    },
  );

  it("replays two refused ACP corrections in original send order even when the second refusal arrives first", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-acp-sendorder-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const session = makeSession({ id: "s-acp-sendorder", harness: "agy", cwd: hq2Home });
    const adapter = new AgyHarnessAdapter(hq2Home);
    const wire: Array<Record<string, unknown>> = [];
    let proc!: FakeProtocolChild;

    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async (s, prompt) => ({
          built: adapter.buildProtocolCommand({
            session: s,
            prompt,
            socketPath: join(hq2Home, "unused.sock"),
          }),
          env: {},
        }),
        onSessionIdDiscovered() {},
        onSessionPersisted() {},
        onStatusChange() {},
        onQueueChanged() {},
        onTurnCompleted() {},
      },
      {
        hq2Home,
        spawnProcess: () => {
          proc = new FakeProtocolChild((line, c) => {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            wire.push(msg);
            if (msg.method === "initialize") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sendorder-1" } });
            }
          });
          return proc as unknown as ChildProcess;
        },
      },
    );

    const prompts = () =>
      wire.filter((r) => r.method === "session/prompt") as Array<{
        id: number;
        params: { prompt: Array<{ text: string }> };
      }>;
    const finish = (id: number) =>
      proc.emitJson({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });

    await mgr.sendMessage(session, "prepare note");
    const corrections = ["use the long title", "actually use the short title"];
    for (const text of corrections) {
      const receipt = await mgr.sendMessage(session, text, {
        steerIfBusy: true,
        source: { kind: "human" },
      });
      expect(receipt.steered).toBe(true);
    }
    const [original, first, second] = prompts();
    for (const req of [second!, first!]) {
      proc.emitJson({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32602,
          message: "Concurrent prompts are not supported while the session is busy",
        },
      });
    }
    await vi.waitFor(() => expect(mgr.getQueuedCount(session.id)).toBe(2));
    finish(original!.id);
    await vi.waitFor(() => expect(prompts()).toHaveLength(4));
    finish(prompts()[3]!.id);
    await vi.waitFor(() => expect(prompts()).toHaveLength(5));
    expect(prompts().slice(3).map((req) => req.params.prompt[0]!.text)).toEqual(corrections);
    await mgr.shutdownAll();
  });

  it("reports an immediately rejected non-overlap ACP correction honestly and keeps the original successful task healthy", async () => {
    const rejection = "Invalid params: unsupported content block";
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-acp-imm-rej-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const session = makeSession({ id: "s-acp-imm-rej", harness: "agy", cwd: hq2Home });
    const adapter = new AgyHarnessAdapter(hq2Home);
    const wire: Array<Record<string, unknown>> = [];
    const completions: Array<{ succeeded?: boolean } | undefined> = [];
    let requestCount = 0;
    let proc!: FakeProtocolChild;

    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async (s, prompt) => ({
          built: adapter.buildProtocolCommand({
            session: s,
            prompt,
            socketPath: join(hq2Home, "unused.sock"),
          }),
          env: {},
        }),
        onSessionIdDiscovered() {},
        onSessionPersisted() {},
        onStatusChange() {},
        onQueueChanged() {},
        onTurnCompleted(_id, outcome) {
          completions.push(outcome);
        },
      },
      {
        hq2Home,
        spawnProcess: () => {
          proc = new FakeProtocolChild((line, c) => {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            wire.push(msg);
            if (msg.method === "initialize") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-imm-rej-1" } });
            } else if (msg.method === "session/prompt" && ++requestCount === 2) {
              c.emitJson({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32602, message: rejection },
              });
            }
          });
          return proc as unknown as ChildProcess;
        },
      },
    );

    await mgr.sendMessage(session, "original task");
    const receipt = await mgr.sendMessage(session, "correction", {
      steerIfBusy: true,
      source: { kind: "human" },
    });
    const originalRequest = wire.find((r) => r.method === "session/prompt") as { id: number };
    proc.emitJson({ jsonrpc: "2.0", id: originalRequest.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(completions).toHaveLength(1));

    const items = mgr.getTranscript(session).items;
    expect({
      successReceipt: receipt.steered,
      rejected: receipt.rejected,
      successNotice: items.some((i) => i.kind === "notice" && i.text === STEERED_NOTICE),
      requestError: items.filter((i) => i.kind === "error" && i.text.includes(rejection)).length,
      queued: mgr.getQueuedCount(session.id),
      requests: requestCount,
      originalSucceeded: completions[0]?.succeeded,
    }).toEqual({
      successReceipt: false,
      rejected: true,
      successNotice: false,
      requestError: 1,
      queued: 0,
      requests: 2,
      originalSucceeded: true,
    });
    await mgr.shutdownAll();
  });

  it.each([
    "Concurrent prompts are not supported while the session is busy",
    "Concurrent prompts are unsupported while the session is busy",
  ])("queues an explicit ACP concurrent-prompt refusal once: %s", async (message) => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-acp-conc-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const session = makeSession({ id: "s-acp-conc", harness: "agy", cwd: hq2Home });
    const adapter = new AgyHarnessAdapter(hq2Home);
    const wire: Array<Record<string, unknown>> = [];
    let requestCount = 0;
    let proc!: FakeProtocolChild;

    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async (s, prompt) => ({
          built: adapter.buildProtocolCommand({
            session: s,
            prompt,
            socketPath: join(hq2Home, "unused.sock"),
          }),
          env: {},
        }),
        onSessionIdDiscovered() {},
        onSessionPersisted() {},
        onStatusChange() {},
        onQueueChanged() {},
        onTurnCompleted() {},
      },
      {
        hq2Home,
        spawnProcess: () => {
          proc = new FakeProtocolChild((line, c) => {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            wire.push(msg);
            if (msg.method === "initialize") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              c.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-conc-1" } });
            } else if (msg.method === "session/prompt" && ++requestCount === 2) {
              c.emitJson({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32602, message },
              });
            }
          });
          return proc as unknown as ChildProcess;
        },
      },
    );

    await mgr.sendMessage(session, "original task");
    const receipt = await mgr.sendMessage(session, "correction", {
      steerIfBusy: true,
      source: { kind: "human" },
    });
    const prompts = () =>
      wire.filter((r) => r.method === "session/prompt") as Array<{
        id: number;
        params: { prompt: Array<{ text: string }> };
      }>;
    proc.emitJson({ jsonrpc: "2.0", id: prompts()[0]!.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(prompts().length === 3 || !mgr.isBusy(session.id)).toBe(true));
    expect({ queued: receipt.queued, steered: receipt.steered, requestCount }).toEqual({
      queued: true,
      steered: false,
      requestCount: 3,
    });
    expect(prompts()[2]!.params.prompt[0]!.text).toBe("correction");
    await mgr.shutdownAll();
  });
});

describe("Daemon steering policy: thread-scoped human steering vs peer/unrelated/permission queueing", () => {
  function createDaemonHarness(onLine?: (line: string, child: FakeProtocolChild) => void) {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-steer-daemon-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const children = new Map<string, FakeProtocolChild>();
    const spawnProtocolProcess: SpawnProcessFn = (_bin, _args, opts) => {
      const sid = opts.env.HQ2_SESSION_ID ?? "unknown";
      const child = new FakeProtocolChild(onLine);
      children.set(sid, child);
      return child as unknown as ChildProcess;
    };
    const boardRecords: Array<{ id: string; channel: string; threadId?: string; text: string; asProfile?: string }> = [];
    let seq = 1;
    const boardRouter = new BoardRouter({
      boardConfig: { scope: "acme", name: "eng" },
      runner: async (_cmd, args) => {
        const sub = args[1];
        if (sub === "post") {
          const id = `msg_post_${seq++}`;
          const channel = args[2]!;
          const text = args[3]!;
          const asIdx = args.indexOf("--as");
          const asProfile = asIdx >= 0 ? args[asIdx + 1] : undefined;
          boardRecords.push({ id, channel, text, asProfile });
          return {
            stdout: JSON.stringify({
              id,
              channel,
              text,
              createdAt: new Date().toISOString(),
              by: asProfile ? { profile: asProfile } : { handle: "Aa12Bb34Cc56Dd78Ee90Ff12" },
            }),
            stderr: "",
          };
        }
        if (sub === "reply") {
          const id = `msg_reply_${seq++}`;
          const threadId = args[2]!;
          const text = args[3]!;
          const asIdx = args.indexOf("--as");
          const asProfile = asIdx >= 0 ? args[asIdx + 1] : undefined;
          boardRecords.push({ id, channel: "hq/core", threadId, text, asProfile });
          return {
            stdout: JSON.stringify({
              id,
              channel: "hq/core",
              threadId,
              parentId: threadId,
              text,
              createdAt: new Date().toISOString(),
              by: asProfile ? { profile: asProfile } : { handle: "Aa12Bb34Cc56Dd78Ee90Ff12" },
            }),
            stderr: "",
          };
        }
        return { stdout: JSON.stringify({ messages: [], cursor: "c0" }), stderr: "" };
      },
    });
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(hq2Home),
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));
    return { hq2Home, daemon, children, boardRouter, boardRecords };
  }

  it("steers on active-thread human reply and direct DM, while queueing unrelated thread, ambiguous multi-thread, peer message, explicit /queue, and pending permission", async () => {
    const { hq2Home, daemon, children } = createDaemonHarness();
    await daemon.start({ listenSocket: false });
    const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
    const alice = await daemon.createSession({
      name: "alice",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-alice",
    });
    const bob = await daemon.createSession({
      name: "bob",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-bob",
    });

    // 1. Start Bob working on thread A (`th_A`)
    const wakeA = await daemon.sendWakeupToSession(bob.id, {
      id: "w-init",
      threadId: "th_A",
      channel: team.boardChannel,
      reason: "mention",
      summary: "Run full build",
      author: "meir",
      messageId: "m-init",
      isHuman: true,
      receivedAt: new Date().toISOString(),
      messages: [{ id: "m-init", author: "meir", text: "@hq2/core-bob Run full build", createdAt: new Date().toISOString() }],
    });
    expect(wakeA).toMatchObject({ delivered: true, queued: false });
    const bobChild = children.get(bob.id)!;
    expect(bobChild).toBeDefined();
    expect(bobChild.stdinLines).toHaveLength(1);

    // 2. Human reply in the SAME active thread `th_A` -> STEERS in place!
    const steerSameThread = await daemon.sendWakeupToSession(bob.id, {
      id: "w-steer-1",
      threadId: "th_A",
      channel: team.boardChannel,
      reason: "mention",
      summary: "use staging database",
      author: "meir",
      messageId: "m-steer-1",
      isHuman: true,
      receivedAt: new Date().toISOString(),
      messages: [{ id: "m-steer-1", author: "meir", text: "@hq2/core-bob use staging database", createdAt: new Date().toISOString() }],
    });
    expect(steerSameThread).toMatchObject({ delivered: true, steered: true, queued: false });
    expect(bobChild.stdinLines).toHaveLength(2);
    expect(bobChild.stdinLines[1]).toContain("use staging database");

    // 3. Second human correction in `th_A` -> STEERS in order!
    const steerSameThread2 = await daemon.sendWakeupToSession(bob.id, {
      id: "w-steer-2",
      threadId: "th_A",
      channel: team.boardChannel,
      reason: "mention",
      summary: "and capture stderr",
      author: "meir",
      messageId: "m-steer-2",
      isHuman: true,
      receivedAt: new Date().toISOString(),
      messages: [{ id: "m-steer-2", author: "meir", text: "@hq2/core-bob and capture stderr", createdAt: new Date().toISOString() }],
    });
    expect(steerSameThread2).toMatchObject({ delivered: true, steered: true, queued: false });
    expect(bobChild.stdinLines).toHaveLength(3);
    expect(bobChild.stdinLines[2]).toContain("and capture stderr");

    // 4. Human reply in an UNRELATED thread `th_B` -> QUEUES!
    const unrelated = await daemon.sendWakeupToSession(bob.id, {
      id: "w-other",
      threadId: "th_B",
      channel: team.boardChannel,
      reason: "mention",
      summary: "unrelated project B task",
      author: "meir",
      messageId: "m-other",
      isHuman: true,
      receivedAt: new Date().toISOString(),
      messages: [{ id: "m-other", author: "meir", text: "@hq2/core-bob unrelated project B task", createdAt: new Date().toISOString() }],
    });
    expect(unrelated).toMatchObject({ delivered: false, queued: true });
    expect(unrelated.steered).toBeFalsy();
    expect(bobChild.stdinLines).toHaveLength(3);

    // 5. Peer agent message in the SAME active thread `th_A` -> QUEUES (`isHuman: false`)!
    const peerMsg = await daemon.sendWakeupToSession(bob.id, {
      id: "w-peer",
      threadId: "th_A",
      channel: team.boardChannel,
      reason: "mention",
      summary: "peer status ping",
      author: alice.boardProfile,
      messageId: "m-peer",
      isHuman: false,
      receivedAt: new Date().toISOString(),
      messages: [{ id: "m-peer", author: alice.boardProfile!, text: "@hq2/core-bob peer status ping", createdAt: new Date().toISOString() }],
    });
    expect(peerMsg).toMatchObject({ delivered: false, queued: true });
    expect(peerMsg.steered).toBeFalsy();
    expect(bobChild.stdinLines).toHaveLength(3);

    // 6. Direct human DM -> STEERS by default; explicit `delivery: "queue"` -> QUEUES!
    const dmSteer = await daemon.sendInputToSession(bob.id, "also run lint", {
      literal: true,
      enter: true,
      textOnly: true,
      source: { kind: "human", label: "session" },
    });
    expect(dmSteer).toEqual({ delivered: true, steered: true, queued: false });
    expect(bobChild.stdinLines).toHaveLength(4);
    expect(bobChild.stdinLines[3]).toContain("also run lint");

    const dmQueue = await daemon.sendInputToSession(bob.id, "separate follow-up task", {
      literal: true,
      enter: true,
      textOnly: true,
      delivery: "queue",
      source: { kind: "human", label: "session" },
    });
    expect(dmQueue).toEqual({ delivered: false, steered: false, queued: true });
    expect(bobChild.stdinLines).toHaveLength(4);

    // 7. Ambiguous multi-thread active run -> human reply in `th_A` QUEUES!
    const bobLive = (daemon as unknown as { state: { sessions: AgentSession[] } }).state.sessions.find(
      (s) => s.id === bob.id,
    )!;
    bobLive.activeBoardThreadIds = ["th_A", "th_C"];
    const ambiguous = await daemon.sendWakeupToSession(bob.id, {
      id: "w-ambig",
      threadId: "th_A",
      channel: team.boardChannel,
      reason: "mention",
      summary: "ambiguous check",
      author: "meir",
      messageId: "m-ambig",
      isHuman: true,
      receivedAt: new Date().toISOString(),
      messages: [{ id: "m-ambig", author: "meir", text: "@hq2/core-bob ambiguous check", createdAt: new Date().toISOString() }],
    });
    expect(ambiguous).toMatchObject({ delivered: false, queued: true });
    expect(ambiguous.steered).toBeFalsy();
    expect(bobChild.stdinLines).toHaveLength(4);

    // 8. Restore single active thread, trigger a pending permission -> BOTH Board reply AND direct DM MUST QUEUE!
    bobLive.activeBoardThreadIds = ["th_A"];
    bobChild.emitJson({
      type: "control_request",
      request_id: "perm_req_1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "git push" } },
    });
    await new Promise((r) => setTimeout(r, 20));

    const duringPermBoard = await daemon.sendWakeupToSession(bob.id, {
      id: "w-perm",
      threadId: "th_A",
      channel: team.boardChannel,
      reason: "mention",
      summary: "wait for my approval",
      author: "meir",
      messageId: "m-perm",
      isHuman: true,
      receivedAt: new Date().toISOString(),
      messages: [{ id: "m-perm", author: "meir", text: "@hq2/core-bob wait for my approval", createdAt: new Date().toISOString() }],
    });
    expect(duringPermBoard).toMatchObject({ delivered: false, queued: true });
    expect(duringPermBoard.steered).toBeFalsy();

    const duringPermDm = await daemon.sendInputToSession(bob.id, "direct during permission", {
      literal: true,
      enter: true,
      textOnly: true,
      source: { kind: "human", label: "session" },
    });
    expect(duringPermDm).toEqual({ delivered: false, steered: false, queued: true });
    expect(bobChild.stdinLines).toHaveLength(4);
  });

  it("preserves Board steering arrival order when preparing the first prompt takes longer, and never steers a subsequent run", async () => {
    const { hq2Home, daemon, children } = createDaemonHarness();
    await daemon.start({ listenSocket: false });
    const session = await daemon.createSession({ name: "ella", harness: "claude", cwd: hq2Home });
    const makeWakeup = (id: string, threadId = "thread-A") => ({
      id,
      messageId: id,
      threadId,
      channel: "hq/core",
      reason: "mention" as const,
      isHuman: true,
      author: "operator",
      summary: id,
      receivedAt: new Date().toISOString(),
      messages: [{ id, author: "operator", text: id, createdAt: new Date().toISOString() }],
    });

    await daemon.sendWakeupToSession(session.id, makeWakeup("initial"));
    const child = children.get(session.id)!;
    const subject = daemon as unknown as {
      renderThreadNotes(s: AgentSession, events: ReturnType<typeof makeWakeup>[]): Promise<string>;
    };
    const origRender = subject.renderThreadNotes.bind(subject);
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let releaseLate!: () => void;
    const holdLate = new Promise<void>((r) => {
      releaseLate = r;
    });
    subject.renderThreadNotes = async (s, events) => {
      if (events[0]?.id === "first-correction") await holdFirst;
      if (events[0]?.id === "late-for-run-1") await holdLate;
      return origRender(s, events);
    };

    const first = daemon.sendWakeupToSession(session.id, makeWakeup("first-correction"));
    const second = daemon.sendWakeupToSession(session.id, makeWakeup("second-correction"));
    await new Promise((r) => setTimeout(r, 25));
    releaseFirst();
    await Promise.all([first, second]);

    const steeredOrder = child.stdinLines
      .slice(1)
      .map((line) => (line.includes("first-correction") ? "first" : "second"));
    expect(steeredOrder).toEqual(["first", "second"]);

    // Now hold a correction for run 1 while run 1 finishes and run 2 starts on another thread:
    // the held correction must NOT steer run 2 and must stay queued for thread-A!
    const lateForRun1 = daemon.sendWakeupToSession(session.id, makeWakeup("late-for-run-1", "thread-A"));
    await new Promise((r) => setTimeout(r, 15));
    child.emitJson({ type: "result", subtype: "success", result: "run 1 done" });
    await vi.waitFor(() => expect(daemon.protocolManager.isBusy(session.id)).toBe(false));
    await daemon.sendWakeupToSession(session.id, makeWakeup("run-2-task", "thread-B"));
    const linesBeforeRelease = child.stdinLines.length;
    releaseLate();
    const lateRes = await lateForRun1;
    expect(lateRes).toMatchObject({ delivered: false, queued: true });
    expect(child.stdinLines).toHaveLength(linesBeforeRelease);
  });

  it.each([
    { attached: 0, status: "working" as const },
    { attached: 1, status: "working" as const },
    { attached: 0, status: "waiting_for_input" as const },
  ])(
    "queues an ordinary human DM in an interactive session ($status, attached=$attached) without killing or writing to tmux, then delivers once idle and detached",
    async ({ attached, status }) => {
      const { hq2Home, daemon, children } = createDaemonHarness();
      await daemon.start({ listenSocket: false });
      const session = await daemon.createSession({ name: "ella", harness: "claude", cwd: hq2Home });
      const live = (await daemon.prepareAttachSession(session.id)).session;
      live.harnessSessionId = "claude-sess-interactive-1";
      live.status = status;
      live.attachedClients = attached;

      const tmux = (daemon as unknown as { tmux: TmuxController }).tmux;
      const kill = vi.spyOn(tmux, "killSession");
      const write = vi.spyOn(tmux, "sendText");
      vi.spyOn(tmux, "hasSession").mockResolvedValue(true);

      const res = await daemon.sendInputToSession(session.id, "use staging", {
        literal: true,
        enter: true,
        textOnly: true,
        source: { kind: "human", label: "session" },
      });
      expect(res).toEqual({ delivered: false, steered: false, queued: true });
      expect(kill).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(live.runtimeMode).toBe("interactive");
      expect(daemon.protocolManager.getQueuedMessages(session.id)).toEqual(["use staging"]);

      // Once the interactive session returns to idle and detached, flushing hands back cleanly and delivers it!
      live.status = "completed";
      live.attachedClients = 0;
      const flushed = await daemon.flushQueuedWakeups(session.id);
      expect(flushed).toBe(true);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(live.runtimeMode).toBe("protocol");
      expect(children.get(session.id)?.stdinLines.some((l) => l.includes("use staging"))).toBe(true);
    },
  );

  it("drains multiple queued interactive DMs after handing back a previously used protocol session (clears closingForAttach)", async () => {
    const { hq2Home, daemon, children } = createDaemonHarness();
    await daemon.start({ listenSocket: false });
    const session = await daemon.createSession({ name: "ella", harness: "claude", cwd: hq2Home });
    const ordinary = {
      literal: true,
      enter: true,
      textOnly: true,
      source: { kind: "human" as const, label: "direct" },
    };

    // Complete one protocol turn first so the entry exists and prepareAttachSession sets closingForAttach
    await daemon.sendInputToSession(session.id, "initial task", ordinary);
    const beforeAttach = children.get(session.id)!;
    beforeAttach.emitJson({ type: "system", subtype: "init", session_id: "fixture-claude-session" });
    beforeAttach.emitJson({ type: "result", subtype: "success", result: "finished initial task" });
    await vi.waitFor(() => expect(daemon.protocolManager.isBusy(session.id)).toBe(false));

    const live = (await daemon.prepareAttachSession(session.id, { allowInterrupt: false })).session;
    live.status = "working";
    live.attachedClients = 1;
    const tmux = (daemon as unknown as { tmux: TmuxController }).tmux;
    vi.spyOn(tmux, "hasSession").mockResolvedValue(true);
    const write = vi.spyOn(tmux, "sendText");

    for (const text of ["use staging", "check logs"]) {
      expect((await daemon.sendInputToSession(live.id, text, ordinary)).queued).toBe(true);
    }
    expect(await daemon.flushQueuedWakeups(live.id)).toBe(false);

    live.status = "completed";
    live.attachedClients = 0;
    expect(await daemon.flushQueuedWakeups(live.id)).toBe(true);
    const resumed = children.get(live.id)!;
    expect(resumed.stdinLines.some((l) => l.includes("use staging"))).toBe(true);
    expect(daemon.protocolManager.getQueuedMessages(live.id)).toEqual(["check logs"]);

    resumed.emitJson({ type: "result", subtype: "success", result: "done 1" });
    await vi.waitFor(() => expect(resumed.stdinLines.some((l) => l.includes("check logs"))).toBe(true));
    resumed.emitJson({ type: "result", subtype: "success", result: "done 2" });
    await vi.waitFor(() => expect(daemon.protocolManager.isBusy(live.id)).toBe(false));
    expect(
      resumed.stdinLines.filter((l) => l.includes("use staging") || l.includes("check logs")),
    ).toHaveLength(2);
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps an immediately rejected ACP Board correction out of queuedWakeups and out of the next run", async () => {
    const requests: Array<{ id: number; text: string }> = [];
    const { daemon, hq2Home, children } = createDaemonHarness((line, child) => {
      const msg = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: { prompt?: Array<{ text: string }> };
      };
      const result = (value: object) => child.emitJson({ jsonrpc: "2.0", id: msg.id, result: value });
      if (msg.method === "initialize") result({ protocolVersion: 1 });
      else if (msg.method === "session/new") result({ sessionId: "review-acp" });
      else if (msg.method === "session/load") result({});
      else if (msg.method === "session/prompt") {
        requests.push({ id: msg.id!, text: msg.params!.prompt![0]!.text });
        if (requests.length === 2) {
          child.emitJson({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "Invalid params: unsupported content block" },
          });
        }
      } else if (msg.id !== undefined) result({});
    });
    await daemon.start({ listenSocket: false });
    const session = await daemon.createSession({ name: "ella", harness: "agy", cwd: hq2Home });
    const makeWake = (id: string) => ({
      id,
      messageId: id,
      threadId: "thread-A",
      channel: "hq/core",
      reason: "mention" as const,
      isHuman: true,
      author: "operator",
      summary: id,
      receivedAt: new Date().toISOString(),
      messages: [{ id, author: "operator", text: id, createdAt: new Date().toISOString() }],
    });

    await daemon.sendWakeupToSession(session.id, makeWake("original"), "original task");
    expect(requests).toHaveLength(1);

    const receipt = await daemon.sendWakeupToSession(
      session.id,
      makeWake("same-thread-correction"),
      "use staging",
    );
    const initiallyQueued =
      daemon.getSnapshot().sessions.find((s) => s.id === session.id)!.queuedWakeups.length;
    children
      .get(session.id)!
      .emitJson({ jsonrpc: "2.0", id: requests[0]!.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() =>
      expect(requests.length > 2 || !daemon.protocolManager.isBusy(session.id)).toBe(true),
    );
    await daemon.flushQueuedWakeups(session.id);

    expect({
      delivered: receipt.delivered,
      queued: receipt.queued,
      rejected: receipt.rejected,
      initiallyQueued,
      calls: requests.length,
    }).toEqual({
      delivered: false,
      queued: false,
      rejected: true,
      initiallyQueued: 0,
      calls: 2,
    });
  });

  it("answers a still-open ACP permission from Activity after the prompt completes and the client reconnects", async () => {
    let promptId: number | undefined;
    const { daemon, hq2Home, children } = createDaemonHarness((line, child) => {
      const msg = JSON.parse(line);
      if (msg.method === "session/prompt") promptId = msg.id;
      else if (msg.method && msg.id !== undefined) {
        child.emitJson({
          jsonrpc: "2.0", id: msg.id,
          result: msg.method === "session/new" ? { sessionId: "fixture" } : {},
        });
      }
    });
    await daemon.start();
    const session = await daemon.createSession({ name: "reader", harness: "agy", cwd: hq2Home });
    await daemon.sendInputToSession(session.id, "Read the marker file", { literal: true, enter: true });
    const child = children.get(session.id)!;
    const command = Array.from({ length: 15 }, (_, i) =>
      `printf 'marker-${i}' # `.padEnd(i === 14 ? 189 : 192, "x"),
    ).join("\n");
    expect(command).toHaveLength(2891);
    const toolCall = {
      toolCallId: "read-marker", kind: "execute", title: command, rawInput: { CommandLine: command },
    };
    child.emitJson({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "fixture", update: { sessionUpdate: "tool_call", ...toolCall, status: "pending" } },
    });
    child.emitJson({
      jsonrpc: "2.0", id: "native-42", method: "session/request_permission",
      params: { sessionId: "fixture", toolCall, options: [
        { optionId: "read:42", name: "Always allow reading marker", kind: "allow_always" },
        { optionId: "skip:42", name: "Skip reading marker", kind: "reject_once" },
      ] },
    });
    const first = new Hq2Client({ hq2Home, autoStart: false });
    let interactionId: string | undefined;
    try {
      const pending = (await first.snapshot()).sessions.find(s => s.id === session.id)?.pendingInteraction;
      expect(pending?.detail).toBe(command);
      const transcript = await daemon.getSessionTranscript(session.id);
      const historyItem = transcript.items.find(item => item.kind === "permission");
      expect(historyItem).toMatchObject({ kind: "permission", status: "pending" });
      expect(historyItem?.id).not.toBe(pending?.id);
      if (historyItem?.kind === "permission") expect(historyItem.summary).toHaveLength(140);
      interactionId = pending?.id;
    } finally {
      first.close();
    }
    expect(promptId).toBeDefined();
    child.emitJson({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    const client = new Hq2Client({ hq2Home, autoStart: false });
    cleanups.push(() => client.close());
    const snap = await client.snapshot();
    expect(snap.sessions.find(s => s.id === session.id)?.pendingInteraction?.options.map(o => o.id)).toContain("read:42");
    const keyResult = await client.call("session.sendInput", {
      target: session.id, input: "y", options: { literal: false },
    });
    expect(keyResult).toMatchObject({ delivered: false, rejected: true, queued: false, error: expect.stringContaining("Activity") });
    const respondInteraction = vi.fn((params) => client.call("session.respondInteraction", params));
    const backend = {
      getSnapshot: () => client.snapshot(),
      subscribe: () => () => {},
      capturePane: async () => "",
      getTranscript: daemon.getSessionTranscript.bind(daemon),
      listBoardThreads: async () => [], listTemplates: async () => [], getLocalMessages: async () => [],
      listAllTemplates: async () => ({ team: [], system: [] }),
      setLastConversation: async () => {}, markActivityRead: async () => {},
      respondInteraction,
    } as unknown as WorkspaceRedesignBackend;
    const tui = await renderTui(createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: hq2Home }),
      { columns: 140, rows: 36 });
    try {
      for (const key of ["\x0b", ..."Activity", "\r", "\r"]) {
        tui.stdin.write(key);
        await tui.settle();
      }
      expect(tui.lastFrame()).toContain("Always allow reading marker");
      vi.spyOn(child.stdin, "write").mockImplementationOnce(() => {
        throw new Error("fixture refuses this write");
      });
      for (const key of ["\t", "\r"]) {
        tui.stdin.write(key);
        await tui.settle();
      }
      expect(tui.lastFrame()).toContain("Enter to try again");
      expect(child.stdinLines.map(line => JSON.parse(line)).some(msg => msg.id === "native-42")).toBe(false);
      expect((await client.snapshot()).sessions.find(s => s.id === session.id)?.pendingInteraction?.id).toBe(interactionId);
      tui.stdin.write("\r");
      await tui.settle();
      expect(respondInteraction).toHaveBeenCalledTimes(2);
      expect(respondInteraction).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: session.id, interactionId, optionId: "read:42",
      }));
      expect(child.stdinLines.map(line => JSON.parse(line))).toContainEqual({
        jsonrpc: "2.0", id: "native-42", result: { outcome: { outcome: "selected", optionId: "read:42" } },
      });
      expect((await client.snapshot()).sessions.find(s => s.id === session.id)?.pendingInteraction).toBeFalsy();
    } finally {
      await tui.unmount();
    }
  });

  it("restores a rejected private correction into the WorkspaceApp composer so the operator can edit and retry", async () => {
    const requests: Array<{ id: number; text: string }> = [];
    const { daemon, hq2Home } = createDaemonHarness((line, child) => {
      const msg = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: { prompt?: Array<{ text: string }> };
      };
      const result = (value: object) => child.emitJson({ jsonrpc: "2.0", id: msg.id, result: value });
      if (msg.method === "initialize") result({ protocolVersion: 1 });
      else if (msg.method === "session/new") result({ sessionId: "review-acp-ui" });
      else if (msg.method === "session/load") result({});
      else if (msg.method === "session/prompt") {
        requests.push({ id: msg.id!, text: msg.params!.prompt![0]!.text });
        if (requests.length === 2) {
          child.emitJson({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "Invalid params: unsupported content block" },
          });
        }
      } else if (msg.id !== undefined) result({});
    });
    await daemon.start({ listenSocket: false });
    const session = await daemon.createSession({ name: "ella", harness: "agy", cwd: hq2Home });
    await daemon.sendWakeupToSession(
      session.id,
      {
        id: "orig",
        messageId: "orig",
        threadId: "thread-A",
        channel: "hq/core",
        reason: "mention",
        isHuman: true,
        author: "operator",
        summary: "orig",
        receivedAt: new Date().toISOString(),
        messages: [{ id: "orig", author: "operator", text: "orig", createdAt: new Date().toISOString() }],
      },
      "original task",
    );

    const snap = daemon.getSnapshot();
    snap.workspace!.lastConversationId = `standalone:${session.id}`;
    const sendInput = vi.fn(daemon.sendInputToSession.bind(daemon));
    const backend = {
      getSnapshot: async () => snap,
      subscribe: () => () => {},
      capturePane: async () => "",
      getTranscript: daemon.getSessionTranscript.bind(daemon),
      sendInput,
      listBoardThreads: async () => [],
      listTemplates: async () => [],
      getLocalMessages: async () => [],
      listAllTemplates: async () => ({ team: [], system: [] }),
      setLastConversation: async () => {},
      markActivityRead: async () => {},
    } as unknown as WorkspaceRedesignBackend;

    const tui = await renderTui(
      createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: session.cwd }),
      { columns: 140, rows: 36 },
    );
    try {
      await tui.settle();
      tui.stdin.write("use staging\r");
      await tui.settle();
      expect(sendInput).toHaveBeenCalledTimes(1);
      tui.stdin.write(" please\r");
      await tui.settle();
      expect(sendInput).toHaveBeenCalledTimes(2);
      expect(sendInput.mock.calls.map((call) => call[1])).toEqual([
        "use staging",
        "use staging please",
      ]);
    } finally {
      await tui.unmount();
    }
  });
});

describe("TUI pre-send wording & post-send delivery status honesty", () => {
  const WHEN = "2026-12-07T15:00:00Z";
  const TEAM = { id: "t1", name: "core", boardChannel: "hq/core", createdAt: WHEN };

  function makeAgent(id: string, name: string, over: Partial<AgentSession> = {}): AgentSession {
    return {
      id,
      name,
      host: "local",
      harness: "claude",
      runtimeMode: "protocol",
      supportsSteer: true,
      settings: {},
      cwd: "/repo",
      tmuxSession: `hq2-${name}`,
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: WHEN,
      lastActivityAt: WHEN,
      ...over,
    };
  }

  it("distinguishes steer-at-next-step vs wait-until-finished in pre-send composer wording and formats honest delivery toasts", () => {
    const busyOnA = makeAgent("s1", "fable", {
      teamId: TEAM.id,
      boardProfile: "core-fable",
      activeBoardThreadId: "th_A",
      activeBoardThreadIds: ["th_A"],
    });
    const busyNoSteer = makeAgent("s2", "grok", {
      teamId: TEAM.id,
      boardProfile: "core-grok",
      harness: "grok",
      supportsSteer: false,
      activeBoardThreadId: "th_A",
      activeBoardThreadIds: ["th_A"],
    });
    const ws = createEmptyWorkspaceState();
    const snap: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [busyOnA, busyNoSteer],
      teams: [TEAM],
      boardConfigured: true,
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [],
      pluginViews: [],
      plugins: [],
      workspace: ws,
      artifacts: [],
    };

    expect(canSessionSteerNow(busyOnA, { kind: "thread", threadId: "th_A" })).toBe(true);
    expect(canSessionSteerNow(busyOnA, { kind: "thread", threadId: "th_B" })).toBe(false);
    expect(canSessionSteerNow(busyNoSteer, { kind: "thread", threadId: "th_A" })).toBe(false);

    const sameThread = resolveComposerAudience({
      target: { kind: "team", teamId: TEAM.id },
      draft: "@fable use staging",
      isThread: true,
      activeThreadId: "th_A",
      snapshot: snap,
      workspace: ws,
    });
    expect(sameThread.label).toContain("fable is busy and reads it after its current step");

    const diffThread = resolveComposerAudience({
      target: { kind: "team", teamId: TEAM.id },
      draft: "@fable unrelated",
      isThread: true,
      activeThreadId: "th_B",
      snapshot: snap,
      workspace: ws,
    });
    expect(diffThread.label).toContain("fable is busy and reads it after it finishes");

    const nonSteering = resolveComposerAudience({
      target: { kind: "team", teamId: TEAM.id },
      draft: "@grok use staging",
      isThread: true,
      activeThreadId: "th_A",
      snapshot: snap,
      workspace: ws,
    });
    expect(nonSteering.label).toContain("grok is busy and reads it after it finishes");

    expect(formatDeliveryStatusToast({ steeredSessionIds: ["s1"], queuedSessionIds: [] }, [busyOnA, busyNoSteer])).toBe(
      "fable is busy · reads this after this step",
    );
    expect(formatDeliveryStatusToast({ steeredSessionIds: [], queuedSessionIds: ["s2"] }, [busyOnA, busyNoSteer])).toBe(
      "grok is busy · reads this when done",
    );
    expect(formatDeliveryStatusToast({ steeredSessionIds: ["s1"], queuedSessionIds: ["s2"] }, [busyOnA, busyNoSteer])).toBe(
      "fable is busy · reads this after this step · grok is busy · reads this when done",
    );
  });

  it("shows a message to the hq2 assistant at once, then exactly once when the transcript has it", async () => {
    const assistant = makeAgent("asst", "hq2-assistant", { kind: "assistant", status: "completed" });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "assistant";
    const snap = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [], // the daemon keeps the assistant out of `sessions`
      teams: [],
      boardConfigured: false,
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [],
      pluginViews: [],
      plugins: [],
      workspace: ws,
      artifacts: [],
      assistant: { session: assistant },
    } as unknown as DaemonSnapshot;
    const items: Array<{ id: string; kind: "user" | "assistant"; text: string; timestamp: string }> = [];
    let releaseSend: () => void = () => {};
    const sendAssistantMessage = vi.fn(
      (text: string) =>
        new Promise((resolve) => {
          releaseSend = () => {
            items.push({ id: "u-1", kind: "user", text, timestamp: new Date().toISOString() });
            items.push({ id: "a-1", kind: "assistant", text: "live reply arrives", timestamp: new Date().toISOString() });
            resolve({ ...assistant, send: { delivered: true, steered: false, queued: false } });
          };
        }),
    );
    const backend = {
      subscribe: () => () => {},
      getSnapshot: async () => snap,
      capturePane: async () => "",
      getTranscript: async (sessionId: string) => ({ sessionId, items: [...items], queuedMessages: [] }),
      sendAssistantMessage,
      listBoardThreads: async () => [],
      listTemplates: async () => [],
      listAllTemplates: async () => ({ team: [], system: [] }),
      setLastConversation: async () => {},
      markActivityRead: async () => {},
    } as unknown as WorkspaceRedesignBackend;
    const count = (frame: string) => frame.split("optimistic hello").length - 1;
    const tui = await renderTui(createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: "/repo" }), {
      columns: 120,
      rows: 30,
    });
    try {
      await tui.settle();
      tui.stdin.write("optimistic hello\r");
      await tui.settle();
      // The daemon has not answered yet: the message is already on screen, once.
      expect(sendAssistantMessage).toHaveBeenCalled();
      expect(count(tui.lastFrame())).toBe(1);
      releaseSend();
      // Let the 1.2 s transcript refresh pick up the real copy.
      await new Promise((r) => setTimeout(r, 1_600));
      await tui.settle();
      expect(count(tui.lastFrame())).toBe(1);
      // The assistant's reply shows without leaving the chat, and nothing is left "sending".
      expect(tui.lastFrame()).toContain("live reply arrives");
      expect(tui.lastFrame()).not.toContain("sending");
    } finally {
      await tui.unmount();
    }
  });

  it("shows that the hq2 assistant is typing while it works, and stops when it is done", async () => {
    for (const status of ["working", "completed"] as const) {
      const assistant = makeAgent("asst", "hq2-assistant", { kind: "assistant", status });
      const ws = createEmptyWorkspaceState();
      ws.lastConversationId = "assistant";
      const snap = {
        daemonPid: 1,
        hostAlias: "local",
        sessions: [], // the daemon keeps the assistant out of `sessions`
        teams: [],
        boardConfigured: false,
        hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
        harnesses: [],
        pluginViews: [],
        plugins: [],
        workspace: ws,
        artifacts: [],
        assistant: { session: assistant },
      } as unknown as DaemonSnapshot;
      const backend = {
        subscribe: () => () => {},
        getSnapshot: async () => snap,
        capturePane: async () => "",
        getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
        listBoardThreads: async () => [],
        listTemplates: async () => [],
        listAllTemplates: async () => ({ team: [], system: [] }),
        setLastConversation: async () => {},
        markActivityRead: async () => {},
      } as unknown as WorkspaceRedesignBackend;
      const tui = await renderTui(
        createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: "/repo" }),
        { columns: 120, rows: 30 },
      );
      try {
        await tui.settle();
        await tui.settle();
        const frame = tui.lastFrame();
        const sidebarRow = frame.split("\n").find((l) => l.includes("hq2 assistant")) ?? "";
        if (status === "working") {
          expect(frame).toContain("hq2 is typing");
          expect(sidebarRow).toContain("typing…");
        } else {
          expect(frame).not.toContain("hq2 is typing");
          expect(sidebarRow).not.toContain("typing…");
        }
      } finally {
        await tui.unmount();
      }
    }
  });

  it("tells the human when the hq2 assistant is busy instead of staying silent", async () => {
    for (const outcome of ["steered", "queued"] as const) {
      const assistant = makeAgent("asst", "hq2-assistant", { kind: "assistant", status: "working" });
      const ws = createEmptyWorkspaceState();
      ws.lastConversationId = "assistant";
      const snap: DaemonSnapshot = {
        daemonPid: 1,
        hostAlias: "local",
        sessions: [assistant],
        teams: [],
        boardConfigured: false,
        hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
        harnesses: [],
        pluginViews: [],
        plugins: [],
        workspace: ws,
        artifacts: [],
      };
      const sendAssistantMessage = vi.fn(async () => ({
        ...assistant,
        send: { delivered: outcome === "steered", steered: outcome === "steered", queued: outcome === "queued" },
      }));
      const backend = {
        subscribe: () => () => {},
        getSnapshot: async () => snap,
        capturePane: async () => "",
        getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
        sendAssistantMessage,
        listBoardThreads: async () => [],
        listTemplates: async () => [],
        listAllTemplates: async () => ({ team: [], system: [] }),
        setLastConversation: async () => {},
        markActivityRead: async () => {},
      } as unknown as WorkspaceRedesignBackend;

      const tui = await renderTui(
        createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: "/repo" }),
        { columns: 140, rows: 36 },
      );
      try {
        await tui.settle();
        tui.stdin.write("hi, are you here?\r");
        await tui.settle();
        await tui.settle();
        expect(sendAssistantMessage).toHaveBeenCalledWith("hi, are you here?");
        const frame = tui.lastFrame();
        expect(frame).toContain(
          outcome === "steered"
            ? "hq2 assistant is busy · reads this after this step"
            : "hq2 assistant is busy · reads this when done",
        );
      } finally {
        await tui.unmount();
      }
    }
  });

  it("clears the assistant's sending copy when the echo reuses an id an older daemon already gave an earlier message", async () => {
    const assistant = makeAgent("asst", "hq2-assistant", { kind: "assistant", status: "waiting_for_input" });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "assistant";
    const snap: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [assistant],
      teams: [],
      boardConfigured: false,
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [],
      pluginViews: [],
      plugins: [],
      workspace: ws,
      artifacts: [],
      assistant: { config: { enabled: true, harness: "claude" }, session: assistant, bugReportRepo: "" },
    };
    // Before the fix, every daemon restart on a full stream numbered the next message u-241 again.
    const items: SessionTranscriptSnapshot["items"] = [
      { id: "u-241", kind: "user", text: "status please", timestamp: "2026-12-14T08:00:00.000Z" },
      { id: "a-242", kind: "assistant", text: "All quiet." },
    ];
    const sendAssistantMessage = vi.fn(async (text: string) => {
      items.push({ id: "u-241", kind: "user", text, timestamp: new Date().toISOString() });
      return { ...assistant, send: { delivered: true } };
    });
    const backend = {
      subscribe: () => () => {},
      getSnapshot: async () => snap,
      capturePane: async () => "",
      getTranscript: async (sessionId: string) => ({ sessionId, items: [...items], queuedMessages: [] }),
      sendAssistantMessage,
      listBoardThreads: async () => [],
      listTemplates: async () => [],
      listAllTemplates: async () => ({ team: [], system: [] }),
      setLastConversation: async () => {},
      markActivityRead: async () => {},
    } as unknown as WorkspaceRedesignBackend;

    const tui = await renderTui(
      createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: "/repo" }),
      { columns: 140, rows: 36 },
    );
    try {
      await tui.settle();
      await vi.waitFor(() => expect(tui.lastFrame()).toContain("All quiet."), { timeout: 4_000 });
      tui.stdin.write("deploy the fix\r");
      await tui.settle();
      expect(sendAssistantMessage).toHaveBeenCalledWith("deploy the fix");
      await vi.waitFor(
        async () => {
          await tui.settle();
          const frame = tui.lastFrame();
          expect(frame.split("deploy the fix").length - 1).toBe(1);
          expect(frame).not.toContain("sending…");
        },
        { timeout: 5_000, interval: 200 },
      );
    } finally {
      await tui.unmount();
    }
  });

  it("keeps two identical quick sends as two until each echo lands, on a full window whose tail repeats id and text", async () => {
    for (const where of ["assistant", "direct"] as const) {
      const agent =
        where === "assistant"
          ? makeAgent("asst", "hq2-assistant", { kind: "assistant", status: "waiting_for_input" })
          : makeAgent("solo", "ella", { status: "waiting_for_input" });
      const ws = createEmptyWorkspaceState();
      ws.lastConversationId = where === "assistant" ? "assistant" : `standalone:${agent.id}`;
      const snap: DaemonSnapshot = {
        daemonPid: 1,
        hostAlias: "local",
        sessions: [agent],
        teams: [],
        boardConfigured: false,
        hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
        harnesses: [],
        pluginViews: [],
        plugins: [],
        workspace: ws,
        artifacts: [],
        ...(where === "assistant"
          ? { assistant: { config: { enabled: true, harness: "claude" }, session: agent, bugReportRepo: "" } }
          : {}),
      } as DaemonSnapshot;
      // A full window: each new item pushes the oldest out, so the length never changes.
      const items: SessionTranscriptSnapshot["items"] = [
        { id: "a-238", kind: "assistant", text: "Earlier." },
        { id: "a-239", kind: "assistant", text: "Before that." },
        { id: "a-240", kind: "assistant", text: "Shipped." },
        { id: "u-241", kind: "user", text: "redeploy now", timestamp: "2026-12-14T08:00:00.000Z" },
      ];
      const land = (item: SessionTranscriptSnapshot["items"][number]) => {
        items.shift();
        items.push(item);
      };
      const sent = vi.fn(async () => ({ ...agent, delivered: true, send: { delivered: true } }));
      const backend = {
        subscribe: () => () => {},
        getSnapshot: async () => snap,
        capturePane: async () => "",
        getTranscript: async (sessionId: string) => ({ sessionId, items: [...items], queuedMessages: [] }),
        sendAssistantMessage: sent,
        sendInput: sent,
        listBoardThreads: async () => [],
        listTemplates: async () => [],
        getLocalMessages: async () => [],
        listAllTemplates: async () => ({ team: [], system: [] }),
        setLastConversation: async () => {},
        markActivityRead: async () => {},
      } as unknown as WorkspaceRedesignBackend;
      const tui = await renderTui(
        createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: "/repo" }),
        { columns: 140, rows: 40 },
      );
      const count = (needle: string) => tui.lastFrame().split(needle).length - 1;
      const settled = async (rows: number, sending: number) => {
        await vi.waitFor(
          async () => {
            await tui.settle();
            expect([where, count("redeploy now"), count("sending…")]).toEqual([where, rows, sending]);
          },
          { timeout: 5_000, interval: 150 },
        );
        // Still true after another poll, once the matched send has left the list.
        await new Promise((r) => setTimeout(r, 1_500));
        await tui.settle();
        expect([where, count("redeploy now"), count("sending…")]).toEqual([where, rows, sending]);
      };
      try {
        await tui.settle();
        if (where === "direct") {
          // Direct messages are typed in the agent's own view (Tier 2), opened from its conversation with /watch.
          tui.stdin.write("/watch\r");
          await tui.settle();
          await tui.settle();
        }
        await vi.waitFor(() => expect(tui.lastFrame()).toContain("Shipped."), { timeout: 4_000 });
        tui.stdin.write("redeploy now\r");
        await tui.settle();
        tui.stdin.write("redeploy now\r");
        await tui.settle();
        expect(sent).toHaveBeenCalledTimes(2);
        await settled(3, 2);
        // The first echo reuses the tail's id and text (an older daemon after a restart); only its time is new.
        land({ id: "u-241", kind: "user", text: "redeploy now", timestamp: "2026-12-21T08:45:00.000Z" });
        await settled(3, 1);
        land({ id: "u-242", kind: "user", text: "redeploy now", timestamp: "2026-12-21T08:45:01.000Z" });
        await settled(3, 0);
      } finally {
        await tui.unmount();
      }
    }
  });

  it("shows actual post-send delivery status (read after this step vs when done) in WorkspaceApp", async () => {
    const busy = makeAgent("s1", "fable", {
      teamId: TEAM.id,
      boardProfile: "core-fable",
      activeBoardThreadId: "th_A",
      activeBoardThreadIds: ["th_A"],
    });
    const root: BoardMessage = {
      id: "th_A",
      channel: TEAM.boardChannel,
      text: "Working on tests",
      createdAt: WHEN,
      by: { profile: "core-fable" },
    };
    const summary: BoardThreadSummary = {
      id: "th_A",
      title: "Working on tests",
      rootText: "Working on tests",
      preview: "Working on tests",
      channel: TEAM.boardChannel,
      authorLabel: "@core-fable",
      isHuman: false,
      createdAt: WHEN,
      updatedAt: WHEN,
      labels: {},
      replyCount: 0,
    };

    for (const outcome of ["steered", "queued"] as const) {
      const ws = createEmptyWorkspaceState();
      ws.lastConversationId = `team:${TEAM.id}`;
      const snap: DaemonSnapshot = {
        daemonPid: 1,
        hostAlias: "local",
        sessions: [busy],
        teams: [TEAM],
        boardConfigured: true,
        boardAuth: {
          state: "ready",
          vercelCliAvailable: true,
          vercelUser: "meir",
          vercelUserId: "Aa12Bb34Cc56Dd78Ee90Ff12",
          availableTeams: [],
          checkedAt: WHEN,
        },
        hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
        harnesses: [],
        pluginViews: [],
        plugins: [],
        workspace: ws,
        artifacts: [],
      };
      const replies: BoardMessage[] = [];
      const replyBoardThread = vi.fn(async (tid: string, text: string) => {
        const msg: BoardMessage = {
          id: `r-${outcome}`,
          threadId: tid,
          channel: TEAM.boardChannel,
          text,
          createdAt: WHEN,
          by: { handle: "Aa12Bb34Cc56Dd78Ee90Ff12" },
          hq2Delivery: {
            deliveredSessionIds: outcome === "steered" ? [busy.id] : [],
            steeredSessionIds: outcome === "steered" ? [busy.id] : [],
            queuedSessionIds: outcome === "queued" ? [busy.id] : [],
          },
        };
        replies.push(msg);
        return msg;
      });
      const backend = {
        subscribe: () => () => {},
        getSnapshot: async () => snap,
        capturePane: async () => "",
        getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
        sendInput: async () => ({ delivered: outcome === "steered", steered: outcome === "steered", queued: outcome === "queued" }),
        listBoardThreads: async () => [summary],
        readBoardThread: async () => ({ root, replies: [...replies] }),
        replyBoardThread,
        listTemplates: async () => [],
        listAllTemplates: async () => ({ team: [], system: [] }),
        setLastConversation: async () => {},
        markActivityRead: async () => {},
      } as unknown as WorkspaceRedesignBackend;

      const tui = await renderTui(
        createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: "/repo" }),
        { columns: 140, rows: 36 },
      );
      try {
        await tui.settle();
        // Open thread th_A (single thread in #core auto-opens or press Enter)
        tui.stdin.write("use staging\r");
        await tui.settle();
        await tui.settle();
        const frame = tui.lastFrame();
        if (outcome === "steered") {
          expect(frame).toContain("fable is busy · reads this after this step");
        } else {
          expect(frame).toContain("fable is busy · reads this when done");
        }
      } finally {
        await tui.unmount();
      }
    }
  });
});
