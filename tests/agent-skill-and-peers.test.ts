import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatOrgChart,
  resolveBoardWriteIdentity,
  resolveCallerSessionId,
  runCli,
} from "../src/cli/index.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { installPlugin } from "../src/daemon/plugins/installer.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import { ensureHq2AgentSkills } from "../src/daemon/skill-install.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type { DaemonSnapshot } from "../src/shared/protocol.js";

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
  exitCode: number | null = null;
  killed = false;
  readonly receivedMessages: string[] = [];

  constructor() {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { message?: { content?: string } };
          if (parsed.message?.content) {
            this.receivedMessages.push(parsed.message.content);
          }
        } catch {
          // ignore
        }
        queueMicrotask(() => {
          this.stdout.write(
            `${JSON.stringify({
              type: "result",
              subtype: "success",
              session_id: "claude-sid-test",
              result: "ack",
            })}\n`,
          );
        });
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("close", 0, null);
    return true;
  }
}

describe("hq2 built-in Agent Skill & Plugin Skill Sync", () => {
  it("installs SKILL.md into ~/.agents/skills/hq2, symlinks into harness skill dirs, and syncs plugin skills & CLI extensions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-skill-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));

    const homeDir = join(tmp, "home");
    const hq2Home = join(tmp, "hq2");
    const pluginDir = join(tmp, "ops-plugin");
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    mkdirSync(join(homeDir, ".grok"), { recursive: true });
    mkdirSync(pluginDir, { recursive: true });

    writeFileSync(
      join(pluginDir, "hq2-plugin.json"),
      JSON.stringify(
        {
          id: "ops-tools",
          name: "Ops Tools",
          version: "0.1.0",
          host: "daemon",
          permissions: [],
          skill: "./SKILL.md",
          contributes: {
            cli: [{ subcommand: "deploy-check", description: "Verify deployment readiness" }],
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(join(pluginDir, "SKILL.md"), "---\nname: hq2-ops-tools\n---\n# Ops Tools Skill\n");

    await installPlugin(pluginDir, { hq2Home, link: true, approvePermissions: true });

    const res = ensureHq2AgentSkills({ homeDir, hq2Home });
    expect(existsSync(res.primarySkillPath)).toBe(true);

    const skillText = readFileSync(res.primarySkillPath, "utf8");
    expect(skillText).toContain("name: hq2");
    expect(skillText).toContain("hq2 peers");
    expect(skillText).toContain("hq2 send");
    expect(skillText).toContain("@hq2/<profile>");
    expect(skillText).toContain("names no one here");
    expect(skillText).toContain("hq2 x deploy-check");

    // Verify symlinks created across ~/.claude/skills, ~/.codex/skills, ~/.grok/skills
    for (const h of [".claude", ".codex", ".grok"]) {
      const linkPath = join(homeDir, h, "skills", "hq2");
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(linkPath, "SKILL.md"), "utf8")).toContain("hq2 — Multi-Agent Coordination Skill");

      const plugLink = join(homeDir, h, "skills", "hq2-ops-tools");
      expect(lstatSync(plugLink).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(plugLink, "SKILL.md"), "utf8")).toContain("# Ops Tools Skill");
    }
  });
});

describe("Org chart formatting (`hq2 peers`), direct messaging (`hq2 send`), Board mirror dedup & agent safety guardrails", () => {
  it("renders the full org chart (teams + standalone + self marker) and resolves caller identity", () => {
    const snap: DaemonSnapshot = {
      daemonPid: 123,
      hostAlias: "local",
      teams: [
        {
          id: "t1",
          name: "red-team",
          templateName: "red-team",
          task: "Audit auth boundaries",
          boardChannel: "hq/red-team",
          createdAt: "2026-11-30T00:00:00Z",
        },
      ],
      sessions: [
        {
          id: "s-keith",
          name: "keith",
          teamId: "t1",
          boardProfile: "red-team-keith",
          host: "local",
          harness: "claude",
          settings: {},
          cwd: "/repo",
          tmuxSession: "hq2-red-keith",
          desiredState: "running",
          status: "completed",
          attachedClients: 0,
          queuedWakeups: [],
          restartCountWindow: [],
          createdAt: "2026-11-30T00:00:00Z",
          lastActivityAt: "2026-11-30T00:00:00Z",
        },
        {
          id: "s-donna",
          name: "donna",
          teamId: "t1",
          boardProfile: "red-team-donna",
          host: "local",
          harness: "agy",
          settings: {},
          cwd: "/repo",
          tmuxSession: "hq2-red-donna",
          desiredState: "running",
          status: "working",
          attachedClients: 0,
          queuedWakeups: [],
          restartCountWindow: [],
          createdAt: "2026-11-30T00:00:00Z",
          lastActivityAt: "2026-11-30T00:00:00Z",
        },
        {
          id: "s-lead",
          name: "jerry",
          title: "Expect2 Lead",
          boardProfile: "expect2-lead",
          host: "local",
          harness: "claude",
          settings: {},
          cwd: "/workspace/app",
          tmuxSession: "hq2-solo-jerry",
          desiredState: "running",
          status: "completed",
          attachedClients: 0,
          queuedWakeups: [],
          restartCountWindow: [],
          createdAt: "2026-11-30T00:00:00Z",
          lastActivityAt: "2026-11-30T00:00:00Z",
        },
      ],
      hosts: [],
      harnesses: [],
      boardConfigured: true,
      pluginViews: [],
      plugins: [],
    };

    const callerId = resolveCallerSessionId(snap, { HQ2_SESSION_ID: "s-keith" } as unknown as NodeJS.ProcessEnv);
    expect(callerId).toBe("s-keith");

    const { text, json } = formatOrgChart(snap, callerId);
    expect(text).toContain("SELF: red-team/keith (@red-team-keith · team:red-team (#hq/red-team))");
    expect(text).toContain("TEAMS");
    expect(text).toContain("red-team (#hq/red-team) — Goal: Audit auth boundaries");
    expect(text).toContain("keith (you)");
    expect(text).toContain("donna");
    expect(text).toContain("STANDALONE");
    expect(text).toContain("Expect2 Lead");
    expect(text).toContain("@expect2-lead");
    expect((json.standalone as Array<{ label: string }>)[0]!.label).toBe("Expect2 Lead");
  });

  it("routes agentSend as channel thread replies without duplicate poll wakeups, enforces chatter limit, and blocks destructive CLI commands inside agents", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-agent-send-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const boardPosts: Array<{ args: string[]; msgId: string }> = [];
    const boardReplies: Array<{ args: string[]; msgId: string; threadId: string }> = [];
    let nextMsgNum = 1;
    const boardRouter = new BoardRouter({
      boardConfig: { scope: "acme", name: "eng" },
      chatterMaxWakeups: 2,
      chatterWindowMs: 60_000,
      runner: async (_cmd, args) => {
        if (args[1] === "post") {
          const msgId = `msg_standing_${nextMsgNum++}`;
          boardPosts.push({ args, msgId });
          return {
            stdout: JSON.stringify({
              id: msgId,
              channel: args[2],
              text: args[3],
              createdAt: new Date().toISOString(),
              by: { profile: args[args.indexOf("--as") + 1] },
            }),
            stderr: "",
          };
        }
        if (args[1] === "reply") {
          const threadId = args[2]!;
          const msgId = `msg_reply_${nextMsgNum++}`;
          boardReplies.push({ args, msgId, threadId });
          return {
            stdout: JSON.stringify({
              id: msgId,
              channel: "hq/red-team",
              threadId,
              parentId: threadId,
              text: args[3],
              createdAt: new Date().toISOString(),
              by: { profile: args[args.indexOf("--as") + 1] },
            }),
            stderr: "",
          };
        }
        // Poll returns all posts & replies — verify seenMessageIds suppresses duplicate wakeups!
        return {
          stdout: JSON.stringify({
            messages: [
              ...boardPosts.map((p) => ({
                id: p.msgId,
                channel: p.args[2],
                text: p.args[3],
                createdAt: new Date().toISOString(),
                by: { profile: p.args[p.args.indexOf("--as") + 1] },
              })),
              ...boardReplies.map((r) => ({
                id: r.msgId,
                channel: "hq/red-team",
                threadId: r.threadId,
                parentId: r.threadId,
                text: r.args[3],
                createdAt: new Date().toISOString(),
                by: { profile: r.args[r.args.indexOf("--as") + 1] },
              })),
            ],
            cursor: `c_${boardPosts.length + boardReplies.length}`,
          }),
          stderr: "",
        };
      },
    });
    boardRouter.setCursor("c_0");

    const childrenBySession = new Map<string, FakeProtocolChild>();
    const spawnProtocolProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      const child = new FakeProtocolChild();
      const sid = opts.env.HQ2_SESSION_ID ?? "unknown";
      childrenBySession.set(sid, child);
      return child as unknown as ChildProcess;
    };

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

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: fakeTmux,
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({
      name: "red-team",
      templateName: "red-team",
      cwd: hq2Home,
      slots: [],
    });
    const keith = await daemon.createSession({
      name: "keith",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "red-team-keith",
    });
    const donna = await daemon.createSession({
      name: "donna",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "red-team-donna",
    });

    // 1. Keith sends message to short teammate name "donna" -> lazily creates standing team thread and replies in it
    const res1 = await daemon.agentSend({
      senderSessionId: keith.id,
      target: "donna",
      message: "Check token validation in auth.ts:88",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(res1.delivered).toBe(true);
    expect(res1.boardThreadId).toBe("msg_standing_1");
    expect(boardPosts).toHaveLength(1);
    expect(boardReplies).toHaveLength(1);
    expect(boardReplies[0]!.threadId).toBe("msg_standing_1");
    expect(boardReplies[0]!.args[3]).toContain("@hq2/red-team-donna");

    const donnaChild = childrenBySession.get(donna.id)!;
    expect(donnaChild.receivedMessages).toHaveLength(1);
    expect(donnaChild.receivedMessages[0]).toContain("msg_standing_1");
    expect(donnaChild.receivedMessages[0]).toContain("Check token validation in auth.ts:88");
    expect(donnaChild.receivedMessages[0]).toContain("board reply msg_standing_1");
    expect(donnaChild.receivedMessages[0]).not.toContain("hq2 send ");

    // 2. Subsequent Board poll sees standing root + reply -> MUST NOT double-wake donna!
    const pollRes = await boardRouter.pollOnce(
      daemon.getSnapshot().sessions,
      daemon.getSnapshot().teams,
    );
    expect(pollRes.wakeups).toHaveLength(0);

    // 3. Second message (also testing `@hq2/<profile>` target resolution) reuses the SAME standing thread (no 2nd post!), consumes remaining chatter slot (max=2); third message trips chatter breaker!
    const res2 = await daemon.agentSend({
      senderSessionId: keith.id,
      target: "@hq2/red-team-donna",
      message: "Second follow-up",
    });
    expect(res2.delivered).toBe(true);
    expect(res2.boardThreadId).toBe("msg_standing_1");
    expect(res2.chatterBlocked).toBeUndefined();
    expect(boardPosts).toHaveLength(1);
    expect(boardReplies).toHaveLength(2);

    const res3 = await daemon.agentSend({
      senderSessionId: keith.id,
      target: "red-team/donna",
      message: "Third ping in loop",
    });
    expect(res3.chatterBlocked).toBe(true);

    // 4. Destructive CLI commands are blocked when $HQ2_SESSION_ID is set!
    const prevEnv = process.env.HQ2_SESSION_ID;
    process.env.HQ2_SESSION_ID = keith.id;
    try {
      await expect(runCli(["down"])).rejects.toThrow(/Refused to run `hq2 down` from inside an agent session/);
      await expect(runCli(["rm", "donna"])).rejects.toThrow(/Refused to run `hq2 rm`/);
      await expect(runCli(["new", "rogue"])).rejects.toThrow(/Refused to run `hq2 new`/);
    } finally {
      if (prevEnv === undefined) delete process.env.HQ2_SESSION_ID;
      else process.env.HQ2_SESSION_ID = prevEnv;
    }
  });

  it("creates template-free teams with one-off shared context, injects it dynamically, and updates via updateTeamContext", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-blank-team-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const hq2Home = join(tmp, ".hq2");
    const repoDir = join(tmp, "repo");
    mkdirSync(repoDir, { recursive: true });

    const spawnedArgs: string[][] = [];
    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: (_cmd, args) => {
        spawnedArgs.push([...args]);
        return new FakeProtocolChild() as unknown as ChildProcess;
      },
    });

    // 1. Create a blank team with one-off shared context (no templateName, no task)
    const { team, sessions } = await daemon.createTeam({
      name: "platform",
      context: "We are migrating auth tokens to Ed25519. Never modify v1 endpoints.",
      cwd: repoDir,
      slots: [],
    });
    expect(team.name).toBe("platform");
    expect(team.templateName).toBeUndefined();
    expect(team.context).toBe("We are migrating auth tokens to Ed25519. Never modify v1 endpoints.");
    expect(team.boardChannel).toBe("hq/platform");
    expect(sessions).toHaveLength(0);

    // 2. Add a teammate -> starts idle, and on first turn receives the team's Shared Team Context!
    const added = await daemon.addTeamMember({
      teamId: team.id,
      name: "alice",
      harness: "claude",
    });
    expect(added.teamId).toBe(team.id);
    expect(added.boardProfile).toBe("platform-alice");
    expect(added.status).toBe("completed");
    expect(added.initialPrompt).toBeUndefined();
    expect(added.persistentRules).toContain("on team `platform`");
    expect(added.persistentRules).not.toContain("feature team");

    await daemon.sendInputToSession(added.id, "Check auth middleware");
    await new Promise((r) => setTimeout(r, 30));
    expect(spawnedArgs).toHaveLength(1);
    const firstSysPromptIdx = spawnedArgs[0]!.indexOf("--append-system-prompt");
    expect(firstSysPromptIdx).toBeGreaterThan(-1);
    expect(spawnedArgs[0]![firstSysPromptIdx + 1]).toContain("## Shared Team Context (platform)");
    expect(spawnedArgs[0]![firstSysPromptIdx + 1]).toContain("Ed25519");

    // 3. Update shared team context mid-flight -> idle warm worker recycles and picks up updated context on next turn
    const updatedTeam = await daemon.updateTeamContext({
      target: team.id,
      context: "Updated constraint: target Node 22 and keep legacy v1 read-only.",
    });
    expect(updatedTeam.context).toContain("target Node 22");

    await daemon.sendInputToSession(added.id, "Verify runtime target");
    await new Promise((r) => setTimeout(r, 30));
    expect(spawnedArgs).toHaveLength(2);
    const secondSysPromptIdx = spawnedArgs[1]!.indexOf("--append-system-prompt");
    expect(spawnedArgs[1]![secondSysPromptIdx + 1]).toContain("target Node 22");
    expect(spawnedArgs[1]![secondSysPromptIdx + 1]).not.toContain("Ed25519");

    // 4. Copy shared context from another team instead of using a template
    const { team: copiedTeam } = await daemon.createTeam({
      name: "platform-v2",
      copyContextFromTeam: "platform",
      cwd: repoDir,
      slots: [],
    });
    expect(copiedTeam.templateName).toBeUndefined();
    expect(copiedTeam.context).toBe("Updated constraint: target Node 22 and keep legacy v1 read-only.");

    // Mutating source team context afterward does NOT mutate the copied team
    await daemon.updateTeamContext({ target: team.id, context: "Source diverged" });
    expect(daemon.getSnapshot().teams.find((t) => t.id === copiedTeam.id)?.context).toBe(
      "Updated constraint: target Node 22 and keep legacy v1 read-only.",
    );

    // Allows combining a cooperation model (`templateName`) with copied domain context (`copyContextFromTeam`)
    const { team: comboTeam, sessions: comboSessions } = await daemon.createTeam({
      name: "fv-combo",
      templateName: "spotlight",
      copyContextFromTeam: "platform",
      cwd: repoDir,
      slots: [{ name: "hunter", role: "breaker", harness: "claude" }],
    });
    expect(comboTeam.templateName).toBe("spotlight");
    expect(comboTeam.context).toBe("Source diverged");
    expect(comboSessions).toHaveLength(1);
    expect(comboSessions[0]!.role).toBe("breaker");
    expect(comboSessions[0]!.persistentRules).toContain("(role: `breaker`)");
    expect(comboSessions[0]!.persistentRules).not.toContain("Teammates:");

    // `hq2 peers` surfaces both team cooperation model `[spotlight]` and member role `[breaker]`
    const comboOrg = formatOrgChart(daemon.getSnapshot(), comboSessions[0]!.id);
    expect(comboOrg.text).toContain("fv-combo (#hq/fv-combo) [spotlight]");
    expect(comboOrg.text).toContain("hunter [breaker]");

    // Switching cooperation model on a standing team (`spotlight` -> `jam` -> `none`) updates persistentRules cleanly
    const switchedToJam = await daemon.updateTeamTemplate({
      target: comboTeam.id,
      templateName: "jam",
    });
    expect(switchedToJam.templateName).toBe("jam");
    const updatedHunter = daemon.getSnapshot().sessions.find((s) => s.id === comboSessions[0]!.id)!;
    expect(updatedHunter.persistentRules).toContain("Collective Jam");

    const clearedMode = await daemon.updateTeamTemplate({
      target: comboTeam.id,
      templateName: null,
    });
    expect(clearedMode.templateName).toBeUndefined();
    const untemplatedHunter = daemon.getSnapshot().sessions.find((s) => s.id === comboSessions[0]!.id)!;
    expect(untemplatedHunter.persistentRules).not.toContain("Collective Jam");
    expect(untemplatedHunter.persistentRules).not.toContain("Teammates:");

    // 5. Also accepts explicit templateName: "none" with an optional shared goal
    const { team: goalTeam, sessions: goalSessions } = await daemon.createTeam({
      name: "ops",
      templateName: "none",
      task: "Audit production alerts",
      cwd: repoDir,
      slots: [{ name: "bob", harness: "claude" }],
    });
    expect(goalTeam.templateName).toBeUndefined();
    expect(goalSessions).toHaveLength(1);
    expect(goalSessions[0]!.persistentRules).toContain("Team goal: Audit production alerts");
    expect(goalSessions[0]!.initialPrompt).toContain("Audit production alerts");

    // 6. Messaging an entire team from a standalone agent via `hq2 send <team>` and `hq2 broadcast --team`
    const solo = await daemon.createSession({
      name: "lead",
      harness: "claude",
      cwd: repoDir,
    });
    const sendTeamRes = await daemon.agentSend({
      senderSessionId: solo.id,
      target: "platform",
      message: "Please review the Ed25519 rollout plan.",
    });
    expect(sendTeamRes.delivered).toBe(true);
    expect(sendTeamRes.recipientLabel).toBe("team platform (1 member)");

    // Unknown --team throws explicitly instead of falling back to #general
    await expect(
      daemon.agentBroadcast({
        senderSessionId: solo.id,
        teamId: "nonexistent-team",
        message: "hello",
      }),
    ).rejects.toThrow(/Team "nonexistent-team" not found/);

    // Standalone broadcast without --team or --channel throws explicitly
    await expect(
      daemon.agentBroadcast({
        senderSessionId: solo.id,
        message: "hello",
      }),
    ).rejects.toThrow(/No target team specified/);

    await daemon.shutdown({ stopSessions: false });
  });

  it("never posts under the human account from agent sessions: resolves profile from env or snapshot and fails closed on missing profile or board.replyAs without profile", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-board-profile-guard-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));

    const boardCalls: string[][] = [];
    const boardRouter = new BoardRouter({
      boardConfig: { scope: "acme", name: "eng" },
      runner: async (_cmd, args) => {
        boardCalls.push(args);
        return {
          stdout: JSON.stringify({
            message: {
              id: `msg_${boardCalls.length}`,
              channel: "hq/red-team",
              text: args[3] ?? "",
              createdAt: new Date().toISOString(),
              by: args.includes("--as") ? { profile: args[args.indexOf("--as") + 1] } : { handle: "meir" },
            },
          }),
          stderr: "",
        };
      },
    });

    const fakeTmux = {
      ensureConfig: () => join(tmp, "tmux.conf"),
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

    const daemon = new Hq2Daemon({
      hq2Home: tmp,
      tmux: fakeTmux,
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: true }));
    await daemon.start({ listenSocket: false });

    const lab = await daemon.createSession({
      name: "lab",
      harness: "claude",
      cwd: tmp,
      boardProfile: "expect2-lab",
    });
    const snap = daemon.getSnapshot();

    // 1. Human shell (no agent env vars) posts as human unless --as is passed
    expect(resolveBoardWriteIdentity(snap, undefined, {})).toEqual({
      asProfile: undefined,
      isAgentSession: false,
    });
    expect(resolveBoardWriteIdentity(snap, "custom-bot", {})).toEqual({
      asProfile: "custom-bot",
      callerSessionId: undefined,
      isAgentSession: false,
    });

    // 2. Agent session with HQ2_SESSION_ID + HQ2_BOARD_PROFILE resolves profile automatically
    expect(
      resolveBoardWriteIdentity(snap, undefined, {
        HQ2_SESSION_ID: lab.id,
        HQ2_BOARD_PROFILE: "expect2-lab",
      }),
    ).toEqual({
      asProfile: "expect2-lab",
      callerSessionId: lab.id,
      isAgentSession: true,
    });

    // 3. Agent session with HQ2_BOARD_PROFILE scrubbed falls back to daemon session boardProfile
    expect(
      resolveBoardWriteIdentity(snap, undefined, {
        HQ2_SESSION_ID: lab.id,
      }),
    ).toEqual({
      asProfile: "expect2-lab",
      callerSessionId: lab.id,
      isAgentSession: true,
    });

    // 4. Agent session passing --as human or unresolvable session fails closed (never impersonates human)
    expect(() =>
      resolveBoardWriteIdentity(snap, "human", {
        HQ2_SESSION_ID: lab.id,
        HQ2_BOARD_PROFILE: "expect2-lab",
      }),
    ).toThrow(/without an agent profile/i);
    expect(() =>
      resolveBoardWriteIdentity(snap, undefined, {
        HQ2_SESSION_ID: "unknown-session-id",
      }),
    ).toThrow(/no agent profile could be resolved/i);

    // 5. Daemon board.replyAs / board.postAs refuse calls with no resolvable profile
    await expect(
      daemon.handleRpcRequest("board.replyAs", {
        threadId: "msg_1",
        text: "anonymous attempt",
      }),
    ).rejects.toThrow(/without an agent profile/i);
    await expect(
      daemon.handleRpcRequest("board.postAs", {
        channel: "hq/red-team",
        text: "anonymous attempt",
      }),
    ).rejects.toThrow(/without an agent profile/i);

    // 6. Daemon board.replyAs with callerSessionId resolves boardProfile and passes --as
    await daemon.handleRpcRequest("board.replyAs", {
      threadId: "msg_1",
      text: "attributed reply",
      callerSessionId: lab.id,
    });
    const replyCall = boardCalls.find((c) => c[0] === "board" && c[1] === "reply");
    expect(replyCall).toBeDefined();
    expect(replyCall).toContain("--as");
    expect(replyCall![replyCall!.indexOf("--as") + 1]).toBe("expect2-lab");
  });
});
