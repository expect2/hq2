import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { ProtocolSessionManager, type SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import {
  detectQuotaSignalFromText,
  formatQuotaCountdown,
  harnessQuotaKey,
  parseClaudeRateLimitEvent,
  parseCodexRateLimitsUpdate,
  parseResetAtMs,
  parseResetDurationMs,
  QuotaManager,
} from "../src/daemon/quota.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  BoardMessage,
  QuotaSignal,
  SessionRuntimeStatus,
} from "../src/shared/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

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

  kill(): boolean {
    this.killed = true;
    this.finish(0);
    return true;
  }
}

function makeFakeTmux(): TmuxController {
  return {
    listSessions: async () => [],
    hasSession: async () => false,
    createSession: async () => {},
    killSession: async () => {},
    sendText: async () => {},
    sendKey: async () => {},
    capturePane: async () => "",
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
    switchClient: async () => {},
  } as unknown as TmuxController;
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-1",
    name: "miles",
    host: "local",
    harness: "agy",
    settings: { permissions: "auto" },
    cwd: "/tmp",
    tmuxSession: "hq2-solo-miles",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-02T10:00:00Z",
    lastActivityAt: "2026-12-02T10:00:00Z",
    ...overrides,
  };
}

describe("Quota parsers & formatters", () => {
  it("parses relative reset durations across agy, claude, and codex formats", () => {
    expect(parseResetDurationMs("Resets in 1h22m2s.")).toBe((3600 + 22 * 60 + 2) * 1000);
    expect(parseResetDurationMs("Resets in 51m27s.")).toBe((51 * 60 + 27) * 1000);
    expect(parseResetDurationMs("Resets in 54s.")).toBe(54_000);
    expect(parseResetDurationMs("Please try again in 2 hours 15 minutes")).toBe(
      (2 * 3600 + 15 * 60) * 1000,
    );
    expect(parseResetDurationMs("Retry after 1d 3h")).toBe((24 + 3) * 3600 * 1000);
    expect(parseResetDurationMs("No duration mentioned here")).toBeNull();
  });

  it("parses ISO timestamps, clock times, and month+day reset times", () => {
    const baseMs = Date.parse("2026-12-02T12:00:00Z");

    const rel = parseResetAtMs("⚠ Individual quota reached. Resets in 1h22m2s.", baseMs);
    expect(rel).toEqual({
      resetsAtMs: baseMs + (3600 + 22 * 60 + 2) * 1000,
      confidence: "exact",
    });

    const iso = parseResetAtMs("Quota resets at 2026-12-02T16:30:00Z", baseMs);
    expect(iso).toEqual({
      resetsAtMs: Date.parse("2026-12-02T16:30:00Z"),
      confidence: "exact",
    });

    const clock = parseResetAtMs("You've hit your limit · resets 5pm (UTC)", baseMs);
    expect(clock).toEqual({
      resetsAtMs: Date.parse("2026-12-02T17:00:00Z"),
      confidence: "exact",
    });

    const monthDay = parseResetAtMs("Limit reached, resets Dec 3 at 9am (UTC)", baseMs);
    expect(monthDay).toEqual({
      resetsAtMs: Date.parse("2026-12-03T09:00:00Z"),
      confidence: "exact",
    });
  });

  it("formats compact countdown strings", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    expect(formatQuotaCountdown(new Date(now + 45_000).toISOString(), now)).toBe("<1m");
    expect(formatQuotaCountdown(new Date(now + 14 * 60_000).toISOString(), now)).toBe("14m");
    expect(formatQuotaCountdown(new Date(now + 82 * 60_000).toISOString(), now)).toBe("1h22m");
    expect(formatQuotaCountdown(new Date(now - 5_000).toISOString(), now)).toBe("now");
  });

  it("detects real agy synthetic quota banners without false-triggering on normal prose", () => {
    const nowMs = Date.parse("2026-12-02T12:00:00Z");
    const banner =
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h22m2s.";
    const sig = detectQuotaSignalFromText("agy", banner, { nowMs, fromAssistantText: true });
    expect(sig).not.toBeNull();
    expect(sig?.severity).toBe("exhausted");
    expect(sig?.resetConfidence).toBe("exact");
    expect(sig?.resetsAt).toBe(new Date(nowMs + (3600 + 22 * 60 + 2) * 1000).toISOString());

    // Prose discussing rate limits must NOT false-trigger when fromAssistantText=true
    const normalProse =
      "I implemented quota detection in src/daemon/quota.ts. When a harness hits rate limit or Individual quota reached, we notify the team.";
    expect(detectQuotaSignalFromText("agy", normalProse, { nowMs, fromAssistantText: true })).toBeNull();

    // Error channels match broader patterns
    const rpcErr = detectQuotaSignalFromText("codex", "HTTP 429 usageLimitExceeded: try again in 10m", {
      nowMs,
      fromAssistantText: false,
    });
    expect(rpcErr?.severity).toBe("exhausted");
    expect(rpcErr?.resetsAt).toBe(new Date(nowMs + 10 * 60_000).toISOString());
  });

  it("parses Claude rate_limit_event and Codex account/rateLimits/updated signals", () => {
    const claudeWarn = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed_warning",
        utilization: 0.92,
        rateLimitType: "five_hour",
        resetsAt: 1796227200,
      },
    });
    expect(claudeWarn?.severity).toBe("warning");
    expect(claudeWarn?.utilizationPct).toBe(92);
    expect(claudeWarn?.resetsAt).toBe(new Date(1796227200 * 1000).toISOString());

    const claudeRejected = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1796227200 },
    });
    expect(claudeRejected?.severity).toBe("exhausted");

    const claudeOk = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", utilization: 0.45 },
    });
    expect(claudeOk).toBeNull();

    const codexWarn = parseCodexRateLimitsUpdate({
      rateLimits: {
        primary: { usedPercent: 94, resetsAt: 1796227200 },
        secondary: { usedPercent: 30 },
      },
    });
    expect(codexWarn?.severity).toBe("warning");
    expect(codexWarn?.utilizationPct).toBe(94);

    const codexExhausted = parseCodexRateLimitsUpdate({
      rateLimits: { primary: { usedPercent: 100, resetsAt: 1796227200 } },
    });
    expect(codexExhausted?.severity).toBe("exhausted");

    expect(
      parseCodexRateLimitsUpdate({
        rateLimits: { primary: { usedPercent: 50 } },
      }),
    ).toBeNull();
  });
});

describe("Protocol driver & runner quota integration", () => {
  it("detects agy ACP synthetic quota message, sets quota_limited, and parks follow-up prompts", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-quota-acp-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    let child: FakeChildProcess | null = null;
    let promptCalls = 0;
    const spawnProcess: SpawnProcessFn = () => {
      child = new FakeChildProcess(true);
      child.on("stdin-line", (line: string) => {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.method === "initialize") {
          child!.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          child!.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-conv-1" } });
        } else if (msg.method === "session/prompt") {
          promptCalls += 1;
          child!.emitStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "agy-conv-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h22m2s.",
                },
              },
            },
          });
          child!.emitStdout({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        }
      });
      return child as unknown as ChildProcess;
    };

    const statuses: SessionRuntimeStatus[] = [];
    const signals: QuotaSignal[] = [];
    let quotaPaused = false;

    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async () => ({
          built: {
            transport: "persistent-acp",
            argv: ["agy", "acp"],
            env: {},
          },
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: (_id, status) => {
          statuses.push(status);
        },
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
        isQuotaPaused: () => quotaPaused,
        onQuotaSignal: (_id, sig) => {
          signals.push(sig);
          if (sig.severity === "exhausted") quotaPaused = true;
        },
      },
      { hq2Home, spawnProcess },
    );

    const session = makeSession({ id: "agy-1", harness: "agy" });
    await mgr.sendMessage(session, "Run the e2e suite");
    await new Promise((r) => setTimeout(r, 30));

    expect(signals.length).toBe(1);
    expect(signals[0]?.severity).toBe("exhausted");
    expect(statuses.at(-1)).toBe("quota_limited");
    expect(promptCalls).toBe(1);

    // Next message while quota-paused must be parked without hammering the harness
    await mgr.sendMessage(session, "Follow-up task while paused");
    await new Promise((r) => setTimeout(r, 20));
    expect(promptCalls).toBe(1);
    expect(mgr.getQueuedCount(session.id)).toBe(1);

    await mgr.shutdownAll();
  });

  it("emits proactive warning and exhausted signals from Claude stream-json rate_limit_event", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-quota-claude-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    let child: FakeChildProcess | null = null;
    const spawnProcess: SpawnProcessFn = () => {
      child = new FakeChildProcess(true);
      child.on("stdin-line", () => {
        child!.emitStdout({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed_warning",
            utilization: 0.93,
            rateLimitType: "five_hour",
            resetsAt: Math.floor(Date.now() / 1000) + 1800,
          },
        });
        child!.emitStdout({
          type: "assistant",
          message: { content: [{ type: "text", text: "Done!" }] },
        });
        child!.emitStdout({ type: "result", subtype: "success", is_error: false });
      });
      return child as unknown as ChildProcess;
    };

    const signals: QuotaSignal[] = [];
    const mgr = new ProtocolSessionManager(
      {
        buildCommand: async () => ({
          built: {
            transport: "persistent-claude-stream-json",
            argv: ["claude", "-p"],
            env: {},
          },
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: () => {},
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
        onQuotaSignal: (_id, sig) => signals.push(sig),
      },
      { hq2Home, spawnProcess },
    );

    const session = makeSession({ id: "claude-1", harness: "claude" });
    await mgr.sendMessage(session, "Check status");
    await new Promise((r) => setTimeout(r, 30));

    expect(signals.length).toBe(1);
    expect(signals[0]?.severity).toBe("warning");
    expect(signals[0]?.utilizationPct).toBe(93);

    await mgr.shutdownAll();
  });
});

describe("QuotaManager persistence & backoff", () => {
  it("deduplicates repeated signals within the same reset window and restores timers on boot", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-12-02T12:00:00Z");
    const onResetReady = vi.fn();

    const qm = new QuotaManager({
      config: { resetBufferSeconds: 10 },
      now: () => nowMs,
      onResetReady,
    });

    const resetsAt1 = new Date(nowMs + 60_000).toISOString();
    const r1 = qm.recordSignal({
      host: "local",
      harness: "agy",
      sessionId: "s1",
      teamId: "t1",
      signal: {
        severity: "exhausted",
        harness: "agy",
        resetsAt: resetsAt1,
        resetConfidence: "exact",
        message: "Individual quota reached. Resets in 1m.",
      },
    });
    expect(r1.shouldNotify).toBe(true);
    qm.markNotified("local", "agy", r1.dedupeKey);

    // Repeated countdown 3 seconds later maps to the same 5-min window bucket -> deduped
    nowMs += 3_000;
    const r2 = qm.recordSignal({
      host: "local",
      harness: "agy",
      sessionId: "s1",
      teamId: "t1",
      signal: {
        severity: "exhausted",
        harness: "agy",
        resetsAt: new Date(Date.parse(resetsAt1) - 1_000).toISOString(),
        resetConfidence: "exact",
        message: "Individual quota reached. Resets in 56s.",
      },
    });
    expect(r2.shouldNotify).toBe(false);

    // Export and reload into a fresh QuotaManager (simulating hq2d restart)
    const exported = qm.exportState();
    qm.dispose();

    const onResetAfterReboot = vi.fn();
    const qm2 = new QuotaManager({
      config: { resetBufferSeconds: 10 },
      now: () => nowMs,
      onResetReady: onResetAfterReboot,
    });
    qm2.loadState(exported.harnessQuotas, exported.deferredQuotaContext);
    qm2.armTimersOnBoot();

    // Advance past resetsAt + 10s buffer
    nowMs = Date.parse(resetsAt1) + 12_000;
    await vi.advanceTimersByTimeAsync(75_000);
    expect(onResetAfterReboot).toHaveBeenCalledTimes(1);
    qm2.dispose();
  });
});

describe("Hq2Daemon channel handoff & post-reset resume", () => {
  function createMockBoardRouter() {
    const posted: Array<{ kind: "post" | "reply"; target: string; text: string; asProfile?: string }> = [];
    let msgSeq = 1;
    const router = new BoardRouter({
      boardConfig: { url: "http://localhost:9999" },
      runner: async (_cmd, args) => {
        const sub = args[1];
        if (sub === "post") {
          const channel = args[2]!;
          const text = args[3]!;
          const asIdx = args.indexOf("--as");
          const asProfile = asIdx >= 0 ? args[asIdx + 1] : undefined;
          const id = `msg_post_${msgSeq++}`;
          posted.push({ kind: "post", target: channel, text, asProfile });
          const msg: BoardMessage = {
            id,
            channel,
            text,
            createdAt: new Date().toISOString(),
            by: asProfile ? { profile: asProfile } : undefined,
          };
          return { stdout: JSON.stringify(msg), stderr: "" };
        }
        if (sub === "reply") {
          const threadId = args[2]!;
          const text = args[3]!;
          const asIdx = args.indexOf("--as");
          const asProfile = asIdx >= 0 ? args[asIdx + 1] : undefined;
          const id = `msg_reply_${msgSeq++}`;
          posted.push({ kind: "reply", target: threadId, text, asProfile });
          const msg: BoardMessage = {
            id,
            channel: "hq/e2e",
            threadId,
            parentId: threadId,
            text,
            createdAt: new Date().toISOString(),
            by: asProfile ? { profile: asProfile } : undefined,
          };
          return { stdout: JSON.stringify(msg), stderr: "" };
        }
        return { stdout: JSON.stringify({ messages: [] }), stderr: "" };
      },
    });
    return { router, posted };
  }

  it("posts lead-first handoff notice on Board, pauses sibling agy sessions without spamming idle teams, and resumes after reset", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-quota-daemon-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const { router, posted } = createMockBoardRouter();
    const sentPromptsBySession = new Map<string, string[]>();

    // Spawn mock persistent-acp/claude/codex child processes that record prompts and complete immediately
    const spawnProtocolProcess: SpawnProcessFn = (cmd, args, opts) => {
      const sid = opts.env?.HQ2_SESSION_ID ?? "unknown";
      const child = new FakeChildProcess(true);
      const isAcp = args.includes("acp");
      const isClaude = cmd.includes("claude");

      child.on("stdin-line", (line: string) => {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (isAcp) {
          if (msg.method === "initialize") {
            child.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === "session/new") {
            child.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `conv-${sid}` } });
          } else if (msg.method === "session/set_mode" || msg.method === "session/set_model") {
            child.emitStdout({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/prompt") {
            const params = msg.params as { prompt?: Array<{ text?: string }> };
            const text = params.prompt?.[0]?.text ?? "";
            const arr = sentPromptsBySession.get(sid) ?? [];
            arr.push(text);
            sentPromptsBySession.set(sid, arr);
            child.emitStdout({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: `conv-${sid}`,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Acknowledged." } },
              },
            });
            child.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        } else if (isClaude) {
          const message = msg.message as { content?: string } | undefined;
          const text = message?.content ?? "";
          const arr = sentPromptsBySession.get(sid) ?? [];
          arr.push(text);
          sentPromptsBySession.set(sid, arr);
          child.emitStdout({
            type: "assistant",
            message: { content: [{ type: "text", text: "On it!" }] },
          });
          child.emitStdout({ type: "result", subtype: "success", is_error: false });
        }
      });
      return child as unknown as ChildProcess;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      boardRouter: router,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown());

    // Inject two teams:
    // 1. e2e team: monk (lead, claude) + mingus (reviewer, agy) + dizzy (reviewer, codex)
    // 2. idle team: trane (agy) — idle, must NOT be spammed on #hq/idle-team!
    const internalState = (daemon as unknown as {
      state: { teams: Array<Record<string, unknown>>; sessions: AgentSession[] };
    }).state;

    internalState.teams.push(
      {
        id: "team-e2e",
        name: "e2e",
        boardChannel: "hq/e2e",
        templateName: "jam",
        createdAt: new Date().toISOString(),
      },
      {
        id: "team-idle",
        name: "idle-team",
        boardChannel: "hq/idle-team",
        templateName: "jam",
        createdAt: new Date().toISOString(),
      },
    );

    const monk = makeSession({
      id: "sess-monk",
      name: "monk",
      role: "lead",
      teamId: "team-e2e",
      boardProfile: "e2e-monk",
      harness: "claude",
      cwd: hq2Home,
    });
    const mingus = makeSession({
      id: "sess-mingus",
      name: "mingus",
      role: "reviewer",
      teamId: "team-e2e",
      boardProfile: "e2e-mingus",
      harness: "agy",
      cwd: hq2Home,
    });
    const dizzy = makeSession({
      id: "sess-dizzy",
      name: "dizzy",
      role: "reviewer",
      teamId: "team-e2e",
      boardProfile: "e2e-dizzy",
      harness: "codex",
      cwd: hq2Home,
    });
    const trane = makeSession({
      id: "sess-trane",
      name: "trane",
      teamId: "team-idle",
      boardProfile: "idle-team-trane",
      harness: "agy",
      cwd: hq2Home,
    });
    internalState.sessions.push(monk, mingus, dizzy, trane);

    // Trigger quota exhaustion on mingus (agy)
    const resetsAt = new Date(Date.now() + 30 * 60_000).toISOString();
    await daemon.handleSessionQuotaSignal(
      mingus.id,
      {
        severity: "exhausted",
        harness: "agy",
        resetsAt,
        resetConfidence: "exact",
        message: "⚠ Individual quota reached. Resets in 30m.",
      },
      { activeTurnPrompt: "Review the Playwright login spec and run scoped tests." },
    );
    for (let i = 0; i < 30 && (sentPromptsBySession.get(monk.id)?.length ?? 0) === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // Both agy sessions (mingus and sibling trane) are marked quota_limited
    expect(mingus.status).toBe("quota_limited");
    expect(trane.status).toBe("quota_limited");
    expect(monk.status).not.toBe("quota_limited");

    // Only #hq/e2e received a notice — idle-team was NOT spammed!
    expect(posted.length).toBe(1);
    expect(posted[0]?.target).toBe("hq/e2e");
    expect(posted[0]?.text).toContain("@hq2/e2e-monk (cc @hq2/e2e-dizzy)");
    expect(posted[0]?.text).toContain("Playwright login spec");

    // Healthy lead (monk) was woken to decide routing
    expect(sentPromptsBySession.get(monk.id)?.length).toBe(1);
    expect(sentPromptsBySession.get(monk.id)?.[0]).toContain("msg_post_1");

    // Verify quota.status RPC reflects active exhaustion + deferred context
    const status = (await daemon.handleRpcRequest("quota.status", {})) as {
      enabled: boolean;
      harnesses: Record<string, { state: string }>;
      deferred: Record<string, { handoffThreadId?: string }>;
    };
    expect(status.enabled).toBe(true);
    expect(status.harnesses[harnessQuotaKey("local", "agy")]?.state).toBe("exhausted");
    expect(status.deferred[mingus.id]?.handoffThreadId).toBe("msg_post_1");

    // Simulate quota reset (via quota.clear RPC) -> mingus wakes with handoff thread reference!
    const clearRes = (await daemon.handleRpcRequest("quota.clear", {
      harness: "agy",
    })) as { cleared: boolean; resumedSessionIds: string[] };
    for (
      let i = 0;
      i < 40 &&
      (mingus.status !== "completed" || (sentPromptsBySession.get(mingus.id)?.length ?? 0) === 0);
      i++
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(clearRes.cleared).toBe(true);
    expect(clearRes.resumedSessionIds).toEqual([mingus.id]);
    expect(mingus.status).toBe("completed");
    expect(trane.status).toBe("completed");
    expect(sentPromptsBySession.get(mingus.id)?.length).toBe(1);
    expect(sentPromptsBySession.get(mingus.id)?.[0]).toContain("msg_post_1");
    expect(sentPromptsBySession.get(trane.id)).toBeUndefined(); // idle sibling not woken unnecessarily!
  });

  it("avoids redundant team notice on multi-mention Board messages where a healthy teammate is already woken", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-quota-multimention-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const { router, posted } = createMockBoardRouter();
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      boardRouter: router,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: () => {
        const child = new FakeChildProcess(true);
        child.on("stdin-line", () => {
          child.emitStdout({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } });
          child.emitStdout({ type: "result", subtype: "success", is_error: false });
        });
        return child as unknown as ChildProcess;
      },
    });
    cleanups.push(() => daemon.shutdown());

    const internalState = (daemon as unknown as {
      state: { teams: Array<Record<string, unknown>>; sessions: AgentSession[] };
    }).state;
    internalState.teams.push({
      id: "team-e2e",
      name: "e2e",
      boardChannel: "hq/e2e",
      templateName: "jam",
      createdAt: new Date().toISOString(),
    });
    const monk = makeSession({
      id: "sess-monk",
      name: "monk",
      teamId: "team-e2e",
      boardProfile: "e2e-monk",
      harness: "claude",
    });
    const mingus = makeSession({
      id: "sess-mingus",
      name: "mingus",
      teamId: "team-e2e",
      boardProfile: "e2e-mingus",
      harness: "agy",
    });
    internalState.sessions.push(monk, mingus);

    // Pre-mark agy exhausted without prior team notice
    daemon.quotaManager.recordSignal({
      host: "local",
      harness: "agy",
      sessionId: mingus.id,
      signal: {
        severity: "exhausted",
        harness: "agy",
        resetsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        resetConfidence: "exact",
        message: "Individual quota reached",
      },
    });
    mingus.status = "quota_limited";

    // Board message mentions BOTH healthy monk and exhausted mingus
    const multiMsg: BoardMessage = {
      id: "msg_multi_1",
      channel: "hq/e2e",
      text: "@hq2/e2e-monk @hq2/e2e-mingus please inspect the failing test",
      createdAt: new Date().toISOString(),
    };
    (daemon as unknown as { dispatchImmediateBoardWakeups(m: BoardMessage): void }).dispatchImmediateBoardWakeups(
      multiMsg,
    );
    await new Promise((r) => setTimeout(r, 30));

    // Exhausted mingus holds the wakeup, and NO redundant reroute notice was posted!
    expect(mingus.queuedWakeups.length).toBe(1);
    expect(posted.length).toBe(0);

    // Now a message mentions ONLY the exhausted mingus -> team notice IS posted in #hq/e2e
    const soloMsg: BoardMessage = {
      id: "msg_solo_2",
      channel: "hq/e2e",
      text: "@hq2/e2e-mingus can you verify the signup spec?",
      createdAt: new Date().toISOString(),
    };
    (daemon as unknown as { dispatchImmediateBoardWakeups(m: BoardMessage): void }).dispatchImmediateBoardWakeups(
      soloMsg,
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(posted.length).toBe(1);
    expect(posted[0]?.text).toContain("@hq2/e2e-monk");
  });
});
