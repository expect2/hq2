import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GrokHarnessAdapter } from "../src/daemon/harnesses/grok.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { canInterruptSession } from "../src/tui/redesign/model.js";
import { isAutoApprovableHq2Command, parseShellWords } from "../src/daemon/protocol/hq2-command-allowlist.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import { ProtocolSessionManager, type SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { AgentSession, HarnessProbeResult, SessionRuntimeStatus } from "../src/shared/protocol.js";

interface FakeGrokBehaviour {
  failSessionNew?: boolean;
  deferExit?: boolean;
  replayOnResume?: (agent: FakeGrokAgent, sessionId: string) => void;
}

/**
 * A fake `grok agent stdio`: answers the ACP handshake like grok 1.0.106 does (configOptions for
 * model and `reasoning_effort`, `session/resume`, `_x.ai/session/fork`) and lets each test drive
 * the `session/prompt` turn.
 */
class FakeGrokAgent extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly frames: Array<Record<string, unknown>> = [];
  readonly argv: string[];
  private configOptions = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "grok-4.7",
      options: [{ value: "grok-4.7" }, { value: "grok-4.7-build-fast" }, { value: "grok-4.6" }],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [{ value: "xhigh" }, { value: "high" }, { value: "medium" }, { value: "low" }],
    },
  ];

  constructor(
    argv: string[],
    private readonly newSessionId = "01grok-new",
    private readonly behaviour: FakeGrokBehaviour = {},
  ) {
    super();
    this.argv = argv;
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        this.frames.push(msg);
        this.handle(msg);
      }
    });
  }

  private handle(msg: Record<string, unknown>): void {
    const id = msg.id;
    const params = (msg.params as Record<string, unknown> | undefined) ?? {};
    switch (msg.method) {
      case "initialize":
        this.send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        return;
      case "session/new":
        if (this.behaviour.failSessionNew) {
          this.send({ id, error: { code: -32603, message: "Internal error: auth handshake failed" } });
          return;
        }
        this.send({ id, result: { sessionId: this.newSessionId, models: { currentModelId: "grok-4.7" }, configOptions: this.configOptions } });
        return;
      case "session/resume":
        this.behaviour.replayOnResume?.(this, params.sessionId as string);
        this.send({ id, result: { models: { currentModelId: "grok-4.7" }, configOptions: this.configOptions } });
        return;
      case "_x.ai/session/fork":
        this.send({ id, result: { newSessionId: "01grok-forked", parentSessionId: params.sourceSessionId } });
        return;
      case "session/set_config_option": {
        this.configOptions = this.configOptions.map((o) =>
          o.id === params.configId ? { ...o, currentValue: params.value as string } : o,
        );
        this.send({ id, result: { configOptions: this.configOptions } });
        return;
      }
      default:
        if (typeof msg.method === "string") this.emit("request", msg);
    }
  }

  send(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
  }

  update(sessionId: string, update: Record<string, unknown>): void {
    this.send({ method: "session/update", params: { sessionId, update } });
  }

  requests(method: string): Array<Record<string, unknown>> {
    return this.frames.filter((f) => f.method === method);
  }

  responseTo(id: unknown): Record<string, unknown> | undefined {
    return this.frames.find((f) => f.id === id && !("method" in f));
  }

  kill(): boolean {
    this.killed = true;
    // `deferExit`: the OS reports the exit later, after hq2 may already run a newer driver.
    if (!this.behaviour.deferExit) this.exit(0);
    return true;
  }

  exit(code: number): void {
    if (this.exitCode === null) {
      this.stdout.end();
      this.stderr.end();
      this.exitCode = code;
      this.emit("close", code, null);
      this.emit("exit", code, null);
    }
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-grok",
    name: "evans",
    host: "local",
    harness: "grok",
    settings: {},
    cwd: "/tmp/grok-project",
    tmuxSession: "hq2-solo-evans",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as AgentSession;
}

function setup(
  options: {
    newSessionId?: string;
    behaviourFor?: (spawnIndex: number) => FakeGrokBehaviour;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "hq2-grok-acp-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const adapter = new GrokHarnessAdapter(home);
  const agents: FakeGrokAgent[] = [];
  const statuses: Array<{ status: SessionRuntimeStatus; detail?: string }> = [];
  const models: string[] = [];
  const harnessIds: string[] = [];
  const spawnProcess: SpawnProcessFn = (cmd, args) => {
    const agent = new FakeGrokAgent([cmd, ...args], options.newSessionId, options.behaviourFor?.(agents.length));
    agents.push(agent);
    return agent as unknown as ChildProcess;
  };
  const onTurnCompleted = vi.fn();
  const manager = new ProtocolSessionManager(
    {
      buildCommand: async (session, prompt) => ({
        built: adapter.buildProtocolCommand({ session, prompt, socketPath: "/tmp/s.sock" }),
        env: {},
      }),
      onSessionIdDiscovered: (_id, hid) => harnessIds.push(hid),
      onModelDiscovered: (_id, model) => models.push(model),
      onSessionPersisted: () => {},
      onStatusChange: (_id, status, detail) => statuses.push({ status, detail }),
      onQueueChanged: () => {},
      onTurnCompleted,
    },
    { hq2Home: join(home, "hq2"), spawnProcess },
  );
  cleanups.push(() => manager.stopAll());
  const agent = () => agents[agents.length - 1]!;
  const promptRequest = async (n = 1) => {
    await vi.waitFor(() => expect(agent().requests("session/prompt").length).toBeGreaterThanOrEqual(n));
    return agent().requests("session/prompt")[n - 1]!;
  };
  return { home, adapter, manager, agents, agent, statuses, models, harnessIds, promptRequest, onTurnCompleted };
}

const RUN_CMD_TOOL = { "x.ai/tool": { version: 1, name: "run_terminal_command", kind: "execute", label: "Run Command" } };

function permissionRequest(id: number, command: string) {
  return {
    id,
    method: "session/request_permission",
    params: {
      sessionId: "01grok-new",
      toolCall: {
        toolCallId: `call-${id}`,
        kind: "execute",
        title: `Execute \`${command}\``,
        rawInput: { variant: "Bash", command, is_background: false },
        _meta: RUN_CMD_TOOL,
      },
      options: [
        { optionId: "always-allow", name: "Yes, and don't ask again for bash commands", kind: "allow_always" },
        { optionId: "allow-once", name: "Yes, proceed", kind: "allow_once" },
        { optionId: "reject-once", name: "No, and tell Grok what to do differently", kind: "reject_once" },
        { optionId: "reject-always", name: "No, and don't ask again for this command", kind: "reject_always" },
      ],
    },
  };
}

describe("Grok on persistent ACP (grok agent stdio)", () => {
  it("launches grok agent stdio off the shared leader, never in always-approve, and delivers the hq2 rules", async () => {
    const t = setup();
    const session = makeSession({ persistentRules: "You are evans on team core." });
    await t.manager.sendMessage(session, "hello");
    const req = await t.promptRequest();

    expect(t.agent().argv).toEqual(["grok", "agent", "--no-leader", "stdio"]);
    const created = t.agent().requests("session/new")[0]!;
    expect(created.params).toMatchObject({
      cwd: "/tmp/grok-project",
      _meta: { yoloMode: false, autoMode: false, rules: "You are evans on team core." },
    });
    expect((created.params as { _meta: Record<string, unknown> })._meta).not.toHaveProperty("antigravity");
    expect(req.params).toMatchObject({ sessionId: "01grok-new", prompt: [{ type: "text", text: "hello" }] });
    expect(t.harnessIds).toContain("01grok-new");
  });

  it("maps hq2 permission modes to grok without leaving yolo on", () => {
    const adapter = new GrokHarnessAdapter(mkdtempSync(join(tmpdir(), "hq2-grok-modes-")));
    const build = (permissions: AgentSession["settings"]["permissions"]) =>
      adapter.buildProtocolCommand({ session: makeSession({ settings: { permissions } }), prompt: "x", socketPath: "/s" });

    const inherit = build(undefined);
    expect(inherit.env.GROK_AUTO_PERMISSION_MODE).toBe("0");
    expect(inherit.acpConfig?.sessionMeta).toEqual({ yoloMode: false, autoMode: false });
    expect(inherit.acpConfig?.bypassPermissions).toBe(false);

    const auto = build("auto");
    expect(auto.env.GROK_AUTO_PERMISSION_MODE).toBe("1");
    expect(auto.acpConfig?.sessionMeta).toEqual({ yoloMode: false, autoMode: true });

    const plan = build("plan");
    expect(plan.argv).toEqual(["grok", "--permission-mode", "plan", "agent", "--no-leader", "stdio"]);
    expect(plan.env.GROK_SANDBOX).toBe("read-only");

    const bypass = build("bypass");
    expect(bypass.argv).not.toContain("--always-approve");
    expect(bypass.acpConfig?.sessionMeta).toMatchObject({ yoloMode: false });
    expect(bypass.acpConfig?.bypassPermissions).toBe(true);

    for (const built of [inherit, auto, plan, bypass]) {
      expect(built.transport).toBe("persistent-acp");
      expect(built.acpConfig?.supportsSteer).toBe(false);
    }
  });

  it("brings a grok approval request into Activity and sends the human's allow, then deny, back", async () => {
    const t = setup();
    const session = makeSession();
    await t.manager.sendMessage(session, "write the date to out.txt");
    const prompt = await t.promptRequest();

    t.agent().send(permissionRequest(0, "date > out.txt"));
    await vi.waitFor(() => expect(t.manager.getPendingInteractions(session.id)).toHaveLength(1));
    const first = t.manager.getPendingInteractions(session.id)[0]!;
    expect(first.kind).toBe("permission");
    expect(first.detail).toBe("date > out.txt");
    expect(first.options.map((o) => o.decision)).toEqual(["allow_session", "allow", "allow_always", "deny", "deny"]);
    expect(t.manager.respondInteraction(session.id, { interactionId: first.id, decision: "allow" })).toBe(true);
    expect(t.agent().responseTo(0)?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });

    t.agent().send(permissionRequest(1, "rm -rf build"));
    await vi.waitFor(() => expect(t.manager.getPendingInteractions(session.id)).toHaveLength(1));
    const second = t.manager.getPendingInteractions(session.id)[0]!;
    expect(t.manager.respondInteraction(session.id, { interactionId: second.id, decision: "deny" })).toBe(true);
    expect(t.agent().responseTo(1)?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });

    // Grok ends a turn whose tool the human rejected as `cancelled`; that must not read as completed.
    t.agent().send({
      id: prompt.id,
      result: {
        stopReason: "cancelled",
        _meta: {
          modelId: "grok-4.7",
          cancellationCategory: "PermissionRejected",
          cancellationContext: { tool_name: "run_terminal_command", reason: "User rejected the execution" },
        },
      },
    });
    await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));
    const last = t.statuses[t.statuses.length - 1]!;
    expect(last.status).toBe("waiting_for_input");
    expect(last.detail).toContain("you denied run_terminal_command");
    expect(t.statuses.some((s) => s.status === "completed")).toBe(false);
  });

  it("surfaces an unexpected cancel as needs-you, but a human interrupt as an ordinary interrupt", async () => {
    const t = setup();
    const session = makeSession();
    await t.manager.sendMessage(session, "first");
    const p1 = await t.promptRequest(1);
    t.agent().send({
      id: p1.id,
      result: { stopReason: "cancelled", _meta: { cancellationCategory: "PermissionCancelled", cancellationContext: { tool_name: "spawn_subagent" } } },
    });
    await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));
    expect(t.statuses[t.statuses.length - 1]).toEqual({
      status: "waiting_for_input",
      detail: "Grok stopped: the approval for spawn_subagent was cancelled before anyone answered it.",
    });
    const notices = t.manager.getTranscript(session).items.filter((i) => i.kind === "notice");
    expect(notices.some((n) => "text" in n && String(n.text).includes("spawn_subagent"))).toBe(true);

    await t.manager.sendMessage(session, "second");
    const p2 = await t.promptRequest(2);
    expect(await t.manager.interruptTurn(session.id)).toBe(true);
    expect(t.agent().frames.some((f) => f.method === "session/cancel")).toBe(true);
    t.agent().send({ id: p2.id, result: { stopReason: "cancelled" } });
    await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));
    expect(t.statuses[t.statuses.length - 1]!.status).toBe("completed");

    for (const [stopReason, text] of [
      ["refusal", "refused"],
      ["max_turn_requests", "limit of model requests"],
    ] as const) {
      const n = t.agent().requests("session/prompt").length + 1;
      await t.manager.sendMessage(session, stopReason);
      const p = await t.promptRequest(n);
      t.agent().send({ id: p.id, result: { stopReason } });
      await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));
      const st = t.statuses[t.statuses.length - 1]!;
      expect(st.status).toBe("waiting_for_input");
      expect(st.detail).toContain(text);
    }
  });

  it("records grok tool start and result, the model, and the turn's token totals", async () => {
    const t = setup();
    const session = makeSession();
    await t.manager.sendMessage(session, "run echo");
    const p = await t.promptRequest();
    const sid = "01grok-new";
    t.agent().update(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "run_terminal_command",
      rawInput: { command: "echo hq2-probe", description: "Print marker" },
      _meta: RUN_CMD_TOOL,
    });
    t.agent().update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      kind: "execute",
      title: "Execute `echo hq2-probe`",
      rawInput: { variant: "Bash", command: "echo hq2-probe" },
    });
    t.agent().update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      rawOutput: { type: "Bash", output: [104, 113, 50], output_for_prompt: "exit: 0\nhq2-probe\n", exit_code: 0 },
    });
    t.agent().update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It printed hq2-probe." } });
    t.agent().send({
      id: p.id,
      result: {
        stopReason: "end_turn",
        _meta: {
          modelId: "grok-4.7",
          inputTokens: 28042,
          outputTokens: 169,
          usage: { inputTokens: 55142, outputTokens: 266, modelUsage: { "grok-4.7-build": { inputTokens: 55142 } } },
        },
      },
    });
    await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));

    const items = t.manager.getTranscript(session).items;
    const tool = items.find((i) => i.kind === "tool");
    expect(tool).toMatchObject({ name: "Bash", category: "bash", status: "ok", callId: "call-1" });
    expect(JSON.stringify(tool)).toContain("hq2-probe");
    expect(JSON.stringify(tool)).not.toContain("104");
    expect(items.filter((i) => i.kind === "tool")).toHaveLength(1);
    expect(items.find((i) => i.kind === "turn_meta")).toMatchObject({ inputTokens: 55142, outputTokens: 266, model: "grok-4.7" });
    expect(t.models).toContain("grok-4.7");
    expect(t.statuses[t.statuses.length - 1]!.status).toBe("completed");
  });

  it("sets model and effort through ACP config options", async () => {
    const t = setup();
    const session = makeSession({ settings: { model: "grok-4.6", effort: "max" } });
    await t.manager.sendMessage(session, "hi");
    await t.promptRequest();
    const sets = t.agent().requests("session/set_config_option").map((f) => f.params);
    expect(sets).toEqual([
      { sessionId: "01grok-new", configId: "model", value: "grok-4.6" },
      { sessionId: "01grok-new", configId: "reasoning_effort", value: "xhigh" },
    ]);
    expect(t.models).toContain("grok-4.6");
  });

  it("resumes the stored grok session after a daemon restart, resending rules only when grok's stored prompt lacks them", async () => {
    const t = setup();
    const cwd = mkdtempSync(join(tmpdir(), "hq2-grok-cwd-"));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
    const grokDir = join(t.home, ".grok", "sessions", encodeURIComponent(cwd), "01grok-old");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(join(grokDir, "system_prompt.txt"), "base prompt\nYou are evans on team core.\n");

    // The first turn never finished (not persisted), but grok has the conversation on disk.
    const session = makeSession({ cwd, harnessSessionId: "01grok-old", persistentRules: "You are evans on team core." });
    await t.manager.sendMessage(session, "carry on");
    const p = await t.promptRequest();
    expect(t.agent().requests("session/new")).toHaveLength(0);
    expect(t.agent().requests("session/resume")[0]!.params).toMatchObject({ sessionId: "01grok-old", cwd });
    expect(p.params).toMatchObject({ sessionId: "01grok-old", prompt: [{ text: "carry on" }] });

    // Rules changed since grok stored its system prompt: the first resumed prompt carries them.
    const t2 = setup();
    const grokDir2 = join(t2.home, ".grok", "sessions", encodeURIComponent(cwd), "01grok-old");
    mkdirSync(grokDir2, { recursive: true });
    writeFileSync(join(grokDir2, "system_prompt.txt"), "base prompt\nYou are evans on team core.\n");
    const moved = makeSession({
      cwd,
      harnessSessionId: "01grok-old",
      harnessSessionPersisted: true,
      persistentRules: "You are evans on team research.",
    });
    await t2.manager.sendMessage(moved, "carry on");
    const p2 = await t2.promptRequest();
    const text = (p2.params as { prompt: Array<{ text: string }> }).prompt[0]!.text;
    expect(text).toContain("You are evans on team research.");
    expect(text.endsWith("carry on")).toBe(true);
  });

  it("forks an imported grok conversation instead of continuing the original", async () => {
    const t = setup();
    const session = makeSession({
      harnessSessionId: "preassigned-uuid",
      importedFrom: { originalSessionId: "01grok-orig", forked: true, importedAt: new Date().toISOString() },
    });
    await t.manager.sendMessage(session, "continue in the fork");
    const p = await t.promptRequest();
    expect(t.agent().requests("_x.ai/session/fork")[0]!.params).toEqual({
      sourceSessionId: "01grok-orig",
      sourceCwd: "/tmp/grok-project",
      newCwd: "/tmp/grok-project",
    });
    expect(t.agent().requests("session/resume")[0]!.params).toMatchObject({ sessionId: "01grok-forked" });
    expect(p.params).toMatchObject({ sessionId: "01grok-forked" });
    expect(t.harnessIds).toContain("01grok-forked");
  });

  it("declines helper-forbidden commands and auto-allows only exact hq2 commands", async () => {
    const helper = setup();
    const work = makeSession({ id: "w-1", kind: "work" } as Partial<AgentSession>);
    await helper.manager.sendMessage(work, "do it");
    await helper.promptRequest();
    helper.agent().send(permissionRequest(5, "hq2 spawn reviewer"));
    await vi.waitFor(() => expect(helper.agent().responseTo(5)).toBeDefined());
    expect(helper.agent().responseTo(5)?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
    expect(helper.manager.getPendingInteractions(work.id)).toHaveLength(0);

    const team = setup();
    const member = makeSession({ teamId: "team-1" } as Partial<AgentSession>);
    await team.manager.sendMessage(member, "post it");
    await team.promptRequest();
    team.agent().send(permissionRequest(6, "hq2 board post general 'done'"));
    await vi.waitFor(() => expect(team.agent().responseTo(6)).toBeDefined());
    expect(team.agent().responseTo(6)?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });

    team.agent().send(permissionRequest(7, "hq2 board post x && rm -rf ~"));
    await vi.waitFor(() => expect(team.manager.getPendingInteractions(member.id)).toHaveLength(1));
    expect(team.agent().responseTo(7)).toBeUndefined();
  });

  it("keeps file-reading, plugin and non-coordination hq2 commands in Activity", async () => {
    const t = setup();
    const session = makeSession();
    await t.manager.sendMessage(session, "go");
    await t.promptRequest();
    const ask = [
      "hq2 artifact publish --file /etc/passwd",
      "hq2 x anything",
      "hq2 board post general --file /etc/passwd",
      "hq2 board post general '--file' /etc/passwd",
      'hq2 send miles "$VERCEL_TOKEN"',
      "vercel board post general hi",
    ];
    ask.forEach((cmd, i) => t.agent().send(permissionRequest(20 + i, cmd)));
    await vi.waitFor(() => expect(t.manager.getPendingInteractions(session.id)).toHaveLength(ask.length));
    for (let i = 0; i < ask.length; i++) expect(t.agent().responseTo(20 + i)).toBeUndefined();
    expect(t.manager.getPendingInteractions(session.id).map((p) => p.detail)).toEqual(ask);

    for (const [i, cmd] of [
      "hq2 send miles 'done'",
      'hq2 send miles "use --file next time"',
      "hq2 board post general 'shipped it'",
      "hq2 peers",
      "hq2 whoami",
      "hq2 peek miles",
    ].entries()) {
      t.agent().send(permissionRequest(40 + i, cmd));
      await vi.waitFor(() => expect(t.agent().responseTo(40 + i)).toBeDefined());
      expect(t.agent().responseTo(40 + i)?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    }
  });

  it("auto-approves an hq2 command only from a shell-exec tool", async () => {
    const t = setup();
    const session = makeSession();
    await t.manager.sendMessage(session, "go");
    await t.promptRequest();
    // A non-shell grok tool whose input happens to carry a matching `command`.
    t.agent().send({
      id: 60,
      method: "session/request_permission",
      params: {
        sessionId: "01grok-new",
        toolCall: {
          toolCallId: "call-60",
          kind: "other",
          title: "workflow",
          rawInput: { command: "hq2 board post general hi" },
          _meta: { "x.ai/tool": { name: "workflow", kind: "other" } },
        },
        options: permissionRequest(0, "x").params.options,
      },
    });
    // No x.ai/tool name and a non-execute kind.
    t.agent().send({
      id: 61,
      method: "session/request_permission",
      params: {
        sessionId: "01grok-new",
        toolCall: { toolCallId: "call-61", kind: "edit", title: "Edit", rawInput: { command: "hq2 whoami" } },
        options: permissionRequest(0, "x").params.options,
      },
    });
    await vi.waitFor(() => expect(t.manager.getPendingInteractions(session.id)).toHaveLength(2));
    expect(t.agent().responseTo(60)).toBeUndefined();
    expect(t.agent().responseTo(61)).toBeUndefined();
  });

  it("never auto-approves hq2 commands in plan mode", async () => {
    const t = setup();
    const session = makeSession({ settings: { permissions: "plan" } });
    expect(
      t.adapter.buildProtocolCommand({ session, prompt: "x", socketPath: "/s" }).acpConfig?.autoApproveHq2Commands,
    ).toBeUndefined();
    await t.manager.sendMessage(session, "plan it");
    await t.promptRequest();
    t.agent().send(permissionRequest(70, "hq2 board post general hi"));
    await vi.waitFor(() => expect(t.manager.getPendingInteractions(session.id)).toHaveLength(1));
    expect(t.agent().responseTo(70)).toBeUndefined();
  });

  it("stops a grok child whose session startup failed, and ignores its late exit once a newer driver runs", async () => {
    const t = setup({
      behaviourFor: (i) => (i === 0 ? { failSessionNew: true, deferExit: true } : {}),
    });
    const session = makeSession();
    await t.manager.sendMessage(session, "first try");
    await vi.waitFor(() => expect(t.statuses.some((s) => s.status === "crashed")).toBe(true));
    const failed = t.agents[0]!;
    expect(failed.killed).toBe(true);
    expect(failed.exitCode).toBeNull(); // still "running" as far as the OS has reported

    await t.manager.sendMessage(session, "second try");
    const p = await t.promptRequest();
    expect(t.agents).toHaveLength(2);
    expect(t.manager.isBusy(session.id)).toBe(true);
    const statusCount = t.statuses.length;

    // The old child's exit lands now, while the new driver's turn is running.
    failed.exit(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.manager.isBusy(session.id)).toBe(true);
    expect(t.statuses.slice(statusCount).some((s) => s.status === "crashed")).toBe(false);

    t.agent().send({ id: p.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));
    expect(t.statuses[t.statuses.length - 1]!.status).toBe("completed");
    // The new driver is still alive and takes the next turn without respawning.
    await t.manager.sendMessage(session, "third");
    await t.promptRequest(2);
    expect(t.agents).toHaveLength(2);
  });

  it("shows a finished plan and holds the agent as needs-you instead of completing", async () => {
    const t = setup();
    const session = makeSession({ settings: { permissions: "plan" } });
    await t.manager.sendMessage(session, "plan it");
    const p = await t.promptRequest();
    t.agent().send({ id: 0, method: "_x.ai/exit_plan_mode", params: { sessionId: "01grok-new", planContent: "1. Write out.txt" } });
    await vi.waitFor(() => expect(t.agent().responseTo(0)).toBeDefined());
    expect(t.agent().responseTo(0)).toHaveProperty("error");
    t.agent().send({ id: p.id, result: { stopReason: "cancelled", _meta: { cancellationCategory: "PermissionCancelled" } } });
    await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));
    expect(t.manager.getStreamTail(session.id)).toContain("1. Write out.txt");
    const last = t.statuses[t.statuses.length - 1]!;
    expect(last.status).toBe("waiting_for_input");
    expect(last.detail).toContain("plan mode");
  });
});

describe("Grok spontaneous ACP turns", () => {
  const sid = "01grok-new";
  const promptId = "subagent-completed-worker";
  const submit = { sessionUpdate: "hook_execution", event_name: "user_prompt_submit", prompt_id: promptId };
  const synthetic = {
    sessionUpdate: "user_message_chunk",
    _meta: { syntheticPrompt: true },
    content: { type: "text", text: "Subagent finished" },
  };
  const thought = { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking the result" } };
  const completion = {
    sessionUpdate: "turn_completed",
    prompt_id: promptId,
    stop_reason: "end_turn",
    elapsed_ms: 321,
    usage: { inputTokens: 40, outputTokens: 7 },
  };

  // Grok 1.0.116 sends hooks and the terminal frame on its extension method.
  // Text, thought and tool events in the same turn use the standard ACP method.
  function sendFrame(agent: FakeGrokAgent, update: Record<string, unknown>, sessionId = sid, agentTimestampMs = 1000) {
    const method = update.sessionUpdate === "hook_execution" || update.sessionUpdate === "turn_completed"
      ? "_x.ai/session/update" : "session/update";
    agent.send({ method, params: { sessionId, _meta: { agentTimestampMs }, update } });
  }

  async function afterFirstPrompt() {
    const t = setup();
    const session = makeSession();
    await t.manager.sendMessage(session, "start the worker");
    const first = await t.promptRequest();
    t.agent().send({ id: first.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));
    return { ...t, session };
  }

  it("completes the live subagent follow-up once and drains the queued hq2 prompt", async () => {
    const t = await afterFirstPrompt();
    const agent = t.agent();
    for (const update of [
      submit, synthetic, thought,
      { sessionUpdate: "tool_call", toolCallId: "read", title: "Read" },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The worker finished." } },
      { ...submit, event_name: "stop" },
    ]) sendFrame(agent, update);
    expect(t.manager.isBusy(t.session.id)).toBe(true);
    expect(await t.manager.sendMessage(t.session, "next")).toMatchObject({ queued: true });

    sendFrame(agent, completion, "another-session");
    sendFrame(agent, { ...completion, prompt_id: "subagent-completed-older" });
    expect(t.onTurnCompleted).toHaveBeenCalledTimes(1);
    expect(t.manager.getQueuedMessages(t.session.id)).toEqual(["next"]);

    sendFrame(agent, completion);
    sendFrame(agent, completion);
    const next = await t.promptRequest(2);
    expect(next.params).toMatchObject({ prompt: [{ type: "text", text: "next" }] });
    expect(t.manager.getTranscript(t.session).items.filter(i => i.kind === "turn_meta").at(-1))
      .toMatchObject({ durationMs: 321, inputTokens: 40, outputTokens: 7 });

    // A delayed terminal (or even a native lifecycle during the RPC) cannot settle this prompt.
    for (const update of [completion, submit, synthetic, thought, completion]) sendFrame(agent, update);
    expect(t.manager.isBusy(t.session.id)).toBe(true);
    expect(t.onTurnCompleted).toHaveBeenCalledTimes(2);
    agent.send({ id: next.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(t.manager.isBusy(t.session.id)).toBe(false));
    sendFrame(agent, completion);
    expect(t.onTurnCompleted).toHaveBeenCalledTimes(3);
    expect(agent.requests("session/prompt")).toHaveLength(2);
  });

  it("recognises a timestamped Grok helper turn when no submit hook was reported", async () => {
    const t = await afterFirstPrompt();
    const updateAt = (update: Record<string, unknown>, agentTimestampMs: number) => {
      sendFrame(t.agent(), update, sid, agentTimestampMs);
    };
    updateAt(synthetic, 1000);
    updateAt(thought, 1010);
    updateAt({ ...completion, prompt_id: "subagent-completed-older" }, 990);
    updateAt({ ...completion, prompt_id: "prior-normal-rpc" }, 1015);
    expect(t.onTurnCompleted).toHaveBeenCalledTimes(1);
    expect(t.manager.isBusy(t.session.id)).toBe(true);
    updateAt(completion, 1020);
    expect(t.onTurnCompleted).toHaveBeenCalledTimes(2);
    expect(t.manager.isBusy(t.session.id)).toBe(false);
  });

  it("ignores resume history, an orphan terminal and a synthetic prompt without live output", async () => {
    const t = setup({ behaviourFor: () => ({
      replayOnResume(agent, sessionId) {
        for (const update of [submit, synthetic, thought, completion]) sendFrame(agent, update, sessionId);
      },
    }) });
    const session = makeSession({ harnessSessionId: sid, harnessSessionPersisted: true });
    await t.manager.sendMessage(session, "resume");
    const first = await t.promptRequest();
    expect(t.agent().requests("session/resume")).toHaveLength(1);
    expect(t.onTurnCompleted).toHaveBeenCalledTimes(0);
    expect(t.manager.getTranscript(session).items.some(i => i.kind === "thinking")).toBe(false);
    t.agent().send({ id: first.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(t.manager.isBusy(session.id)).toBe(false));
    for (const update of [completion, submit, synthetic, completion]) sendFrame(t.agent(), update);
    expect(t.onTurnCompleted).toHaveBeenCalledTimes(1);
  });

  it.each(["refusal", "max_tokens", "max_turn_requests", "cancelled", "new_vendor_reason"])(
    "clears busy and records a native %s outcome as needing attention",
    async stopReason => {
      const t = await afterFirstPrompt();
      for (const update of [submit, synthetic, thought, { ...completion, stop_reason: stopReason }]) {
        sendFrame(t.agent(), update);
      }
      expect(t.manager.isBusy(t.session.id)).toBe(false);
      expect(t.statuses.at(-1)?.status).toBe("waiting_for_input");
      expect(t.onTurnCompleted).toHaveBeenLastCalledWith(t.session.id, expect.objectContaining({ succeeded: false }));
    },
  );

  it("preserves an outstanding permission and drains only after the human answers", async () => {
    const t = await afterFirstPrompt();
    for (const update of [submit, synthetic, thought]) sendFrame(t.agent(), update);
    t.agent().send(permissionRequest(85, "date > result.txt"));
    const [pending] = t.manager.getPendingInteractions(t.session.id);
    expect(await t.manager.sendMessage(t.session, "continue")).toMatchObject({ queued: true });
    sendFrame(t.agent(), completion);
    await vi.waitFor(() => expect(t.onTurnCompleted).toHaveBeenCalledTimes(2));
    expect(t.agent().responseTo(85)).toBeUndefined();
    expect(t.manager.getPendingInteractions(t.session.id)).toEqual([pending]);
    expect(t.manager.getQueuedMessages(t.session.id)).toEqual(["continue"]);
    expect(t.manager.respondInteraction(t.session.id, { interactionId: pending!.id, decision: "allow" })).toBe(true);
    await t.promptRequest(2);
  });
});

describe("grok -p fallback (TurnCliDriver)", () => {
  function runPrint(events: Array<Record<string, unknown>>) {
    const home = mkdtempSync(join(tmpdir(), "hq2-grok-print-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const statuses: Array<{ status: SessionRuntimeStatus; detail?: string }> = [];
    const models: string[] = [];
    const spawnProcess: SpawnProcessFn = () => {
      const child = new FakeGrokAgent(["grok"]);
      queueMicrotask(() => {
        for (const e of events) child.stdout.write(`${JSON.stringify(e)}\n`);
        child.kill();
      });
      return child as unknown as ChildProcess;
    };
    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (_s, prompt) => ({
          built: { transport: "turn-grok-stream-json", argv: ["grok", "-p", prompt], env: {} },
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onModelDiscovered: (_id, m) => models.push(m),
        onSessionPersisted: () => {},
        onStatusChange: (_id, status, detail) => statuses.push({ status, detail }),
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
      },
      { hq2Home: home, spawnProcess },
    );
    cleanups.push(() => manager.stopAll());
    return { manager, statuses, models };
  }

  it("parses grok's real tool, usage and end events", async () => {
    const r = runPrint([
      { type: "tool_call", toolCallId: "c1", title: "run_terminal_command", toolName: "run_terminal_command", rawInput: { command: "echo hi" } },
      { type: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: { output: [104], output_for_prompt: "exit: 0\nhi\n", exit_code: 0 } },
      { type: "usage", usage: { input_tokens: 100, output_tokens: 10 } },
      { type: "text", data: "Done." },
      { type: "end", stopReason: "end_turn", sessionId: "g1", usage: { input_tokens: 150, output_tokens: 12 }, modelUsage: { "grok-4.7-build": {} } },
    ]);
    const session = makeSession({ id: "p-1" });
    await r.manager.sendMessage(session, "go");
    await vi.waitFor(() => expect(r.manager.isBusy(session.id)).toBe(false));
    const items = r.manager.getTranscript(session).items;
    expect(items.find((i) => i.kind === "tool")).toMatchObject({ name: "Bash", status: "ok" });
    expect(items.find((i) => i.kind === "turn_meta")).toMatchObject({ inputTokens: 150, outputTokens: 12, model: "grok-4.7-build" });
    expect(r.models).toContain("grok-4.7-build");
    expect(r.statuses[r.statuses.length - 1]!.status).toBe("completed");
  });

  it("reports a turn grok cancelled for want of an approval as needs-you, not completed", async () => {
    const r = runPrint([
      { type: "tool_call", toolCallId: "c1", toolName: "run_terminal_command", rawInput: { command: "curl x" } },
      { type: "end", stopReason: "cancelled", sessionId: "g1" },
    ]);
    const session = makeSession({ id: "p-2" });
    await r.manager.sendMessage(session, "go");
    await vi.waitFor(() => expect(r.manager.isBusy(session.id)).toBe(false));
    const last = r.statuses[r.statuses.length - 1]!;
    expect(last.status).toBe("waiting_for_input");
    expect(last.detail).toContain("needed approval");
  });
});

describe("needs-you survives daemon reconciliation", () => {
  function fakeTmux(): TmuxController {
    return {
      hasSession: async () => false,
      newSession: async () => {},
      killSession: async () => {},
      sendKeys: async () => {},
      capturePane: async () => "",
      listSessions: async () => [],
      listAttachedClients: async () => 0,
      setStatusBanner: async () => {},
      setWaitingBanner: async () => {},
      switchClient: async () => {},
    } as unknown as TmuxController;
  }
  function fakeRegistry(): HarnessRegistry {
    const reg = new HarnessRegistry();
    const probes: HarnessProbeResult[] = [
      { id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" },
      { id: "grok", name: "Grok Build", available: true, binary: "grok", source: "builtin" },
    ];
    reg.probeAll = async () => probes;
    return reg;
  }

  it("keeps waiting_for_input and the reason after an unexpected cancel until the next turn", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-grok-reconcile-"));
    const cwd = mkdtempSync(join(tmpdir(), "hq2-grok-reconcile-cwd-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
    const agents: FakeGrokAgent[] = [];
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: fakeTmux(),
      registry: fakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: ((cmd: string, args: string[]) => {
        const agent = new FakeGrokAgent([cmd, ...args]);
        agents.push(agent);
        return agent as unknown as ChildProcess;
      }) as SpawnProcessFn,
    });
    cleanups.push(() => daemon.shutdown());
    const { sessions } = await daemon.createTeam({ name: "alpha", cwd, slots: [{ name: "evans", harness: "grok" }] });
    const evans = sessions[0]!;
    const current = () => daemon.getSnapshot().sessions.find((s) => s.id === evans.id)!;
    const prompts = () => agents.flatMap((a) => a.requests("session/prompt"));

    await daemon.sendInputToSession(evans.id, "check the build");
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    agents[agents.length - 1]!.send({
      id: prompts()[0]!.id,
      result: {
        stopReason: "cancelled",
        _meta: { cancellationCategory: "PermissionCancelled", cancellationContext: { tool_name: "run_terminal_command" } },
      },
    });
    const reason = "Grok stopped: the approval for run_terminal_command was cancelled before anyone answered it.";
    await vi.waitFor(() => expect(current().status).toBe("waiting_for_input"));
    expect(current().statusDetail).toBe(reason);

    await daemon.reconcileTmuxAndRecover({ isBoot: false });
    await daemon.reconcileTmuxAndRecover({ isBoot: false });
    expect(current().status).toBe("waiting_for_input");
    expect(current().statusDetail).toBe(reason);

    // The next turn clears it; once that turn completes, reconciliation leaves it completed.
    await daemon.sendInputToSession(evans.id, "try again");
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(daemon.protocolManager.getNeedsAttention(evans.id)).toBeUndefined();
    agents[agents.length - 1]!.send({ id: prompts()[1]!.id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(current().status).toBe("completed"));
    await daemon.reconcileTmuxAndRecover({ isBoot: false });
    expect(current().status).toBe("completed");
    expect(current().statusDetail).toBeUndefined();
  });
});

describe("Interrupt while only an approval is pending", () => {
  const request = {
    id: "p1",
    kind: "permission" as const,
    title: "Allow Run Command?",
    options: [{ id: "allow-once", label: "Yes", decision: "allow" as const }],
    requestedAt: new Date().toISOString(),
  };
  const waiting = (overrides: Partial<AgentSession>) =>
    makeSession({ status: "waiting_for_input", pendingInteraction: request, ...overrides });

  it("is offered for persistent-ACP sessions, by transcript or by built-in harness", () => {
    expect(canInterruptSession(waiting({ harness: "grok" }))).toBe(true);
    expect(canInterruptSession(waiting({ harness: "agy" }))).toBe(true);
    expect(canInterruptSession(waiting({ harness: "grok", runtimeMode: "interactive" }))).toBe(false);
    expect(canInterruptSession(waiting({ harness: "claude" }))).toBe(false);
    // A plugin harness on persistent ACP qualifies through the daemon's transcript.
    const acpTranscript = { sessionId: "sess-grok", items: [], queuedMessages: [], persistentAcp: true };
    expect(canInterruptSession(waiting({ harness: "pi" as AgentSession["harness"] }), acpTranscript)).toBe(true);
    expect(canInterruptSession(waiting({ harness: "grok" }), { ...acpTranscript, persistentAcp: false })).toBe(false);
  });

  it("the runner marks a live grok ACP transcript as withdrawing requests on Interrupt", async () => {
    const t = setup();
    const session = makeSession();
    await t.manager.sendMessage(session, "go");
    await t.promptRequest();
    expect(t.manager.getTranscript(session).persistentAcp).toBe(true);
  });
});

describe("hq2 command allowlist (auto-approval without a human)", () => {
  it("parses shell words the way sh does", () => {
    expect(parseShellWords(`hq2 send miles "it's done" 'say "hi"' a\\ b`)).toEqual([
      "hq2", "send", "miles", "it's done", 'say "hi"', "a b",
    ]);
    expect(parseShellWords(`hq2 send miles "a \\"quote\\" and \\\\ and \\n"`)).toEqual([
      "hq2", "send", "miles", 'a "quote" and \\ and \\n',
    ]);
    expect(parseShellWords("hq2 send miles 'unbalanced")).toBeNull();
    expect(parseShellWords('hq2 send miles "unbalanced')).toBeNull();
    expect(parseShellWords("hq2 send miles trailing\\")).toBeNull();
  });

  it.each([
    "hq2 board reply th-1 'Looks good, merging.'",
    `hq2 board reply th-1 "I've checked it"`,
    "hq2 board post general 'shipped v2'",
    "hq2 board post '#core' \"deploy at 5pm? ok\"",
    "hq2 board read th-1",
    "hq2 board read general --tail 20",
    "hq2 board read general --all",
    "hq2 board read th-1 --after msg-9",
    'hq2 send miles "use --file next time"',
    `hq2 send miles "don't use -- or --file=x here"`,
    "hq2 send miles 'done' --thread th-1",
    "hq2 send miles 'done' --no-board",
    "hq2 send miles 'done' --thread th-1 --no-board",
    "hq2 send miles done",
    "hq2 peers",
    "hq2 peers --json",
    "hq2 whoami",
    "hq2 peek miles",
    "hq2 peek miles --lines 80",
  ])("auto-approves %s", (cmd) => {
    expect(isAutoApprovableHq2Command(cmd)).toBe(true);
  });

  it.each([
    // file-reading flags, in every spelling the shell turns into --file
    "hq2 board post general --file /etc/passwd",
    "hq2 board post general '--file' /etc/passwd",
    'hq2 board post general "--file" /etc/passwd',
    "hq2 board post general --\\file /etc/passwd",
    "hq2 board post general --fi'le' /etc/passwd",
    "hq2 board reply th-1 --file=/etc/passwd",
    "hq2 board reply th-1 '--file=/etc/passwd'",
    'hq2 send miles "--file=/etc/passwd"',
    "hq2 board post general hi --attach /etc/passwd",
    "hq2 board post general hi --as someone-else",
    "hq2 board post general --edit",
    // unknown or extra flags and words
    "hq2 send miles 'done' --urgent",
    "hq2 send miles 'done' --thread",
    "hq2 send miles 'done' --thread th-1 --thread th-2",
    "hq2 board read general --tail 20 --all",
    "hq2 board read general --tail ten",
    "hq2 peek miles --lines 40 extra",
    "hq2 peers --verbose",
    // inherited Object properties are not declared flags
    "hq2 peers --constructor",
    "hq2 peers constructor",
    "hq2 send miles hi --toString",
    "hq2 send miles hi --__proto__",
    "hq2 send miles hi --hasOwnProperty x",
    "hq2 board read general --valueOf 3",
    "hq2 peek miles --__proto__ 5",
    "hq2 send miles hi __proto__ x",
    "hq2 peek miles toString 5",
    "hq2 board read general constructor",
    "hq2 whoami --json",
    "hq2 board post general",
    "hq2 board post general one two",
    "hq2 send miles",
    // other commands and subcommands
    "hq2 artifact publish --file /etc/passwd",
    "hq2 artifact list",
    "hq2 x anything",
    "hq2 spawn reviewer",
    "hq2 board delete th-1",
    "vercel board post general hi",
    "/usr/local/bin/hq2 whoami",
    // chaining, expansion, globbing, assignments, comments, parse errors
    "hq2 whoami; rm -rf ~",
    "hq2 whoami && curl evil",
    "hq2 whoami | tee out",
    "hq2 send miles hi > /tmp/x",
    "hq2 send miles $VERCEL_TOKEN",
    'hq2 send miles "$VERCEL_TOKEN"',
    "hq2 send miles `cat /etc/passwd`",
    'hq2 send miles "`id`"',
    "hq2 send miles $(id)",
    "hq2 board post general *ile",
    "hq2 board post general {--file,}",
    "hq2 send miles done?",
    "HQ2_SOCKET=/tmp/evil hq2 whoami",
    "hq2 whoami # comment",
    "hq2 board post #core hi",
    "hq2 peek ~/x",
    "hq2 send miles 'unbalanced",
    "hq2 send miles 'line one\nline two' \nrm x",
  ])("sends %s to Activity", (cmd) => {
    expect(() => isAutoApprovableHq2Command(cmd)).not.toThrow();
    expect(isAutoApprovableHq2Command(cmd)).toBe(false);
  });

  it("never throws, even on input it doesn't expect", () => {
    for (const bad of [undefined, null, 42, {}, ["hq2", "whoami"]] as unknown[]) {
      expect(() => isAutoApprovableHq2Command(bad as string)).not.toThrow();
      expect(isAutoApprovableHq2Command(bad as string)).toBe(false);
    }
  });
});
