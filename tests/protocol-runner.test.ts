import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyHarnessAdapter } from "../src/daemon/harnesses/agy.js";
import { ClaudeHarnessAdapter } from "../src/daemon/harnesses/claude.js";
import { CodexHarnessAdapter } from "../src/daemon/harnesses/codex.js";
import { GrokHarnessAdapter } from "../src/daemon/harnesses/grok.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { ProtocolSessionManager, type SpawnProcessFn } from "../src/daemon/protocol-runner.js";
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

describe("Protocol-first harness command builders", () => {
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
    expect(agyTurn.transport).toBe("turn-agy-stream-json");
    expect(agyTurn.argv).toEqual(
      expect.arrayContaining(["agy", "--output-format", "stream-json", "-r", "conv-123", "-p", "Check logs"]),
    );

    const codex = new CodexHarnessAdapter("/tmp/fake-home");
    const codexStart = codex.buildProtocolCommand({
      session: makeSession({ harness: "codex", cwd: "/work/repo" }),
      prompt: "Run tests",
      socketPath: "/tmp/hq2-home/hq2d.sock",
    });
    expect(codexStart.transport).toBe("turn-codex-exec-json");
    expect(codexStart.argv.slice(0, 6)).toEqual([
      "codex",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-C",
      "/work/repo",
    ]);
    expect(codexStart.argv).toContain("sandbox_workspace_write.network_access=true");
    const codexWritable = codexStart.argv.find((a) => a.startsWith("sandbox_workspace_write.writable_roots="));
    expect(codexWritable).toBeDefined();
    expect(codexWritable).toContain("/tmp/hq2-home");
    expect(codexWritable).toContain("com.vercel.cli");
    expect(codexStart.argv[codexStart.argv.length - 1]).toBe("Run tests");

    const codexResume = codex.buildProtocolCommand({
      session: makeSession({ harness: "codex", harnessSessionId: "thread-99" }),
      prompt: "Follow up",
      socketPath: "/tmp/hq2-home/hq2d.sock",
    });
    expect(codexResume.argv.slice(0, 6)).toEqual([
      "codex",
      "exec",
      "resume",
      "thread-99",
      "--json",
      "--skip-git-repo-check",
    ]);
    expect(codexResume.argv).toContain("sandbox_workspace_write.network_access=true");
    expect(codexResume.argv[codexResume.argv.length - 1]).toBe("Follow up");

    const codexBypass = codex.buildProtocolCommand({
      session: makeSession({ harness: "codex", settings: { permissions: "bypass" } }),
      prompt: "Unrestricted",
      socketPath: "/tmp/hq2-home/hq2d.sock",
    });
    expect(codexBypass.argv).not.toContain("sandbox_workspace_write.network_access=true");

    const codexReadOnly = codex.buildProtocolCommand({
      session: makeSession({ harness: "codex", settings: { permissions: "plan" } }),
      prompt: "Inspect",
      socketPath: "/tmp/hq2-home/hq2d.sock",
    });
    expect(codexReadOnly.argv).not.toContain("sandbox_workspace_write.network_access=true");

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
    expect(grokTurn.transport).toBe("turn-grok-stream-json");
    expect(grokTurn.argv).toEqual(
      expect.arrayContaining([
        "grok",
        "--output-format",
        "streaming-json",
        "-r",
        "grok-1",
        "-p",
        "Summarize diff",
      ]),
    );
  });
});

describe("ProtocolSessionManager (Paseo-style stdio engine)", () => {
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

    const codex = new CodexHarnessAdapter();
    const agy = new AgyHarnessAdapter();
    const grok = new GrokHarnessAdapter();
    const adapters = { codex, agy, grok };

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
          const adapter = adapters[session.harness as keyof typeof adapters];
          return {
            built: adapter.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" }),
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

  it("integrates protocol-first messaging, on-demand tmux step-in, and automatic handback in Hq2Daemon", async () => {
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

    const daemon = new Hq2Daemon({
      hq2Home,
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

    // 3. After user detaches (attachedClients === 0), a Board wakeup arrives ->
    //    daemon cleanly closes idle tmux TUI and delivers via protocol (ZERO tmux send-keys!)
    const wakeRes = await daemon.sendWakeupToSession(created.id, {
      id: "w1",
      threadId: "th-77",
      channel: "hq/demo",
      reason: "mention",
      summary: "please check",
      receivedAt: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(wakeRes.delivered).toBe(true);
    expect(sendTextCalls).toHaveLength(0); // NEVER used fragile tmux send-keys!
    expect(tmuxSessions.has(created.tmuxSession)).toBe(false);
    expect(daemon.getSnapshot().sessions[0]!.runtimeMode).toBe("protocol");
    expect(protocolSpawns).toHaveLength(2);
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
              : agy.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" }),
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

  it("pre-allows Assistant diagnostic commands in agy and surfaces headless permission denials instead of silent completion", async () => {
    // 1. AgyHarnessAdapter pre-allows hq2, vercel board, gh, and read-only git commands for Assistant sessions
    const agy = new AgyHarnessAdapter();
    const asstCmd = agy.buildProtocolCommand({
      session: makeSession({
        id: "asst-1",
        name: "hq2-assistant",
        kind: "assistant",
        harness: "agy",
        settings: { permissions: "auto", env: { HQ2_SESSION_KIND: "assistant" } },
      }),
      prompt: "Debug codex board access",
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

    // 2. Headless agy permission denial on stderr (even with exit code 0) surfaces an error item & sets waiting_for_input
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-proto-perm-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const spawned: FakeChildProcess[] = [];
    const statuses: Array<{ id: string; status: string; detail?: string }> = [];

    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => ({
          built: agy.buildProtocolCommand({ session, prompt, socketPath: "/tmp/hq2d.sock" }),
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
    expect(errItems1[0]!.text).toContain("auto-denied in headless mode");
    expect(errItems1[0]!.text).toContain("[Esc → t]");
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
});
