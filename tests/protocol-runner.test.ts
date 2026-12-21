import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyHarnessAdapter } from "../src/daemon/harnesses/agy.js";
import { ClaudeHarnessAdapter } from "../src/daemon/harnesses/claude.js";
import { CodexHarnessAdapter } from "../src/daemon/harnesses/codex.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { GrokHarnessAdapter } from "../src/daemon/harnesses/grok.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { Hq2Client } from "../src/daemon/client.js";
import { ProtocolSessionManager, dedupeItemIds, nextItemSeqAfter, type SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import {
  parseAgyDiskTranscript,
  parseClaudeDiskTranscript,
  parseCodexDiskTranscript,
} from "../src/daemon/transcript-reader.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type { AgentSession, SessionRuntimeStatus } from "../src/shared/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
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

  kill(_signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.finish(0);
    return true;
  }
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-1",
    name: "miles",
    host: "local",
    harness: "claude",
    settings: { permissions: "auto" },
    cwd: "/tmp",
    tmuxSession: "hq2-solo-miles",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-11-30T00:00:00Z",
    lastActivityAt: "2026-11-30T00:00:00Z",
    ...overrides,
  };
}

function makeProtocolManager(
  hq2Home: string,
  spawnProcess: SpawnProcessFn,
  adapter: ClaudeHarnessAdapter | CodexHarnessAdapter | AgyHarnessAdapter,
) {
  return new ProtocolSessionManager(
    {
      buildCommand: async (session, prompt) => ({
        built: adapter.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" }),
        env: {},
      }),
      onSessionIdDiscovered: () => {},
      onModelDiscovered: () => {},
      onSessionPersisted: () => {},
      onStatusChange: () => {},
      onQueueChanged: () => {},
      onTurnCompleted: () => {},
    },
    { hq2Home, spawnProcess },
  );
}

describe("Protocol-first harness command builders", () => {
  it("routes Claude permission prompts over stdio only in protocol mode", () => {
    const claude = new ClaudeHarnessAdapter();
    const session = makeSession({ settings: {} });
    const ctx = { session, socketPath: "/tmp/hq2.sock", prompt: "hello" };
    const { argv } = claude.buildProtocolCommand(ctx);
    const toolIndex = argv.indexOf("--permission-prompt-tool");
    expect(toolIndex).toBeGreaterThan(-1);
    expect(argv[toolIndex + 1]).toBe("stdio");

    const start = claude.buildStartCommand({
      socketPath: ctx.socketPath,
      hq2SessionId: session.id,
      name: session.name,
      cwd: session.cwd,
      isTeamSession: false,
      settings: session.settings,
    });
    expect(start.argv).not.toContain("--permission-prompt-tool");
    expect(claude.buildResumeCommand(ctx).argv).not.toContain("--permission-prompt-tool");
  });

  it("builds valid protocol commands for claude, agy, codex, and grok", () => {
    const claude = new ClaudeHarnessAdapter(join(tmpdir(), "hq2-proto-isolated-home"));
    const claudeNew = claude.buildProtocolCommand({
      session: makeSession({ harness: "claude" }),
      prompt: "ignored-for-persistent",
      socketPath: "/tmp/hq2d.sock",
    });
    expect(claudeNew.transport).toBe("persistent-claude-stream-json");
    expect(claudeNew.argv).toEqual(
      expect.arrayContaining([
        "claude",
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-prompts",
        "host",
        "--session-id",
      ]),
    );
    expect(claudeNew.preassignedSessionId).toBeTruthy();

    const claudeResume = claude.buildProtocolCommand({
      session: makeSession({
        harness: "claude",
        harnessSessionId: "uuid-existing",
        harnessSessionPersisted: true,
      }),
      prompt: "hi",
      socketPath: "/tmp/hq2d.sock",
    });
    expect(claudeResume.argv).toContain("--resume");
    expect(claudeResume.argv).toContain("uuid-existing");

    const agy = new AgyHarnessAdapter();
    const agyTurn = agy.buildProtocolCommand({
      session: makeSession({ harness: "agy", harnessSessionId: "conv-123" }),
      prompt: "Check logs",
      socketPath: "/tmp/hq2d.sock",
    });
    expect(agyTurn.transport).toBe("persistent-acp");
    expect(agyTurn.argv).toEqual(expect.arrayContaining(["agy", "acp", "--stdio"]));
    expect(agyTurn.acpConfig?.mode).toBe("auto");

    const codex = new CodexHarnessAdapter("/tmp/fake-home");
    const codexStart = codex.buildProtocolCommand({
      session: makeSession({ harness: "codex", cwd: "/work/repo" }),
      prompt: "Run tests",
      socketPath: "/tmp/hq2-home/hq2d.sock",
    });
    expect(codexStart.transport).toBe("persistent-codex-app-server");
    expect(codexStart.argv.slice(0, 2)).toEqual(["codex", "app-server"]);
    expect(codexStart.argv).toContain("sandbox_workspace_write.network_access=true");
    const codexWritable = codexStart.argv.find((a) => a.startsWith("sandbox_workspace_write.writable_roots="));
    expect(codexWritable).toBeDefined();
    expect(codexWritable).toContain("/tmp/hq2-home");
    expect(codexWritable).toContain("com.vercel.cli");
    expect(codexStart.codexAppServerConfig?.sandbox).toBe("workspace-write");
    expect(codexStart.codexAppServerConfig?.approvalPolicy).toBe("never");

    const codexAcceptEdits = codex.buildProtocolCommand({
      session: makeSession({ harness: "codex", settings: { permissions: "accept-edits" } }),
      prompt: "Interactive approval",
      socketPath: "/tmp/hq2-home/hq2d.sock",
    });
    expect(codexAcceptEdits.codexAppServerConfig?.approvalPolicy).toBe("on-request");
    expect(codexAcceptEdits.codexAppServerConfig?.sandbox).toBe("workspace-write");

    const codexBypass = codex.buildProtocolCommand({
      session: makeSession({ harness: "codex", settings: { permissions: "bypass" } }),
      prompt: "Unrestricted",
      socketPath: "/tmp/hq2-home/hq2d.sock",
    });
    expect(codexBypass.argv).not.toContain("sandbox_workspace_write.network_access=true");
    expect(codexBypass.codexAppServerConfig?.sandbox).toBe("danger-full-access");

    const codexReadOnly = codex.buildProtocolCommand({
      session: makeSession({ harness: "codex", settings: { permissions: "plan" } }),
      prompt: "Inspect",
      socketPath: "/tmp/hq2-home/hq2d.sock",
    });
    expect(codexReadOnly.argv).not.toContain("sandbox_workspace_write.network_access=true");
    expect(codexReadOnly.codexAppServerConfig?.sandbox).toBe("read-only");
    expect(codexReadOnly.codexAppServerConfig?.approvalPolicy).toBe("on-request");

    const grok = new GrokHarnessAdapter();
    const grokTurn = grok.buildProtocolCommand({
      session: makeSession({
        harness: "grok",
        harnessSessionId: "grok-1",
        harnessSessionPersisted: true,
      }),
      prompt: "Summarize diff",
      socketPath: "/tmp/hq2d.sock",
    });
    expect(grokTurn.transport).toBe("persistent-acp");
    expect(grokTurn.argv).toEqual(["grok", "agent", "--no-leader", "stdio"]);
    expect(grokTurn.acpConfig?.harness).toBe("grok");
    expect(grokTurn.acpConfig?.resumeSessionId).toBe("grok-1");
    // hq2 "auto" maps to grok Auto mode; grok is never left in always-approve (yolo).
    expect(grokTurn.acpConfig?.sessionMeta).toEqual({ yoloMode: false, autoMode: true });
    expect(grokTurn.env.GROK_AUTO_PERMISSION_MODE).toBe("1");

    const prevTransport = process.env.HQ2_GROK_TRANSPORT;
    process.env.HQ2_GROK_TRANSPORT = "print";
    try {
      const grokPrint = grok.buildProtocolCommand({
        session: makeSession({ harness: "grok", harnessSessionId: "grok-1", harnessSessionPersisted: true }),
        prompt: "Summarize diff",
        socketPath: "/tmp/hq2d.sock",
      });
      expect(grokPrint.transport).toBe("turn-grok-stream-json");
      expect(grokPrint.argv).toEqual(
        expect.arrayContaining([
          "grok",
          "--output-format",
          "streaming-json",
          "-r",
          "grok-1",
          "--allow",
          "Bash(hq2 board *)",
          "-p",
          "Summarize diff",
        ]),
      );
    } finally {
      if (prevTransport === undefined) delete process.env.HQ2_GROK_TRANSPORT;
      else process.env.HQ2_GROK_TRANSPORT = prevTransport;
    }
  });
});

describe("ProtocolSessionManager (Paseo-style stdio engine)", () => {
  it("collects Claude AskUserQuestion answers even when tool permissions are auto-approved", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-claude-question-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const proc = new FakeChildProcess(true);
    const manager = makeProtocolManager(hq2Home, () => proc as unknown as ChildProcess, new ClaudeHarnessAdapter(hq2Home));
    cleanups.push(() => manager.stopAll());
    const session = makeSession({ autoApprovePermissions: true });
    await manager.sendMessage(session, "Draft a report");
    const questions = [
      {
        question: "Which format?", header: "Format", multiSelect: false,
        options: [{ label: "Brief", description: "One paragraph" }, { label: "Detailed", description: "Full report" }],
      },
      {
        question: "Which sections?", header: "Sections", multiSelect: true,
        options: [{ label: "Intro", description: "Background" }, { label: "Results", description: "Outcomes" }],
      },
    ];
    proc.emitStdout({
      type: "control_request", request_id: "req-questions",
      request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "toolu_7", input: { questions } },
    });
    const request = manager.getTranscript(session).pendingInteraction;
    expect(request?.kind).toBe("question");
    expect(request?.questions).toHaveLength(2);
    const [format, sections] = request!.questions!;
    expect(format?.options).toEqual(questions[0]?.options);
    expect(sections?.question).toContain("commas");
    expect(manager.respondPermission(session.id, "allow")).toBe(false);
    expect(manager.respondInteraction(session.id, { answers: { [format!.id]: ["A custom format"] } })).toBe(false);
    expect(proc.writtenLines).toHaveLength(1);
    expect(manager.respondInteraction(session.id, {
      interactionId: request!.id, answers: { [format!.id]: ["A custom format"], [sections!.id]: ["Intro, Results"] },
    })).toBe(true);
    expect(JSON.parse(proc.writtenLines[1]!)).toMatchObject({
      type: "control_response",
      response: {
        request_id: "req-questions", subtype: "success",
        response: {
          behavior: "allow", updatedInput: { questions, answers: {
            "Which format?": "A custom format", "Which sections?": "Intro, Results",
          } },
        },
      },
    });
    expect(manager.getTranscript(session).pendingInteraction).toBeNull();

    proc.emitStdout({
      type: "control_request", request_id: "single-question",
      request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [questions[0]] } },
    });
    // The legacy request card uses the top-level options for its numbered choices.
    expect(manager.getTranscript(session).pendingInteraction?.options.map((o) => o.label)).toEqual(["Brief", "Detailed"]);
  });

  it("runs multi-turn persistent Claude stream-json, handles control_request permission approval, and drains FIFO queue", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-proto-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const spawned: FakeChildProcess[] = [];
    const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      const child = new FakeChildProcess(opts.stdio[0] === "pipe");
      spawned.push(child);
      return child as unknown as ChildProcess;
    };

    const statuses: Array<{ status: SessionRuntimeStatus; detail?: string }> = [];
    const discoveredIds: string[] = [];
    const queueCounts: number[] = [];

    const claude = new ClaudeHarnessAdapter(join(tmpdir(), "hq2-proto-isolated-home"));
    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => ({
          built: claude.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" }),
          env: {},
        }),
        onSessionIdDiscovered: (_id, hid) => discoveredIds.push(hid),
        onSessionPersisted: () => {},
        onStatusChange: (_id, status, detail) => statuses.push({ status, detail }),
        onQueueChanged: (_id, count) => queueCounts.push(count),
        onTurnCompleted: () => {},
      },
      { hq2Home, spawnProcess },
    );

    const session = makeSession({ harness: "claude" });

    // Send turn 1 -> spawns persistent Claude process & writes NDJSON user message to stdin
    const res1 = await manager.sendMessage(session, "First message");
    expect(res1.queued).toBe(false);
    expect(spawned).toHaveLength(1);
    const proc = spawned[0]!;
    expect(proc.writtenLines).toHaveLength(1);
    expect(JSON.parse(proc.writtenLines[0]!)).toEqual({
      type: "user",
      message: { role: "user", content: "First message" },
    });

    // Queue turn 2 while turn 1 is still active!
    const res2 = await manager.sendMessage(session, "Second queued message");
    expect(res2.queued).toBe(true);
    expect(queueCounts).toContain(1);
    expect(proc.writtenLines).toHaveLength(1); // Not written yet!

    // Simulate Claude requesting tool permission via control_request
    proc.emitStdout({
      type: "control_request",
      request_id: "perm-req-7",
      session_id: "claude-real-uuid",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "git push" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(discoveredIds).toContain("claude-real-uuid");
    expect(manager.hasPendingPermission(session.id)).toBe(true);
    expect(statuses[statuses.length - 1]).toEqual({
      status: "waiting_for_input",
      detail: "Bash: git push",
    });

    // User approves permission -> writes control_response JSON to stdin
    expect(manager.respondPermission(session.id, "allow")).toBe(true);
    expect(proc.writtenLines).toHaveLength(2);
    const permResp = JSON.parse(proc.writtenLines[1]!) as {
      type: string;
      response: { request_id: string; response: { behavior: string } };
    };
    expect(permResp.type).toBe("control_response");
    expect(permResp.response.request_id).toBe("perm-req-7");
    expect(permResp.response.response.behavior).toBe("allow");

    // Simulate Claude streaming text + completing turn 1 -> MUST automatically drain queued turn 2 on SAME process!
    proc.emitStdout({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done turn 1" } },
    });
    proc.emitStdout({
      type: "result",
      subtype: "success",
      session_id: "claude-real-uuid",
      result: "Done turn 1",
      duration_ms: 1200,
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(spawned).toHaveLength(1); // Still the SAME persistent process!
    expect(proc.writtenLines).toHaveLength(3);
    expect(JSON.parse(proc.writtenLines[2]!)).toEqual({
      type: "user",
      message: { role: "user", content: "Second queued message" },
    });

    // Complete turn 2
    proc.emitStdout({
      type: "assistant",
      message: {
        model: "claude-opus-5-5",
        content: [
          { type: "thinking", thinking: "Verifying patch before replying" },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Edit",
            input: {
              file_path: "/tmp/app.ts",
              old_string: "const a = 1;",
              new_string: "const a = 2;\nconst b = 3;",
            },
          },
        ],
      },
    });
    proc.emitStdout({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: "Edited /tmp/app.ts",
            is_error: false,
          },
        ],
      },
    });
    proc.emitStdout({
      type: "result",
      subtype: "success",
      session_id: "claude-real-uuid",
      result: "Done turn 2",
      duration_ms: 950,
      usage: { input_tokens: 1200, output_tokens: 80 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(statuses[statuses.length - 1]!.status).toBe("completed");
    const transcript = manager.getTranscript(session);
    const editTool = transcript.items.find((i) => i.kind === "tool" && i.name === "Edit");
    expect(editTool && editTool.kind === "tool" ? editTool.diff : undefined).toMatchObject({
      added: 2,
      removed: 1,
    });
    expect(transcript.items.some((i) => i.kind === "thinking")).toBe(true);
    expect(
      transcript.items.some(
        (i) => i.kind === "turn_meta" && i.inputTokens === 1200 && i.outputTokens === 80,
      ),
    ).toBe(true);
    const tail = manager.getStreamTail(session.id, 50);
    expect(tail).toContain("First message");
    expect(tail).toContain("Done turn 1");
    expect(tail).toContain("Second queued message");
    expect(tail).toContain("Done turn 2");
  });

  it("parses Codex, Agy, and Grok turn-by-turn JSONL streams and captures native session IDs", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-proto-all-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const discovered = new Map<string, string>();
    const spawnProcess: SpawnProcessFn = (cmd) => {
      const child = new FakeChildProcess(false);
      queueMicrotask(() => {
        if (cmd === "codex") {
          child.emitStdout({ type: "thread.started", thread_id: "codex-tid-1" });
          child.emitStdout({ type: "turn.started" });
          child.emitStdout({
            type: "item.completed",
            item: { id: "i1", type: "agent_message", text: "Codex reply" },
          });
          child.emitStdout({ type: "turn.completed" });
        } else if (cmd === "agy") {
          child.emitStdout({ event: "init", conversation_id: "agy-cid-1" });
          child.emitStdout({
            event: "step_update",
            step_update: { step_type: "agent_response", text_delta: "Agy reply" },
          });
          child.emitStdout({
            event: "result",
            result: { conversation_id: "agy-cid-1", status: "SUCCESS", response: "Agy reply" },
          });
        } else if (cmd === "grok") {
          child.emitStdout({ type: "text", data: "Grok reply" });
          child.emitStdout({ type: "end", sessionId: "grok-sid-1", stopReason: "end_turn" });
        }
        child.finish(0);
      });
      return child as unknown as ChildProcess;
    };

    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => {
          if (session.harness === "grok") {
            // The one-shot `grok -p` fallback (HQ2_GROK_TRANSPORT=print).
            return {
              built: { transport: "turn-grok-stream-json", argv: ["grok", "-p", prompt], env: {} },
              env: {},
            };
          }
          if (session.harness === "codex") {
            return {
              built: {
                transport: "turn-codex-exec-json",
                argv: ["codex", "exec", "--json", prompt],
                env: {},
              },
              env: {},
            };
          }
          return {
            built: {
              transport: "turn-agy-stream-json",
              argv: ["agy", "--output-format", "stream-json", "-p", prompt],
              env: {},
            },
            env: {},
          };
        },
        onSessionIdDiscovered: (id, hid) => discovered.set(id, hid),
        onSessionPersisted: () => {},
        onStatusChange: () => {},
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
      },
      { hq2Home, spawnProcess },
    );

    await manager.sendMessage(makeSession({ id: "s-codex", harness: "codex" }), "ping");
    await manager.sendMessage(makeSession({ id: "s-agy", harness: "agy" }), "ping");
    await manager.sendMessage(makeSession({ id: "s-grok", harness: "grok" }), "ping");
    await new Promise((r) => setTimeout(r, 40));

    expect(discovered.get("s-codex")).toBe("codex-tid-1");
    expect(discovered.get("s-agy")).toBe("agy-cid-1");
    expect(discovered.get("s-grok")).toBe("grok-sid-1");
    expect(manager.getStreamTail("s-codex")).toContain("Codex reply");
    expect(manager.getStreamTail("s-agy")).toContain("Agy reply");
    expect(manager.getStreamTail("s-grok")).toContain("Grok reply");
  });

  it.each([
    { delivery: "immediate Board wakeup", initialModel: "claude-fable-5-2" },
    { delivery: "queued Board wakeup", initialModel: "fable" },
    { delivery: "direct message", initialModel: undefined },
  ])("keeps the Claude model selected in /control on handback via $delivery", async ({ delivery, initialModel }) => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-daemon-proto-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const tmuxSessions = new Set<string>();
    const sendTextCalls: string[] = [];
    const fakeTmux = {
      ensureConfig: () => join(hq2Home, "tmux.conf"),
      listSessions: async () =>
        [...tmuxSessions].map((name) => ({ name, attachedClients: 0, paneDead: false })),
      hasSession: async (name: string) => tmuxSessions.has(name),
      createSession: async (opts: { name: string }) => {
        tmuxSessions.add(opts.name);
      },
      killSession: async (name: string) => {
        tmuxSessions.delete(name);
      },
      capturePane: async () => "NATIVE_TUI_SCREEN",
      sendText: async (_name: string, text: string) => {
        sendTextCalls.push(text);
      },
      sendKey: async () => {},
      setWaitingBanner: async () => {},
      setSessionOption: async () => {},
      setSessionEnv: async () => {},
      getPaneCurrentPath: async () => null,
    } as unknown as TmuxController;

    const protocolSpawns: string[][] = [];
    const spawnProtocolProcess: SpawnProcessFn = (cmd, args, opts) => {
      protocolSpawns.push([cmd, ...args]);
      const child = new FakeChildProcess(opts.stdio[0] === "pipe");
      if (opts.stdio[0] === "pipe") {
        child.on("stdin-line", () => {
          child.emitStdout({
            type: "result",
            subtype: "success",
            session_id: "claude-sess-42",
            result: "Ack from protocol",
          });
        });
      }
      return child as unknown as ChildProcess;
    };

    const registry = new HarnessRegistry(hq2Home);
    const daemon = new Hq2Daemon({
      hq2Home,
      registry,
      tmux: fakeTmux,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));
    await daemon.start({ listenSocket: false });

    // 1. Create a Claude session -> defaults to protocol mode, NO tmux session spawned!
    const created = await daemon.createSession({
      name: "miles",
      harness: "claude",
      cwd: hq2Home,
      prompt: "Start task",
      settings: { model: initialModel },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(created.runtimeMode).toBe("protocol");
    expect(tmuxSessions.size).toBe(0);
    expect(sendTextCalls).toHaveLength(0);
    expect(protocolSpawns).toHaveLength(1);
    expect(await daemon.captureSessionPane(created.id)).toContain("Ack from protocol");

    // 2. User presses Enter -> prepareAttachSession transitions cleanly to interactive tmux TUI!
    const prepared = await daemon.prepareAttachSession(created.id);
    expect(prepared.session.runtimeMode).toBe("interactive");
    expect(tmuxSessions.has(created.tmuxSession)).toBe(true);
    // Preview / capture always shows clean structured protocol view — never raw tmux PTY!
    const captured = await daemon.captureSessionPane(created.id);
    expect(captured).toContain("Start task");
    expect(captured).toContain("Ack from protocol");
    expect(captured).not.toContain("NATIVE_TUI_SCREEN");
    const transcript = await daemon.getSessionTranscript(created.id);
    expect(transcript.items.some((i) => i.kind === "user" && i.text === "Start task")).toBe(true);
    expect(transcript.items.some((i) => i.kind === "assistant" && i.text === "Ack from protocol")).toBe(true);

    // Claude records /model as two linked local rows. Detaching can happen before the next assistant turn.
    const project = join(hq2Home, ".claude", "projects", hq2Home.replace(/[^a-zA-Z0-9-]/g, "-"));
    mkdirSync(project, { recursive: true });
    const records = [
      { type: "assistant", message: { model: "claude-fable-5-2" } },
      {
        type: "user", rowSource: "local", uuid: "command-id",
        message: { content: "<command-name>/model</command-name>" },
      },
      {
        type: "user", rowSource: "local", parentUuid: "command-id",
        message: { content: "<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>" },
      },
      { type: "assistant", message: { model: "<synthetic>" } },
      {
        type: "user", rowSource: "local", parentUuid: "unrelated",
        message: { content: "<local-command-stdout>Set model to `Haiku 4.5` for this session only</local-command-stdout>" },
      },
    ];
    if (delivery === "queued Board wakeup") {
      records.push({ type: "assistant", message: { model: "claude-opus-5-5" } });
    }
    const sessionId = prepared.session.harnessSessionId!;
    const lines = records.map(row => JSON.stringify(row));
    // Claude may append large request records and a synthetic quota reply after the picker closes.
    lines.push(JSON.stringify({ type: "api-request", payload: "x".repeat(192 * 1024) }));
    lines.push(JSON.stringify({ type: "assistant", message: { model: "<synthetic>" } }));
    const file = join(project, sessionId + ".jsonl");
    if (delivery === "immediate Board wakeup") {
      // A watchdog poll may see only part of the local result before Claude finishes appending it.
      const prefix = lines.slice(0, 2).join("\n") + "\n";
      writeFileSync(file, prefix + lines[2]!.slice(0, 32));
      const meta = registry.get("claude").detectSessionMetadata!(prepared.session);
      expect(meta?.model).toBe("claude-fable-5-2");
      appendFileSync(file, lines[2]!.slice(32) + "\n" + lines.slice(3).join("\n") + "\n");
    } else {
      writeFileSync(file, lines.join("\n") + "\n");
    }
    const wakeup = {
      id: "w1",
      threadId: "th-77",
      channel: "hq/demo",
      reason: "mention" as const,
      summary: "please check",
      receivedAt: new Date().toISOString(),
    };
    if (delivery === "direct message") {
      await daemon.sendInputToSession(created.id, "Please check");
    } else if (delivery === "queued Board wakeup") {
      prepared.session.queuedWakeups.push(wakeup);
      expect(await daemon.flushQueuedWakeups(created.id)).toBe(true);
    } else {
      expect((await daemon.sendWakeupToSession(created.id, wakeup)).delivered).toBe(true);
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(sendTextCalls).toHaveLength(0); // NEVER used fragile tmux send-keys!
    expect(tmuxSessions.has(created.tmuxSession)).toBe(false);
    expect(daemon.getSnapshot().sessions[0]!.runtimeMode).toBe("protocol");
    expect(protocolSpawns).toHaveLength(2);
    const argv = protocolSpawns[1]!;
    expect(argv[argv.indexOf("--resume") + 1]).toBe(sessionId);
    expect(argv[argv.indexOf("--model") + 1]).toBe("claude-opus-5-5");
    expect(daemon.getSnapshot().sessions[0]!.settings.model).toBe("claude-opus-5-5");
    expect(daemon.getSnapshot().sessions[0]!.model).toBe("claude-opus-5-5");
    expect(parseClaudeDiskTranscript(lines).model).toBe("claude-opus-5-5");
  });

  it("parses structured disk transcripts for Claude, Codex, and Antigravity (thinking, tools, results, diffs, tokens)", () => {
    const claudeRes = parseClaudeDiskTranscript(
      [
        JSON.stringify({ type: "user", message: { content: "Check bug" } }),
        JSON.stringify({
          type: "assistant",
          message: {
            model: "claude-opus-5-5",
            content: [
              { type: "thinking", thinking: "Inspecting file" },
              { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "/repo/a.ts" } },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "tu-1", content: "line1\nline2\nline3\nline4\nline5" },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Found it!" }] },
        }),
      ],
      "/repo",
    );
    expect(claudeRes.model).toBe("claude-opus-5-5");
    expect(claudeRes.items.map((i) => i.kind)).toEqual(["user", "thinking", "tool", "assistant"]);
    const readTool = claudeRes.items[2]!;
    expect(readTool.kind === "tool" && readTool.outputLines[0]).toBe("Read 5 lines");

    const codexRes = parseCodexDiskTranscript(
      [
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-astra" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Run tests" } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call-1",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "bun test" }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-1",
            output: "Process exited with code 0\nAll 5 tests passed",
          },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Green!" } }),
      ],
      "/repo",
    );
    expect(codexRes.model).toBe("gpt-6.2-astra");
    expect(codexRes.items.map((i) => i.kind)).toEqual(["user", "tool", "assistant"]);
    expect(codexRes.items[1]!.kind === "tool" && codexRes.items[1]!.name).toBe("Bash");

    const agyRes = parseAgyDiskTranscript(
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nFix build\n</USER_REQUEST>" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon",
          thinking: "Checking script",
          tool_calls: [{ name: "run_command", args: { CommandLine: "bun run build" } }],
        }),
        JSON.stringify({ type: "GENERIC", status: "DONE", content: "Built dist/cli.mjs" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon",
          content: "Build succeeded.",
          input_tokens: 4000,
          output_tokens: 120,
        }),
      ],
      "/repo",
    );
    expect(agyRes.model).toBe("gemini-4-neon");
    expect(agyRes.items.map((i) => i.kind)).toEqual([
      "user",
      "thinking",
      "tool",
      "assistant",
      "turn_meta",
    ]);
    expect(agyRes.items[0]!.kind === "user" && agyRes.items[0]!.text).toBe("Fix build");
    expect(agyRes.items[2]!.kind === "tool" && agyRes.items[2]!.outputLines[0]).toBe("Built dist/cli.mjs");
  });

  it("keeps status accurate on Claude subagent handbacks, Agy background tasks + Stop hooks, and sequential Agy tools", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-status-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const spawned: FakeChildProcess[] = [];
    const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      const child = new FakeChildProcess(opts.stdio[0] === "pipe");
      spawned.push(child);
      return child as unknown as ChildProcess;
    };

    const statuses: Array<{ id: string; status: SessionRuntimeStatus; detail?: string }> = [];
    const claude = new ClaudeHarnessAdapter(join(tmpdir(), "hq2-status-isolated-home"));
    const agy = new AgyHarnessAdapter();

    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => ({
          built:
            session.harness === "claude"
              ? claude.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" })
              : {
                  transport: "turn-agy-stream-json",
                  argv: ["agy", "--output-format", "stream-json", "-p", prompt],
                  env: {},
                },
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: (id, status, detail) => statuses.push({ id, status, detail }),
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
      },
      { hq2Home, spawnProcess },
    );

    // 1. Claude persistent session completes turn 1, then receives spontaneous subagent handback!
    const claudeSession = makeSession({ id: "s-claude", name: "hunter", harness: "claude" });
    await manager.sendMessage(claudeSession, "Launch subagents");
    const cProc = spawned[0]!;
    cProc.emitStdout({ type: "result", subtype: "success", result: "Subagents launched" });
    await new Promise((r) => setTimeout(r, 20));
    expect(statuses.at(-1)).toEqual({ id: "s-claude", status: "completed", detail: undefined });

    // Spontaneous subagent handback arrives on same persistent Claude process -> MUST flip back to `working`!
    cProc.emitStdout({
      type: "assistant",
      message: {
        model: "claude-fable-5-2",
        content: [{ type: "text", text: "Subagent finished, merging results..." }],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.isBusy("s-claude")).toBe(true);
    expect(statuses.at(-1)?.status).toBe("working");

    cProc.emitStdout({ type: "result", subtype: "success", result: "Merged." });
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.isBusy("s-claude")).toBe(false);
    expect(statuses.at(-1)?.status).toBe("completed");

    // 2. Agy session emits sequential steps + background task stderr -> tools close cleanly & status stays `working`!
    const agySession = makeSession({ id: "s-agy", name: "barlow", harness: "agy" });
    await manager.sendMessage(agySession, "Run background sweep");
    const aProc = spawned[1]!;
    aProc.emitStdout({
      event: "step_update",
      step_update: { step_index: 1, step_type: "tool", tool_name: "run_command", args: { CommandLine: "echo 1" } },
    });
    aProc.emitStdout({
      event: "step_update",
      step_update: { step_index: 2, step_type: "tool", tool_name: "run_command", args: { CommandLine: "echo 2" } },
    });
    aProc.stderr.write("root agent idle; waiting for 1 background task(s) to finish\n");
    await new Promise((r) => setTimeout(r, 20));

    expect(manager.isBusy("s-agy")).toBe(true);
    const agySnap = manager.getTranscript(agySession);
    expect(agySnap.activeAction).toBe("Waiting for 1 background task");
    // Prior running tools were cleanly marked `ok` instead of staying stuck as `running`!
    const tools = agySnap.items.filter((i) => i.kind === "tool");
    expect(tools).toHaveLength(2);
    expect(tools.every((t) => t.kind === "tool" && t.status === "ok")).toBe(true);
    expect(statuses.at(-1)).toEqual({
      id: "s-agy",
      status: "working",
      detail: "Waiting for 1 background task",
    });

    // When Agy child finally exits 0 -> transitions cleanly to completed
    aProc.finish(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.isBusy("s-agy")).toBe(false);
    expect(statuses.at(-1)?.status).toBe("completed");
  });

  it("pre-allows Assistant diagnostic commands in agy interactive mode and surfaces headless permission denials instead of silent completion", async () => {
    // 1. AgyHarnessAdapter pre-allows hq2, vercel board, gh, and read-only git commands for Assistant resume/interactive mode
    const agy = new AgyHarnessAdapter();
    const asstCmd = agy.buildResumeCommand({
      session: makeSession({
        id: "asst-1",
        name: "hq2-assistant",
        kind: "assistant",
        harness: "agy",
        settings: { permissions: "auto", env: { HQ2_SESSION_KIND: "assistant" } },
      }),
      nudgePrompt: "Debug codex board access",
      socketPath: "/tmp/hq2d.sock",
    });
    const settingsIdx = asstCmd.argv.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThan(-1);
    const parsedSettings = JSON.parse(asstCmd.argv[settingsIdx + 1]!) as {
      permissions?: { allow?: string[] };
    };
    expect(parsedSettings.permissions?.allow).toEqual(
      expect.arrayContaining([
        "command(hq2)",
        "command(vercel board)",
        "command(gh issue)",
        "command(git status)",
      ]),
    );

    // 2. Headless turn-agy-stream-json permission denial on stderr (even with exit code 0) surfaces an error item & sets waiting_for_input
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-proto-perm-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const spawned: FakeChildProcess[] = [];
    const statuses: Array<{ id: string; status: string; detail?: string }> = [];

    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (_session, prompt) => ({
          built: {
            transport: "turn-agy-stream-json",
            argv: ["agy", "--output-format", "stream-json", "-p", prompt],
            env: {},
          },
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: (id, status, detail) => statuses.push({ id, status, detail }),
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
      },
      {
        hq2Home,
        spawnProcess: (() => {
          const proc = new FakeChildProcess(false);
          spawned.push(proc);
          return proc as unknown as ChildProcess;
        }) as unknown as SpawnProcessFn,
      },
    );

    const asstSession = makeSession({
      id: "asst-perm",
      name: "hq2-assistant",
      kind: "assistant",
      harness: "agy",
    });
    await manager.sendMessage(asstSession, "Debug codex board access");
    const proc1 = spawned[0]!;
    proc1.emitStdout({
      event: "step_update",
      step_update: { step_index: 1, step_type: "tool", tool_name: "run_command" },
    });
    proc1.stderr.write(
      'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n',
    );
    proc1.finish(0);
    await new Promise((r) => setTimeout(r, 20));

    const snap1 = manager.getTranscript(asstSession);
    const errItems1 = snap1.items.filter(
      (i): i is Extract<typeof i, { kind: "error" | "notice" }> => i.kind === "error",
    );
    expect(errItems1).toHaveLength(1);
    expect(errItems1[0]!.text).toContain('headless CLI denied "command"');
    expect(errItems1[0]!.text).toContain("/control to retry");
    expect(statuses.at(-1)?.status).toBe("waiting_for_input");

    // 3. Silent exit-0 turn with zero assistant output + stderr warning surfaces the error in the transcript
    await manager.sendMessage(asstSession, "Try again");
    const proc2 = spawned[1]!;
    proc2.stderr.write("error: NOT_FOUND (code 404): Requested entity was not found.\n");
    proc2.finish(0);
    await new Promise((r) => setTimeout(r, 20));

    const snap2 = manager.getTranscript(asstSession);
    const errItems2 = snap2.items.filter(
      (i): i is Extract<typeof i, { kind: "error" | "notice" }> => i.kind === "error",
    );
    expect(errItems2.length).toBeGreaterThanOrEqual(2);
    expect(errItems2.at(-1)!.text).toContain("NOT_FOUND (code 404)");
  });

  it("drives persistent ACP (agy acp) with bidirectional permissions, plan updates, slash commands, queue isolation, and session/cancel", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-acp-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    let proc!: FakeChildProcess;
    const rpcLog: Array<Record<string, unknown>> = [];
    let turnCount = 0;
    let activePromptReqId: number | null = null;

    const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      proc = new FakeChildProcess(opts.stdio[0] === "pipe");
      proc.on("stdin-line", (line: string) => {
        const msg = JSON.parse(line) as Record<string, unknown>;
        rpcLog.push(msg);
        if (msg.method === "initialize") {
          proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          proc.emitStdout({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "acp-conv-42", models: { currentModelId: "gemini-3-pro" } },
          });
        } else if (msg.method === "session/prompt") {
          activePromptReqId = msg.id as number;
          // Emit commands, plan, thinking, tool call, and permission request
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp-conv-42",
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [{ name: "compact", description: "Compact context" }],
              },
            },
          });
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp-conv-42",
              update: {
                sessionUpdate: "plan",
                entries: [
                  { content: "Inspect daemon logs", status: "completed" },
                  { content: "Patch ACP driver", status: "in_progress" },
                ],
              },
            },
          });
          proc.emitStdout({
            jsonrpc: "2.0",
            id: 901,
            method: "session/request_permission",
            params: {
              sessionId: "acp-conv-42",
              toolCall: { title: "Bash", rawInput: { command: "vercel board read" } },
              options: [
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                { optionId: "reject_once", name: "Deny", kind: "reject_once" },
              ],
            },
          });
        } else if (msg.id === 901 && msg.result) {
          // Permission answered -> emit assistant chunk and finish prompt
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp-conv-42",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "ACP turn complete." },
              },
            },
          });
          if (activePromptReqId !== null) {
            proc.emitStdout({
              jsonrpc: "2.0",
              id: activePromptReqId,
              result: { stopReason: "end_turn" },
            });
            activePromptReqId = null;
          }
        }
      });
      return proc as unknown as ChildProcess;
    };

    const agy = new AgyHarnessAdapter();
    const discoveredIds: string[] = [];
    const discoveredModels: string[] = [];
    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => ({
          built: agy.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" }),
          env: {},
        }),
        onSessionIdDiscovered: (_id, hid) => discoveredIds.push(hid),
        onModelDiscovered: (_id, m) => discoveredModels.push(m),
        onSessionPersisted: () => {},
        onStatusChange: () => {},
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
      },
      { hq2Home, spawnProcess },
    );

    const session = makeSession({ id: "s-acp-1", name: "assistant", harness: "agy" });
    const sendPromise = manager.sendMessage(session, "Check board status");
    await new Promise((r) => setTimeout(r, 30));

    expect(discoveredIds).toContain("acp-conv-42");
    expect(discoveredModels).toContain("gemini-3-pro");

    // Permission is pending; queuing a follow-up MUST NOT auto-deny the pending permission!
    const snapWaiting = manager.getTranscript(session);
    expect(snapWaiting.pendingInteraction?.kind).toBe("permission");
    expect(snapWaiting.pendingInteraction?.detail).toContain("vercel board read");
    expect(snapWaiting.plan?.steps).toHaveLength(2);
    expect(snapWaiting.availableCommands?.[0]?.name).toBe("compact");

    const queuedRes = await manager.sendMessage(session, "Follow-up queued message");
    expect(queuedRes.queued).toBe(true);
    expect(manager.hasPendingPermission(session.id)).toBe(true);

    // Pop queued message back out cleanly before approving permission
    expect(manager.popQueuedMessage(session.id)).toBe("Follow-up queued message");
    expect(manager.getQueuedCount(session.id)).toBe(0);

    // Approve ACP permission via respondInteraction -> finishes turn cleanly!
    expect(manager.respondInteraction(session.id, { optionId: "allow_once", decision: "allow" })).toBe(true);
    await sendPromise;
    await new Promise((r) => setTimeout(r, 20));

    expect(manager.getStreamTail(session.id)).toContain("ACP turn complete.");
    const permReply = rpcLog.find((m) => m.id === 901);
    expect(permReply?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });

    await manager.stopAll();
  });

  async function startAcpPermissionRun() {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-acp-routing-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const proc = new FakeChildProcess(true);
    const rpcLog: Array<Record<string, unknown>> = [];
    proc.on("stdin-line", (line: string) => {
      const msg = JSON.parse(line);
      rpcLog.push(msg);
      if (msg.method === "initialize") proc.emitStdout({ id: msg.id, result: { protocolVersion: 1 } });
      if (msg.method === "session/new") proc.emitStdout({ id: msg.id, result: { sessionId: "scratch" } });
    });
    const manager = makeProtocolManager(hq2Home, () => proc as unknown as ChildProcess, new AgyHarnessAdapter(hq2Home));
    cleanups.push(() => manager.stopAll());
    const session = makeSession({ harness: "agy", settings: {} });
    await manager.sendMessage(session, "Inspect scratch.txt");
    const toolCall = { toolCallId: "read-1", title: "Read scratch.txt", kind: "read", status: "pending" };
    function request(id: number | string) {
      proc.emitStdout({ id, method: "session/request_permission", params: { sessionId: "scratch", toolCall, options: [
        { optionId: "yes-7", name: "Approve", kind: "allow_once" },
        { optionId: "no-9", name: "Deny", kind: "reject_once" },
      ] } });
    }
    return { manager, session, proc, rpcLog, request, toolCall };
  }

  it("interrupts outstanding ACP requests after the foreground result and drains queued work once", async () => {
    const { manager, session, proc, rpcLog, request } = await startAcpPermissionRun();
    const prompts = () => rpcLog.filter(frame => frame.method === "session/prompt");
    request(90);
    request("90");
    expect(await manager.sendMessage(session, "queued follow-up")).toMatchObject({ queued: true });
    proc.emitStdout({ id: prompts()[0]!.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(manager.getActiveRunSeq(session.id)).toBeNull());
    const pending = manager.getPendingInteractions(session.id);
    expect(pending).toHaveLength(2);
    expect(prompts()).toHaveLength(1);

    expect(await manager.interruptTurn(session.id)).toBe(true);
    expect(rpcLog.filter(frame => frame.id === 90 || frame.id === "90")).toEqual(
      [90, "90"].map(id => ({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } })),
    );
    expect(manager.respondInteraction(session.id, { interactionId: pending[0]!.id, decision: "allow" })).toBe(false);
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()[1]!.params).toMatchObject({ prompt: [{ text: "queued follow-up" }] });
    const transcript = manager.getTranscript(session);
    expect(transcript.pendingInteraction).toBeNull();
    expect(transcript.queuedMessages).toEqual([]);
    expect(transcript.items.filter(item => item.kind === "permission")).toMatchObject([
      { status: "withdrawn" }, { status: "withdrawn" },
    ]);
    proc.emitStdout({ id: prompts()[1]!.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(manager.isBusy(session.id)).toBe(false));
    expect(await manager.interruptTurn(session.id)).toBe(false);
    expect(prompts()).toHaveLength(2);
  });

  it("routes each ACP permission to its original typed RPC and native option, including reused IDs", async () => {
    const { manager, session, proc, rpcLog, request, toolCall } = await startAcpPermissionRun();
    proc.emitStdout({ method: "session/update", params: { sessionId: "scratch", update: { sessionUpdate: "tool_call", ...toolCall } } });
    expect(manager.getTranscript(session).pendingInteraction).toBeNull();
    request(90);
    request("90");
    const pending = manager.getTranscript(session).pendingInteractions!;
    expect(pending).toHaveLength(2);
    const [first, second] = pending;
    const answer = (interactionId: string, optionId: string) => manager.respondInteraction(session.id, { interactionId, optionId });
    expect(answer(second!.id, "removed-option")).toBe(false);
    expect(answer(second!.id, "no-9")).toBe(true);
    expect(answer(first!.id, "yes-7")).toBe(true);
    expect(rpcLog.filter(m => m.id === "90" || m.id === 90)).toEqual([
      { jsonrpc: "2.0", id: "90", result: { outcome: { outcome: "selected", optionId: "no-9" } } },
      { jsonrpc: "2.0", id: 90, result: { outcome: { outcome: "selected", optionId: "yes-7" } } },
    ]);

    proc.emitStdout({
      id: "reserved", method: "session/request_permission",
      params: { sessionId: "scratch", toolCall, options: [
        { optionId: "allow_always", name: "Approve once", kind: "allow_once" },
      ] },
    });
    expect(answer(manager.getTranscript(session).pendingInteraction!.id, "allow_always")).toBe(true);
    function scopedRequest(id: string) {
      proc.emitStdout({
        id, method: "session/request_permission",
        params: { sessionId: "scratch", toolCall: { ...toolCall, title: "Read" }, options: [
          { optionId: "hq2_allow_always", name: "Approve this directory", kind: "allow_always" },
          { optionId: "never-here", name: "Always reject in this directory", kind: "reject_always" },
        ] },
      });
      return manager.getTranscript(session).pendingInteraction!;
    }
    const scoped = scopedRequest("scope-1");
    expect(new Set(scoped.options.map(o => o.id)).size).toBe(3);
    expect(manager.respondPermission(session.id, "allow")).toBe(false);
    expect(rpcLog.some(m => m.id === "scope-1")).toBe(false);
    expect(manager.getTranscript(session).pendingInteraction?.id).toBe(scoped.id);
    expect(answer(scoped.id, "hq2_allow_always")).toBe(true);
    expect(rpcLog.find(m => m.id === "scope-1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "hq2_allow_always" },
    });
    const permanentDeny = scopedRequest("scope-2");
    expect(manager.respondPermission(session.id, "deny")).toBe(false);
    expect(rpcLog.some(m => m.id === "scope-2")).toBe(false);
    expect(manager.getTranscript(session).pendingInteraction?.id).toBe(permanentDeny.id);
    expect(answer(permanentDeny.id, "never-here")).toBe(true);
    expect(rpcLog.find(m => m.id === "scope-2")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "never-here" },
    });

    proc.emitStdout({
      id: "empty", method: "session/request_permission", params: { sessionId: "scratch", toolCall, options: [] },
    });
    expect(rpcLog.find(m => m.id === "empty")?.result).toEqual({ outcome: { outcome: "cancelled" } });
    request(84);
    expect(await manager.interruptTurn(session.id)).toBe(true);
    expect(rpcLog.find(m => m.id === 84)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(manager.getTranscript(session).pendingInteraction).toBeNull();
    request(85);
    expect(rpcLog.find(m => m.id === 85)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    proc.emitStdout({ id: rpcLog.find(m => m.method === "session/prompt")!.id, result: { stopReason: "cancelled" } });
    await vi.waitFor(() => expect(manager.isBusy(session.id)).toBe(false));
    await manager.sendMessage(session, "Inspect scratch again");

    request(90);
    expect(manager.getTranscript(session).pendingInteraction).toBeTruthy();
    expect(answer(first!.id, "no-9")).toBe(false);
    const current = manager.getTranscript(session).pendingInteraction!;
    const write = vi.spyOn(proc.stdin!, "write").mockImplementationOnce(() => {
      throw new Error("fixture write refused");
    });
    expect(answer(current.id, "yes-7")).toBe(false);
    expect(manager.getTranscript(session).pendingInteraction?.id).toBe(current.id);
    expect(answer(current.id, "yes-7")).toBe(true);
    write.mockRestore();
    expect(rpcLog.filter(m => m.id === 90)).toHaveLength(2);
    expect(rpcLog.at(-1)).toEqual({ jsonrpc: "2.0", id: 90, result: { outcome: { outcome: "selected", optionId: "yes-7" } } });
    expect(manager.getTranscript(session).pendingInteraction).toBeNull();
  });

  it("drives persistent Codex app-server (JSON-RPC 2.0) with approvals, questions, steer, interrupt, diffs, plan, context %, and compaction", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-codex-rpc-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    let proc!: FakeChildProcess;
    const rpcLog: Array<Record<string, unknown>> = [];
    let turnCount = 0;

    const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      proc = new FakeChildProcess(opts.stdio[0] === "pipe");
      proc.on("stdin-line", (line: string) => {
        const msg = JSON.parse(line) as Record<string, unknown>;
        rpcLog.push(msg);
        if (msg.method === "initialize") {
          proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/1.0" } });
        } else if (msg.method === "thread/start") {
          proc.emitStdout({
            jsonrpc: "2.0",
            id: msg.id,
            result: { thread: { id: "codex-thread-7" }, model: "gpt-5.4" },
          });
        } else if (msg.method === "turn/start") {
          proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "turn/plan/updated",
            params: {
              threadId: "codex-thread-7",
              turnId: "turn-1",
              explanation: "Fixing billing",
              plan: [
                { step: "Read billing.ts", status: "completed" },
                { step: "Update retry loop", status: "inProgress" },
              ],
            },
          });
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "codex-thread-7",
              turnId: "turn-1",
              tokenUsage: {
                last: { totalTokens: 164_000 },
                total: { inputTokens: 160_000, outputTokens: 4_000 },
                modelContextWindow: 200_000,
              },
            },
          });
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "thread/compacted",
            params: { threadId: "codex-thread-7", preTokens: 164_000, postTokens: 28_000 },
          });
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              item: {
                id: "fc-1",
                type: "fileChange",
                status: "completed",
                changes: [
                  { path: "src/billing.ts", kind: "update", diff: "-const retries = 1;\n+const retries = 3;" },
                ],
              },
            },
          });
          if (turnCount === 0) {
            proc.emitStdout({
              jsonrpc: "2.0",
              id: 501,
              method: "item/commandExecution/requestApproval",
              params: {
                kind: "command",
                threadId: "codex-thread-7",
                turnId: "turn-1",
                itemId: "cmd-1",
                command: "bun test",
              },
            });
          }
          turnCount += 1;
        } else if (msg.method === "turn/steer") {
          proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn-1" } });
        } else if (msg.method === "turn/interrupt") {
          proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.id === 501 && msg.result) {
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "item/agentMessage/delta",
            params: { itemId: "msg-1", delta: "Patched billing retries." },
          });
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { threadId: "codex-thread-7", turn: { id: "turn-1", status: "completed" } },
          });
        }
      });
      return proc as unknown as ChildProcess;
    };

    const manager = makeProtocolManager(hq2Home, spawnProcess, new CodexHarnessAdapter(hq2Home));
    const session = makeSession({
      id: "s-codex-rpc",
      name: "coltrane",
      harness: "codex",
      settings: { permissions: "accept-edits" },
    });

    await manager.sendMessage(session, "Fix billing retries");
    await new Promise((r) => setTimeout(r, 30));

    const snap = manager.getTranscript(session);
    expect(snap.plan?.steps[1]?.step).toBe("Update retry loop");
    expect(snap.contextUsage?.percentUsed).toBe(82);
    expect(snap.items.some((i) => i.kind === "compaction")).toBe(true);
    expect(snap.items.some((i) => i.kind === "tool" && i.diff?.added === 1 && i.diff?.removed === 1)).toBe(true);
    expect(snap.pendingInteraction?.toolName).toBe("Bash");
    expect(snap.supportsSteer).toBe(true);
    expect(snap.supportsInterrupt).toBe(true);

    // While a permission approval is pending, steer must wait (never push into a pending permission)
    const heldSteer = await manager.steerTurn(session, "Focus on unit tests only");
    expect(heldSteer).toEqual({ steered: false, queued: true });
    expect(rpcLog.some((m) => m.method === "turn/steer")).toBe(false);
    expect(manager.clearQueuedMessages(session.id)).toBe(1);

    // Approve command execution -> finishes turn cleanly
    expect(manager.respondInteraction(session.id, { optionId: "acceptForSession", decision: "allow_session" })).toBe(true);
    await new Promise((r) => setTimeout(r, 30));

    const approvalResp = rpcLog.find((m) => m.id === 501);
    expect(approvalResp?.result).toEqual({ decision: "acceptForSession" });
    expect(manager.getStreamTail(session.id)).toContain("Patched billing retries.");

    // On a second active turn with no pending permission, live mid-turn steer sends `turn/steer` over JSON-RPC!
    await manager.sendMessage(session, "Add regression test");
    await new Promise((r) => setTimeout(r, 20));
    const liveSteer = await manager.steerTurn(session, "Use staging fixture");
    expect(liveSteer.steered).toBe(true);
    expect(rpcLog.some((m) => m.method === "turn/steer")).toBe(true);

    await manager.stopAll();
  });

  it("publishes Codex permission-profile requests and answers each with the chosen scope and grant", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-codex-permissions-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const proc = new FakeChildProcess(true);
    const rpcLog: Array<Record<string, unknown>> = [];
    proc.on("stdin-line", (line: string) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      rpcLog.push(msg);
      if (msg.method === "initialize" || msg.method === "turn/interrupt") {
        proc.emitStdout({ id: msg.id, result: {} });
      } else if (msg.method === "thread/start") {
        proc.emitStdout({ id: msg.id, result: { thread: { id: "codex-thread-7" } } });
      } else if (msg.method === "turn/start") {
        proc.emitStdout({ id: msg.id, result: { turn: { id: "turn-1" } } });
      }
    });
    const manager = makeProtocolManager(hq2Home, () => proc as unknown as ChildProcess, new CodexHarnessAdapter(hq2Home));
    cleanups.push(() => manager.stopAll());
    const session = makeSession({ harness: "codex", settings: { permissions: "accept-edits" } });
    await manager.sendMessage(session, "Read the fixtures");

    // Codex 0.172.0 stable app-server schema. These requests return a grant profile,
    // unlike the string decisions used by command and file approvals.
    const requestedPermissions = { fileSystem: { read: ["/opt/fixtures"] } };
    const network = { network: { enabled: true } };
    for (const [id, permissions] of [[502, requestedPermissions], [503, network], [504, network]] as const) {
      proc.emitStdout({
        id,
        method: "item/permissions/requestApproval",
        params: {
          threadId: "codex-thread-7", turnId: "turn-1", itemId: `perm-${id}`,
          cwd: "/work", startedAtMs: 1800000000000, reason: "Read test fixtures", permissions,
        },
      });
    }
    const requests = manager.getTranscript(session).pendingInteractions ?? [];
    expect(requests).toHaveLength(3);
    expect(requests[0]?.detail).toContain("/opt/fixtures");
    expect(requests[0]?.detail).toContain("Read test fixtures");
    expect(requests[0]?.options.find((o) => o.decision === "allow")?.label).toBe("Approve for this turn");
    expect(requests[1]?.detail).toContain("network");
    // RPC payloads can come from an out-of-date client.
    expect(manager.respondInteraction(session.id, {
      interactionId: requests[0]!.id, decision: "unsupported" as "allow",
    })).toBe(false);
    expect(rpcLog.some((m) => m.id === 502)).toBe(false);
    expect(manager.respondInteraction(session.id, { interactionId: requests[1]!.id, decision: "deny" })).toBe(true);
    expect(rpcLog.find((m) => m.id === 503)?.result).toEqual({ permissions: {}, scope: "turn" });
    expect(manager.respondInteraction(session.id, { interactionId: requests[0]!.id, decision: "allow" })).toBe(true);
    expect(rpcLog.find((m) => m.id === 502)?.result).toEqual({ permissions: requestedPermissions, scope: "turn" });
    expect(manager.respondInteraction(session.id, { interactionId: requests[2]!.id, decision: "allow_session" })).toBe(true);
    expect(rpcLog.find((m) => m.id === 504)?.result).toEqual({ permissions: network, scope: "session" });
    expect(manager.getTranscript(session).pendingInteraction).toBeNull();
  });

  it("injects Allow always for 2-option ACP permission prompts, auto-approves subsequent prompts, and supports revoking auto-approve", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-acp-always-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    let proc!: FakeChildProcess;
    const rpcLog: Array<Record<string, unknown>> = [];
    let turnCount = 0;
    const autoApproveChanges: Array<{ sessionId: string; enabled: boolean }> = [];
    const statusChanges: string[] = [];

    const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      proc = new FakeChildProcess(opts.stdio[0] === "pipe");
      proc.on("stdin-line", (line: string) => {
        const msg = JSON.parse(line) as Record<string, unknown>;
        rpcLog.push(msg);
        if (msg.method === "initialize") {
          proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-always" } });
        } else if (msg.method === "session/prompt") {
          // Server only offers 2 options (allow_once + reject_once), like agy acp!
          proc.emitStdout({
            jsonrpc: "2.0",
            id: 1001,
            method: "session/request_permission",
            params: {
              sessionId: "acp-sess-always",
              toolCall: { title: "git status", kind: "execute", rawInput: { command: "git status" } },
              options: [
                { optionId: "approve_once", name: "Approve", kind: "allow_once" },
                { optionId: "deny_once", name: "Deny", kind: "reject_once" },
              ],
            },
          });
        } else if (msg.id === 1001 && msg.result) {
          // Immediately issue a 2nd permission request — should be auto-approved without waiting!
          proc.emitStdout({
            jsonrpc: "2.0",
            id: 1002,
            method: "session/request_permission",
            params: {
              sessionId: "acp-sess-always",
              toolCall: { title: "git diff", kind: "execute", rawInput: { command: "git diff" } },
              options: [
                { optionId: "approve_once_2", name: "Approve", kind: "allow_once" },
                { optionId: "deny_once_2", name: "Deny", kind: "reject_once" },
              ],
            },
          });
        } else if (msg.id === 1002 && msg.result) {
          const promptReq = rpcLog.find((m) => m.method === "session/prompt");
          proc.emitStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp-sess-always",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Both commands succeeded." },
              },
            },
          });
          proc.emitStdout({
            jsonrpc: "2.0",
            id: promptReq?.id,
            result: { stopReason: "end_turn" },
          });
        }
      });
      return proc as unknown as ChildProcess;
    };

    const agy = new AgyHarnessAdapter("/tmp/fake-home");
    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => ({
          built: agy.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" }),
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onModelDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: (_id, status) => statusChanges.push(status),
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
        onAutoApproveChanged: (sessionId, enabled) => autoApproveChanges.push({ sessionId, enabled }),
      },
      { hq2Home, spawnProcess },
    );

    const session = makeSession({ id: "s-acp-always", name: "miles", harness: "agy" });
    const sendPromise = manager.sendMessage(session, "Check git status and diff");
    await new Promise((r) => setTimeout(r, 30));

    const snap = manager.getTranscript(session);
    expect(snap.pendingInteraction?.kind).toBe("permission");
    // Injected "Allow always" right between Approve and Deny!
    expect(snap.pendingInteraction?.options.map((o) => ({ id: o.id, decision: o.decision }))).toEqual([
      { id: "approve_once", decision: "allow" },
      { id: "hq2_allow_always", decision: "allow_always" },
      { id: "deny_once", decision: "deny" },
    ]);

    // User selects Allow always (synthetic optionId) -> maps to native `approve_once` AND auto-approves 1002!
    expect(
      manager.respondInteraction(session.id, {
        optionId: "hq2_allow_always",
        decision: "allow_always",
      }),
    ).toBe(true);
    await sendPromise;
    await new Promise((r) => setTimeout(r, 25));

    expect(autoApproveChanges).toEqual([{ sessionId: session.id, enabled: true }]);
    // Both RPC permission requests answered with their real native ACP optionIds (never `hq2_allow_always`!)
    expect(rpcLog.find((m) => m.id === 1001)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "approve_once" },
    });
    expect(rpcLog.find((m) => m.id === 1002)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "approve_once_2" },
    });
    expect(manager.getStreamTail(session.id)).toContain("Both commands succeeded.");
    // Second permission never blocked on waiting_for_input
    expect(statusChanges.filter((s) => s === "waiting_for_input").length).toBe(1);

    // Revoking auto-approve notifies daemon hook cleanly
    expect(manager.setAutoApprovePermissions(session.id, false)).toBe(true);
    expect(autoApproveChanges).toEqual([
      { sessionId: session.id, enabled: true },
      { sessionId: session.id, enabled: false },
    ]);

    await manager.stopAll();
  });
});

describe("Merged delivery of queued board traffic", () => {
  /** Persistent fake Claude process: records prompts, finishes a turn only when told to. */
  function manualTurns() {
    const children: FakeChildProcess[] = [];
    const prompts: string[] = [];
    const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      const child = new FakeChildProcess(opts.stdio[0] === "pipe");
      children.push(child);
      child.on("stdin-line", (line: string) => {
        const parsed = JSON.parse(line) as { message?: { content?: unknown } };
        prompts.push(String(parsed.message?.content ?? line));
      });
      return child as unknown as ChildProcess;
    };
    const finishTurn = async () => {
      children[children.length - 1]!.emitStdout({
        type: "result",
        subtype: "success",
        session_id: "claude-sess-1",
        result: "done",
      });
      await new Promise((r) => setTimeout(r, 40));
    };
    return { children, prompts, spawnProcess, finishTurn };
  }

  function makeManager(
    takePendingThreadNotes?: (
      sessionId: string,
    ) => Promise<{ text: string; commit(): void } | null>,
  ) {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-merge-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const turns = manualTurns();
    const claude = new ClaudeHarnessAdapter(join(tmpdir(), "hq2-merge-isolated-home"));
    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => ({
          built: claude.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" }),
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: () => {},
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
        takePendingThreadNotes,
      },
      { hq2Home, spawnProcess: turns.spawnProcess },
    );
    cleanups.push(() => manager.shutdownAll());
    return { manager, session: makeSession({ harness: "claude" }), ...turns };
  }

  const peer = { source: { kind: "peer" as const } };

  it("merges queued peer messages into one turn", async () => {
    const { manager, session, prompts, finishTurn } = makeManager();
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "peer one", peer);
    await manager.sendMessage(session, "peer two", peer);
    await manager.sendMessage(session, "peer three", peer);
    await finishTurn();

    expect(prompts).toHaveLength(2);
    const merged = prompts[1]!;
    expect(merged.startsWith("3 messages arrived while you were busy, oldest first.")).toBe(true);
    expect(merged.indexOf("peer one")).toBeLessThan(merged.indexOf("peer two"));
    expect(merged.indexOf("peer two")).toBeLessThan(merged.indexOf("peer three"));
    expect(manager.getQueuedCount(session.id)).toBe(0);

    await finishTurn();
    expect(prompts).toHaveLength(2);
  });

  it("keeps operator messages one per turn", async () => {
    const { manager, session, prompts, finishTurn } = makeManager();
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "op1");
    await manager.sendMessage(session, "p1", peer);
    await manager.sendMessage(session, "op2");
    await manager.sendMessage(session, "p2", peer);

    await finishTurn();
    expect(prompts[1]).toBe("op1");
    await finishTurn();
    expect(prompts[2]).toContain("p1");
    expect(prompts[2]).toContain("p2");
    expect(prompts[2]).not.toContain("op2");
    await finishTurn();
    expect(prompts[3]).toBe("op2");
    await finishTurn();
    expect(prompts).toHaveLength(4);
  });

  it("appends thread notes to the merged turn and commits them", async () => {
    let commits = 0;
    const { manager, session, prompts, finishTurn } = makeManager(async () => ({
      text: "NOTES",
      commit: () => {
        commits++;
      },
    }));
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "peer one", peer);
    await finishTurn();

    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.indexOf("peer one")).toBeLessThan(prompts[1]!.indexOf("NOTES"));
    expect(commits).toBe(1);
  });

  it("does not take thread notes ahead of an operator message", async () => {
    let asked = 0;
    const { manager, session, prompts, finishTurn } = makeManager(async () => {
      asked++;
      return null;
    });
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "op1");
    await finishTurn();

    expect(prompts[1]).toBe("op1");
    expect(asked).toBe(0);
  });

  it("does not deliver a message popped back out of the queue", async () => {
    const { manager, session, prompts, finishTurn } = makeManager();
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "peer one", peer);
    await manager.sendMessage(session, "peer popped", peer);
    expect(manager.popQueuedMessage(session.id)).toBe("peer popped");
    await finishTurn();

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe("peer one");
  });

  it("still delivers messages when no thread notes are available", async () => {
    const { manager, session, prompts, finishTurn } = makeManager(async () => null);
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "peer one", peer);
    await finishTurn();

    expect(prompts[1]).toBe("peer one");
  });

  it("queues a message that arrives while thread notes are being collected", async () => {
    let release: (() => void) | undefined;
    const { manager, session, prompts, finishTurn } = makeManager(
      () =>
        new Promise((resolve) => {
          release = () => resolve(null);
        }),
    );
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "peer one", peer);
    await finishTurn();
    const late = await manager.sendMessage(session, "late operator message");
    expect(late.queued).toBe(true);
    release!();
    await new Promise((r) => setTimeout(r, 40));

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe("peer one");
  });

  async function makeDaemon() {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-merge-daemon-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const { daemon, turns } = await startDaemon(hq2Home);
    const session = await daemon.createSession({
      name: "miles",
      harness: "claude",
      cwd: hq2Home,
      prompt: "long run",
    });
    await new Promise((r) => setTimeout(r, 30));
    const current = () => daemon.getSnapshot().sessions.find((s) => s.id === session.id)!;
    return { hq2Home, daemon, session, current, ...turns };
  }

  async function startDaemon(hq2Home: string, options?: { listenSocket?: boolean; spawnProcess?: SpawnProcessFn }) {
    const fakeTmux = {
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
    } as unknown as TmuxController;
    const turns = manualTurns();
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: fakeTmux,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      wakeupFlushDelayMs: 10,
      spawnProtocolProcess: options?.spawnProcess ?? turns.spawnProcess,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));
    await daemon.start({ listenSocket: options?.listenSocket ?? false });
    return { daemon, turns };
  }

  it("withdraws a persisted unanswered permission when its process was lost on restart", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-acp-restart-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const { daemon } = await startDaemon(hq2Home);
    const session = makeSession({ harness: "agy", status: "completed" });
    const historyPath = join(hq2Home, "streams", session.id + ".items.jsonl");
    writeFileSync(historyPath, JSON.stringify({
      id: "perm-1", kind: "permission", toolName: "Read scratch", summary: "Read scratch",
      status: "pending", timestamp: session.createdAt,
    }) + "\n");
    const snap = daemon.protocolManager.getTranscript(session);
    expect(snap.pendingInteraction).toBeNull();
    expect(snap.items).toMatchObject([{ status: "withdrawn" }]);
    expect(JSON.parse(readFileSync(historyPath, "utf8")).status).toBe("withdrawn");
  });

  it("numbers adopted harness transcripts past their highest id and keeps the newest copy of a repeated id", () => {
    // A harness transcript is numbered from 1 over its whole length; the window keeps only its tail.
    const transcript = Array.from({ length: 500 }, (_, i) => ({ id: `u-${i + 1}`, kind: "user" as const, text: `m${i}` }));
    expect(nextItemSeqAfter(transcript.slice(-240))).toBe(500);
    expect(nextItemSeqAfter([])).toBe(0);
    let seq = 500;
    const window = [
      { id: "u-7", kind: "user" as const, text: "old" },
      { id: "n-8", kind: "notice" as const, text: "n" },
      { id: "u-7", kind: "user" as const, text: "new" },
    ];
    expect(dedupeItemIds(window, (prefix) => `${prefix}-${++seq}`)).toBe(true);
    expect(window.map((i) => i.id)).toEqual(["u-501", "n-8", "u-7"]);
    expect(dedupeItemIds(window, (prefix) => `${prefix}-${++seq}`)).toBe(false);
  });

  it("does not reissue an id after native history replaced the stream and the daemon restarted", () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-stream-native-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const session = makeSession({ harness: "agy", status: "completed", harnessSessionId: "native-1" });
    const native = Array.from({ length: 240 }, (_, i) => ({ id: `a-${i + 1}`, kind: "assistant" as const, text: `row ${i}` }));
    const boot = () => {
      const manager = makeProtocolManager(hq2Home, (() => { throw new Error("no spawn"); }) as unknown as SpawnProcessFn, new AgyHarnessAdapter());
      (manager as unknown as { diskReader: unknown }).diskReader = { readForSession: () => ({ items: native }) };
      return manager;
    };
    const historyPath = join(hq2Home, "streams", session.id + ".items.jsonl");
    const lastId = () => readFileSync(historyPath, "utf8").trim().split("\n").map((l) => JSON.parse(l).id as string).at(-1)!;
    const first = boot();
    expect(first.syncFromDisk(session)).toBe(true);
    first.appendNotice(session.id, "one");
    const issued = lastId();
    expect(issued).toBe("n-241");
    // Returning from the native terminal replaces the stream with native rows, dropping n-241.
    expect(first.syncFromDisk(session)).toBe(true);
    const second = boot();
    second.appendNotice(session.id, "two");
    expect(lastId()).not.toBe(issued);
    expect(Number(lastId().split("-")[1])).toBeGreaterThan(241);

    // If the mark cannot be written, the stream on disk keeps the higher ids instead of being replaced.
    const markPath = historyPath + ".seq";
    rmSync(markPath, { force: true });
    mkdirSync(markPath);
    const before = readFileSync(historyPath, "utf8");
    const third = boot();
    third.getTranscript(session);
    expect(third.syncFromDisk(session)).toBe(true);
    expect(readFileSync(historyPath, "utf8")).toBe(before);
  });

  it("never reissues a stream item id after restarts of a capped 240-item stream, and repairs legacy duplicates", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-stream-ids-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const session = makeSession({ harness: "agy", status: "completed" });
    const historyPath = join(hq2Home, "streams", session.id + ".items.jsonl");
    // A capped window written by an older daemon: ids up to t-480, then a restart reissued u-241 and t-242.
    const legacy = [
      ...Array.from({ length: 236 }, (_, i) => ({ id: `t-${245 + i}`, kind: "notice", text: `old ${i}`, timestamp: `2026-12-10T00:00:${String(i % 60).padStart(2, "0")}Z` })),
      { id: "u-241", kind: "user", text: "first", timestamp: "2026-12-14T00:00:00Z" },
      { id: "t-242", kind: "notice", text: "reply", timestamp: "2026-12-14T00:00:01Z" },
      { id: "u-241", kind: "user", text: "second", timestamp: "2026-12-21T00:00:00Z" },
      { id: "t-242", kind: "notice", text: "reply 2", timestamp: "2026-12-21T00:00:01Z" },
    ];
    expect(legacy).toHaveLength(240);
    const writeLegacy = (home: string) => {
      mkdirSync(join(home, "streams"), { recursive: true });
      writeFileSync(join(home, "streams", session.id + ".items.jsonl"), legacy.map((it) => JSON.stringify(it)).join("\n") + "\n");
    };
    const ids = () => readFileSync(historyPath, "utf8").trim().split("\n").map((line) => JSON.parse(line).id as string);
    const seen = new Set<string>();

    for (let boot = 0; boot < 3; boot++) {
      const { daemon } = await startDaemon(hq2Home);
      if (boot === 0) writeLegacy(hq2Home);
      const snap = daemon.protocolManager.getTranscript(session, 240);
      const loaded = snap.items.map((i) => i.id);
      expect(new Set(loaded).size).toBe(loaded.length);
      if (boot === 0) {
        // The newest copy keeps its id; the earlier one gets a fresh one past the highest id on disk.
        expect(snap.items.find((i) => i.kind === "user" && i.text === "second")?.id).toBe("u-241");
        expect(snap.items.find((i) => i.kind === "user" && i.text === "first")?.id).not.toBe("u-241");
        expect(new Set(ids()).size).toBe(240);
      }
      for (const id of ids()) seen.add(id);
      daemon.protocolManager.appendNotice(session.id, `boot ${boot}`);
      const fresh = ids().at(-1)!;
      expect(seen.has(fresh)).toBe(false);
      expect(Number(fresh.split("-").at(-1))).toBeGreaterThan(480);
      seen.add(fresh);
      await daemon.shutdown({ stopSessions: true });
    }
  });

  it("keeps ACP controls actionable across queue broadcasts and a foreground result until the transport closes", async () => {
    const hq2Home = mkdtempSync(join("/tmp", "hq2-acp-controls-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const proc = new FakeChildProcess(true);
    let promptId: number | undefined;
    proc.on("stdin-line", (line: string) => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        proc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "scratch" } });
      } else if (msg.method === "session/prompt") {
        promptId = msg.id;
      }
    });
    const { daemon } = await startDaemon(hq2Home, {
      listenSocket: true,
      spawnProcess: () => proc as unknown as ChildProcess,
    });
    const client = new Hq2Client({ hq2Home, autoStart: false });
    cleanups.push(() => client.close());
    await client.connect();
    const updates: AgentSession[] = [];
    client.onEvent(event => {
      if (event.type === "session.updated") updates.push(event.session);
    });
    const session = await daemon.createSession({ name: "scratch", harness: "agy", cwd: hq2Home, prompt: "Inspect scratch" });
    await vi.waitFor(() => expect(promptId).toBeDefined());
    const current = () => daemon.getSnapshot().sessions.find(s => s.id === session.id)!;
    for (const id of ["req-A", "req-B"]) {
      proc.emitStdout({
        jsonrpc: "2.0", id, method: "session/request_permission",
        params: {
          sessionId: "scratch", toolCall: { toolCallId: id, title: "Read scratch" },
          options: [{ optionId: "read-once", name: "Allow read", kind: "allow_once" }],
        },
      });
    }
    const ids = current().pendingInteractions!.map(interaction => interaction.id);
    expect(ids).toHaveLength(2);
    await daemon.sendInputToSession(session.id, "queued work", { textOnly: true });
    await vi.waitFor(() => expect(updates.find(s => s.id === session.id && s.queuedMessagesCount === 1))
      .toMatchObject({ pendingInteractions: ids.map(id => ({ id })) }));
    proc.emitStdout({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(daemon.protocolManager.getTranscript(session).turnStartedAt).toBeUndefined());
    client.close();
    const restored = (await client.snapshot()).sessions.find(s => s.id === session.id);
    expect(restored).toMatchObject({
      status: "waiting_for_input", pendingInteractions: ids.map(id => ({ id })),
    });
    expect(await client.call("session.respondInteraction", {
      sessionId: session.id, interactionId: ids[1], optionId: "read-once",
    })).toEqual({ ok: true });
    expect(proc.writtenLines.map(line => JSON.parse(line))).toContainEqual({
      jsonrpc: "2.0", id: "req-B", result: { outcome: { outcome: "selected", optionId: "read-once" } },
    });
    expect(daemon.protocolManager.popQueuedMessage(session.id)).toBe("queued work");
    proc.finish();
    expect(current().pendingInteraction).toBeFalsy();
    expect(current().status).toBe("completed");
    expect((await daemon.getSessionTranscript(session.id)).items.filter(i => i.kind === "permission"))
      .toMatchObject([{ status: "withdrawn" }, { status: "approved" }]);
  });

  it.each(["before", "after"] as const)(
    "keeps a background Claude request arriving %s the foreground result actionable",
    async (order) => {
      const { daemon, session, current, children } = await makeDaemon();
      const proc = children[0]!;
      await daemon.sendInputToSession(session.id, "queued work", { textOnly: true });
      const request = {
        type: "control_request",
        request_id: "background",
        request: {
          subtype: "can_use_tool", agent_id: "worker", tool_name: "Write",
          input: { file_path: "scratch.txt" },
        },
      };
      const result = { type: "result", subtype: "success", terminal_reason: "completed", result: "done" };
      // Both orders occur on a persistent stream, including in a single stdout read.
      const frames = order === "before" ? [request, result] : [result, request];
      proc.stdout.write(frames.map(f => JSON.stringify(f) + "\n").join(""));
      await daemon.protocolManager.drainQueue(session.id);
      expect(current()).toMatchObject({
        status: "waiting_for_input", pendingInteraction: { id: "background" },
      });
      expect(await daemon.protocolManager.steerTurn(session, "late follow-up"))
        .toEqual({ steered: false, queued: true });
      expect((await daemon.getSessionTranscript(session.id)).queuedMessages)
        .toEqual(["queued work", "late follow-up"]);
      expect(proc.writtenLines).toHaveLength(1);
      expect(await daemon.handleRpcRequest("session.respondInteraction", {
        sessionId: session.id, interactionId: "background", decision: "allow",
      })).toEqual({ ok: true });
      await vi.waitFor(() => expect(proc.writtenLines).toHaveLength(3));
      expect(proc.writtenLines.map(line => JSON.parse(line))).toMatchObject([
        { type: "user" },
        { type: "control_response", response: { request_id: "background", response: { behavior: "allow" } } },
        { type: "user", message: { content: "queued work" } },
      ]);
      expect((await daemon.getSessionTranscript(session.id)).items.filter(i => i.kind === "permission"))
        .toMatchObject([{ status: "approved" }]);
    },
  );

  it("rechecks background approvals that arrive while gathering notes for a queued turn", async () => {
    let release!: () => void;
    const gathering = new Promise<void>(resolve => { release = resolve; });
    const { manager, session, children, prompts, finishTurn } = makeManager(async () => {
      await gathering;
      return null;
    });
    await manager.sendMessage(session, "foreground");
    await manager.sendMessage(session, "queued", peer);
    await finishTurn();
    expect(manager.isDraining(session.id)).toBe(true);
    const proc = children[0]!;
    proc.emitStdout({
      type: "control_request", request_id: "bg",
      request: { subtype: "can_use_tool", agent_id: "worker", tool_name: "Write", input: {} },
    });
    release();
    await vi.waitFor(() => expect(manager.isDraining(session.id)).toBe(false));
    expect((await manager.sendMessage(session, "also queued", { steerIfBusy: true })).queued).toBe(true);
    expect(prompts).toEqual(["foreground"]);
    proc.emitStdout({ type: "control_cancel_request", request_id: "other" });
    await manager.drainQueue(session.id);
    expect(prompts).toEqual(["foreground"]);
    proc.emitStdout({ type: "control_cancel_request", request_id: "bg" });
    await vi.waitFor(() => expect(prompts).toEqual(["foreground", "queued"]));
    expect(manager.respondInteraction(session.id, { interactionId: "bg", decision: "allow" })).toBe(false);
    expect(manager.getTranscript(session).queuedMessages).toEqual(["also queued"]);
  });

  it("steers the next Claude turn when an interrupted request receives only the final result", async () => {
    const { daemon, session, children } = await makeDaemon();
    const proc = children[0]!;
    proc.emitStdout({
      type: "control_request",
      request_id: "old-turn",
      request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "example.txt" } },
    });
    expect(await daemon.protocolManager.interruptTurn(session.id)).toBe(true);
    proc.emitStdout({
      type: "result", subtype: "error_during_execution", is_error: true,
      terminal_reason: "aborted_tools", stop_reason: "tool_use",
    });
    expect(await daemon.respondSessionInteraction({
      sessionId: session.id, interactionId: "old-turn", decision: "allow",
    })).toEqual({ ok: false });
    await daemon.sendInputToSession(session.id, "next task", { textOnly: true });
    expect(await daemon.protocolManager.tryNativeSteer(session, "one correction")).toBe(true);
    expect((await daemon.getSessionTranscript(session.id)).items.filter(i => i.kind === "permission").map(i => i.status))
      .toEqual(["withdrawn"]);
    expect(proc.writtenLines.map(line => JSON.parse(line)).filter(f => f.request?.subtype === "interrupt")).toHaveLength(1);
    expect(children).toHaveLength(1);
  });

  it("withdraws only the named Claude request while the same turn owns queued work", async () => {
    const { daemon, session, current, children, prompts, finishTurn } = await makeDaemon();
    const proc = children[0]!;
    const snapshot = () => daemon.getSessionTranscript(session.id);
    const withdraw = (id?: string) =>
      proc.emitStdout({ type: "control_cancel_request", request_id: id });
    const answer = (id: string) =>
      daemon.respondSessionInteraction({ sessionId: session.id, interactionId: id, decision: "allow" });
    for (const id of ["first", "second", "third"]) {
      proc.emitStdout({
        type: "control_request",
        request_id: id,
        request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: id } },
      });
    }
    await daemon.sendInputToSession(session.id, "next turn", peer);
    const started = (await snapshot()).turnStartedAt;
    withdraw();
    withdraw("unknown");
    expect(current().pendingInteractions?.map(i => i.id)).toEqual(["first", "second", "third"]);
    withdraw("third");
    expect(current().pendingInteractions?.map(i => i.id)).toEqual(["first", "second"]);
    expect(current().statusDetail).toBe("Write: first");
    withdraw("second");
    withdraw("second");
    expect(await answer("second")).toEqual({ ok: false });
    expect(current()).toMatchObject({
      status: "waiting_for_input", statusDetail: "Write: first", pendingInteraction: { id: "first" },
    });
    expect((await snapshot()).pendingInteractions?.map(i => i.id)).toEqual(["first"]);
    expect((await snapshot()).items.filter(i => i.kind === "permission").map(i => i.status))
      .toEqual(["pending", "withdrawn", "withdrawn"]);

    withdraw("first");
    expect(await answer("first")).toEqual({ ok: false });
    expect(current().status).toBe("working");
    expect(await snapshot()).toMatchObject({
      turnStartedAt: started, pendingInteraction: null, queuedMessages: ["next turn"],
    });
    expect((await snapshot()).items.filter(i => i.kind === "permission").map(i => i.status))
      .toEqual(["withdrawn", "withdrawn", "withdrawn"]);
    expect(proc.writtenLines.map(line => JSON.parse(line).type)).toEqual(["user"]);
    // Claude's own driver also blocks steering as long as it holds a pending control.
    expect(await daemon.protocolManager.tryNativeSteer(session, "continue")).toBe(true);
    expect(prompts).toEqual(["long run", "continue"]);
    await finishTurn();
    expect(prompts).toEqual(["long run", "continue", "next turn"]);
    expect(children).toHaveLength(1);
  });

  const boardWakeup = (id: string, threadId: string) => ({
    id,
    threadId,
    channel: "hq/demo",
    reason: "mention" as const,
    summary: "ping",
    author: "keith",
    receivedAt: new Date().toISOString(),
  });

  it("delivers thread notes alone when the queue is empty", async () => {
    const { daemon, session, current, prompts, finishTurn } = await makeDaemon();
    await daemon.sendWakeupToSession(session.id, boardWakeup("w1", "th-1"));
    await daemon.sendWakeupToSession(session.id, boardWakeup("w2", "th-2"));
    expect(current().queuedWakeups).toHaveLength(2);
    await finishTurn();

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("th-1");
    expect(prompts[1]).toContain("th-2");
    expect(current().queuedWakeups).toEqual([]);
  });

  it("delivers held wakeups with the merged turn instead of waiting for an idle session", async () => {
    const { daemon, session, current, prompts, finishTurn } = await makeDaemon();
    await daemon.sendWakeupToSession(session.id, boardWakeup("w1", "th-1"));
    await daemon.sendInputToSession(session.id, "Message from team/keith (@team-keith):\nfirst", peer);
    await daemon.sendWakeupToSession(session.id, boardWakeup("w2", "th-2"));
    await daemon.sendInputToSession(session.id, "Message from team/keith (@team-keith):\nsecond", peer);
    await finishTurn();

    expect(prompts).toHaveLength(2);
    const merged = prompts[1]!;
    expect(merged.indexOf("first")).toBeLessThan(merged.indexOf("second"));
    expect(merged.indexOf("second")).toBeLessThan(merged.indexOf("th-1"));
    expect(merged).toContain("th-2");
    expect(current().queuedWakeups).toEqual([]);
    expect(await daemon.flushQueuedWakeups(session.id)).toBe(false);

    await finishTurn();
    await new Promise((r) => setTimeout(r, 40));
    expect(prompts).toHaveLength(2);
  });

  it("holds wakeups behind an operator message until it has run", async () => {
    const { daemon, session, current, prompts, finishTurn } = await makeDaemon();
    await daemon.sendInputToSession(session.id, "operator task");
    await daemon.sendWakeupToSession(session.id, boardWakeup("w1", "th-1"));
    await finishTurn();

    expect(prompts[1]).toBe("operator task");
    expect(current().queuedWakeups).toHaveLength(1);
    await finishTurn();
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain("th-1");
    expect(current().queuedWakeups).toEqual([]);
  });
  it("restores queued messages after a daemon restart", async () => {
    const first = await makeDaemon();
    await first.daemon.sendInputToSession(first.session.id, "Message from a/b (@a-b):\none", peer);
    await first.daemon.sendInputToSession(first.session.id, "operator task");
    await first.daemon.sendInputToSession(first.session.id, "Message from a/b (@a-b):\ntwo", peer);
    expect(first.current().queuedMessagesCount).toBe(3);
    await first.daemon.shutdown({ stopSessions: false });

    const second = await startDaemon(first.hq2Home);
    await new Promise((r) => setTimeout(r, 60));
    const restored = second.daemon.getSnapshot().sessions.find((s) => s.id === first.session.id)!;

    // The interrupted turn is gone, so the restored queue starts draining: both agent
    // messages go out as one turn and the operator's follow-up is still queued behind it.
    expect(second.turns.prompts).toHaveLength(1);
    expect(second.turns.prompts[0]).toContain("one");
    expect(second.turns.prompts[0]).toContain("two");
    expect(second.turns.prompts[0]).not.toContain("operator task");
    expect(restored.queuedMessagesCount).toBe(1);
    expect((await second.daemon.getSessionTranscript(restored.id)).queuedMessages).toEqual([
      "operator task",
    ]);
  });

  it("drops a persisted queue for a session that is stopped", async () => {
    const first = await makeDaemon();
    await first.daemon.sendInputToSession(first.session.id, "operator task");
    await first.daemon.shutdown({ stopSessions: false });

    const statePath = join(first.hq2Home, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    expect(state.protocolQueues[first.session.id]).toHaveLength(1);
    state.protocolQueues["no-such-session"] = [{ text: "orphan" }];
    state.sessions[0].desiredState = "stopped";
    state.sessions[0].status = "stopped";
    writeFileSync(statePath, JSON.stringify(state), "utf8");

    const second = await startDaemon(first.hq2Home);
    await new Promise((r) => setTimeout(r, 40));
    expect(second.turns.prompts).toHaveLength(0);
    expect(second.daemon.getSnapshot().sessions[0]!.queuedMessagesCount ?? 0).toBe(0);
  });
  async function stoppedDaemonHome() {
    const first = await makeDaemon();
    await first.finishTurn();
    await first.daemon.shutdown({ stopSessions: false });
    return { hq2Home: first.hq2Home, sessionId: first.session.id };
  }

  it("imports a carry-over file once", async () => {
    const { hq2Home, sessionId } = await stoppedDaemonHome();
    const carryPath = join(hq2Home, "queue-carryover.json");
    writeFileSync(
      carryPath,
      JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        queues: {
          [sessionId]: [
            "Message from x/y (@x-y):\nfrom an agent",
            "plain operator follow-up",
            "Message from x/z (@x-z):\nfrom another agent",
          ],
          "no-such-session": ["orphan"],
        },
      }),
      "utf8",
    );

    const second = await startDaemon(hq2Home);
    await new Promise((r) => setTimeout(r, 60));

    expect(second.turns.prompts).toHaveLength(1);
    expect(second.turns.prompts[0]).toContain("from an agent");
    expect(second.turns.prompts[0]).toContain("from another agent");
    expect(
      (await second.daemon.getSessionTranscript(sessionId)).queuedMessages,
    ).toEqual(["plain operator follow-up"]);
    expect(existsSync(carryPath)).toBe(false);
    expect(existsSync(join(hq2Home, "queue-carryover.imported.json"))).toBe(true);
  });

  it("starts normally and keeps a malformed carry-over file", async () => {
    const { hq2Home, sessionId } = await stoppedDaemonHome();
    const carryPath = join(hq2Home, "queue-carryover.json");
    writeFileSync(carryPath, "{not json", "utf8");

    const second = await startDaemon(hq2Home);
    await new Promise((r) => setTimeout(r, 40));

    expect(second.daemon.getSnapshot().sessions.find((s) => s.id === sessionId)).toBeDefined();
    expect(second.turns.prompts).toHaveLength(0);
    expect(existsSync(carryPath)).toBe(true);
    expect(readFileSync(join(hq2Home, "hq2d.log"), "utf8")).toContain("queue-carryover.json");
  });
  it("exports a running daemon's queued messages to a carry-over file", async () => {
    const hq2Home = mkdtempSync(join("/tmp", "hq2-exp-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const { daemon } = await startDaemon(hq2Home, { listenSocket: true });
    const session = await daemon.createSession({
      name: "miles",
      harness: "claude",
      cwd: hq2Home,
      prompt: "long run",
    });
    await new Promise((r) => setTimeout(r, 30));
    await daemon.sendInputToSession(session.id, "Message from a/b (@a-b):\none", peer);
    await daemon.sendInputToSession(session.id, "operator task");

    const result = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const childEnv: NodeJS.ProcessEnv = { ...process.env, HQ2_HOME: hq2Home };
      delete childEnv.HQ2_SOCKET;
      delete childEnv.HQ2_PREVIEW;
      const child = spawn("bun", ["scripts/export-queues.ts"], {
        env: childEnv,
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      child.on("close", (code) => resolve({ code, out }));
    });

    expect(result.out).toContain("miles: exported 2 queued message(s)");
    expect(result.code).toBe(0);
    const exported = JSON.parse(readFileSync(join(hq2Home, "queue-carryover.json"), "utf8"));
    expect(exported.version).toBe(1);
    expect(exported.queues[session.id]).toEqual([
      "Message from a/b (@a-b):\none",
      "operator task",
    ]);
  });
  it("does not report the session as busy while thread notes are being collected", async () => {
    let release: (() => void) | undefined;
    const { manager, session, finishTurn } = makeManager(
      () =>
        new Promise((resolve) => {
          release = () => resolve(null);
        }),
    );
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "peer one", peer);
    await finishTurn();

    expect(manager.isBusy(session.id)).toBe(false);
    expect(manager.isDraining(session.id)).toBe(true);
    release!();
    await new Promise((r) => setTimeout(r, 40));
    expect(manager.isDraining(session.id)).toBe(false);
  });

  it("starts only one turn when the session is stopped and messaged during collection", async () => {
    let release: (() => void) | undefined;
    const { manager, session, prompts, finishTurn } = makeManager(
      () =>
        new Promise((resolve) => {
          release = () => resolve(null);
        }),
    );
    await manager.sendMessage(session, "long run");
    await manager.sendMessage(session, "peer one", peer);
    await finishTurn();
    await manager.stopSession(session.id);
    await manager.sendMessage(session, "after stop");
    release!();
    await new Promise((r) => setTimeout(r, 60));

    const afterFirst = prompts.slice(1);
    expect(afterFirst).toEqual(["peer one"]);
    await finishTurn();
    expect(prompts.slice(1)).toEqual(["peer one", "after stop"]);
  });

  it("does not deliver thread notes twice when a second drain starts during collection", async () => {
    let release: (() => void) | undefined;
    let commits = 0;
    const { manager, session, prompts, finishTurn } = makeManager(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ text: "NOTES", commit: () => void commits++ });
        }),
    );
    await manager.sendMessage(session, "long run");
    await finishTurn();
    const firstRelease = release!;
    await manager.drainQueue(session.id);
    firstRelease();
    release!();
    await new Promise((r) => setTimeout(r, 60));

    expect(prompts.slice(1)).toEqual(["NOTES"]);
    expect(commits).toBe(1);
  });

  it("finishes starting without waiting for a restored queue's turn", async () => {
    const first = await makeDaemon();
    await first.finishTurn();
    await first.daemon.shutdown({ stopSessions: false });

    const statePath = join(first.hq2Home, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.sessions[0].harness = "agy";
    state.sessions[0].status = "completed";
    state.protocolQueues = { [first.session.id]: [{ text: "queued for agy" }] };
    writeFileSync(statePath, JSON.stringify(state), "utf8");

    // An ACP agent that never answers: its turn start does not resolve.
    const started = await Promise.race([
      startDaemon(first.hq2Home).then(() => "started"),
      new Promise((r) => setTimeout(() => r("blocked"), 3_000)),
    ]);
    expect(started).toBe("started");
  });
  it("clears a stale queued-message counter when no queue was persisted", async () => {
    const { hq2Home, sessionId } = await stoppedDaemonHome();
    const statePath = join(hq2Home, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.sessions[0].queuedMessagesCount = 7;
    delete state.protocolQueues;
    writeFileSync(statePath, JSON.stringify(state), "utf8");

    const second = await startDaemon(hq2Home);
    expect(
      second.daemon.getSnapshot().sessions.find((s) => s.id === sessionId)!.queuedMessagesCount ?? 0,
    ).toBe(0);
  });

  it("drains a queue left on an idle session at the next watchdog pass", async () => {
    const { daemon, session, current, prompts, finishTurn } = await makeDaemon();
    await finishTurn();
    expect(current().status).toBe("completed");
    const manager = (daemon as unknown as { protocolManager: ProtocolSessionManager })
      .protocolManager;
    manager.restoreQueue(current(), [{ text: "left behind", source: { kind: "board" } }]);
    expect(prompts).toHaveLength(1);

    await daemon.reconcileTmuxAndRecover({ isBoot: false });
    await new Promise((r) => setTimeout(r, 40));

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe("left behind");
    expect(current().queuedMessagesCount).toBe(0);
  });
});
