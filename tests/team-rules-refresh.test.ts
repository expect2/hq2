import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGY_SESSION_RULES_MARKER,
  AGY_SESSION_RULES_PATH,
  AgyHarnessAdapter,
  isHq2GeneratedAgyRules,
} from "../src/daemon/harnesses/agy.js";
import { Hq2Daemon, LIVE_TEAM_ROSTER_HEADING } from "../src/daemon/index.js";
import type { AgentSession } from "../src/shared/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

/** Fake `claude` stream-json worker: answers every turn, except turns containing HOLD (stays busy). */
class FakeProtocolChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;

  constructor() {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        if (line.includes("HOLD")) continue;
        queueMicrotask(() => {
          this.stdout.write(
            `${JSON.stringify({ type: "result", subtype: "success", session_id: "claude-sid-test", result: "ack" })}\n`,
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

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

const ROSTER_TEMPLATE = [
  "---",
  "name: rostered",
  "description: Test model that lists the live roster",
  "task: optional",
  "---",
  "## Shared",
  "You are `{{agent.name}}` on team `{{team.name}}` (profile `{{agent.profile}}`).",
  "Teammates:",
  "{{team.roster}}",
  "",
  "{{#if task}}",
  "Team Focus:",
  "{{task}}",
  "{{/if}}",
  "",
  "## Rest",
  "Read `{{team.channel}}` and pick up a slice.",
  "",
].join("\n");

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), "hq2-team-rules-"));
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const hq2Home = join(tmp, ".hq2");
  const repoDir = join(tmp, "repo");
  initTempGitRepo(repoDir);
  mkdirSync(join(repoDir, ".hq2", "templates"), { recursive: true });
  writeFileSync(join(repoDir, ".hq2", "templates", "rostered.md"), ROSTER_TEMPLATE);

  const spawned: Array<{ args: string[]; child: FakeProtocolChild }> = [];
  const daemon = new Hq2Daemon({
    hq2Home,
    enableBoardPolling: false,
    enablePlugins: false,
    installGlobalHooks: false,
    spawnProtocolProcess: (_cmd, args) => {
      const child = new FakeProtocolChild();
      spawned.push({ args: [...args], child });
      return child as unknown as ChildProcess;
    },
  });
  cleanups.push(() => daemon.shutdown({ stopSessions: true }));
  return { daemon, repoDir, spawned };
}

function systemPromptOf(args: string[]): string {
  const idx = args.indexOf("--append-system-prompt");
  expect(idx).toBeGreaterThan(-1);
  return args[idx + 1]!;
}

function liveSession(daemon: Hq2Daemon, id: string): AgentSession {
  return daemon.getSnapshot().sessions.find((s) => s.id === id)!;
}

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe("team persistentRules follow the current team state", () => {
  it("re-renders remaining members on roster changes and recycles only idle protocol workers", async () => {
    const { daemon, repoDir, spawned } = setup();
    const { team, sessions } = await daemon.createTeam({
      name: "crew",
      templateName: "rostered",
      task: "Ship the importer",
      cwd: repoDir,
      slots: [
        { name: "alice", harness: "claude" },
        { name: "bob", harness: "claude" },
      ],
    });
    const [alice, bob] = sessions as [AgentSession, AgentSession];
    expect(alice.runtimeMode).toBe("protocol");
    // The first member is rendered with the full planned roster, not just itself.
    expect(liveSession(daemon, alice.id).persistentRules).toContain("`crew-bob`");
    expect(liveSession(daemon, alice.id).persistentRules).toContain("`crew-alice`");

    // Warm both workers: alice finishes her turn (idle), bob stays mid-turn (busy).
    await daemon.sendInputToSession(alice.id, "Warm up");
    await daemon.sendInputToSession(bob.id, "HOLD on this long task");
    await tick();
    const aliceWorker = spawned.find((s) => systemPromptOf(s.args).includes("You are `alice`"))!;
    const bobWorker = spawned.find((s) => systemPromptOf(s.args).includes("You are `bob`"))!;
    expect(aliceWorker).toBeDefined();
    expect(bobWorker).toBeDefined();

    // Roster grows: remaining members are re-rendered.
    const carol = await daemon.addTeamMember({ teamId: team.id, name: "carol", harness: "claude" });
    expect(liveSession(daemon, alice.id).persistentRules).toContain("`crew-carol`");
    expect(liveSession(daemon, bob.id).persistentRules).toContain("`crew-carol`");
    expect(liveSession(daemon, carol.id).persistentRules).toContain("`crew-carol`");
    // Idle worker recycled so its next turn loads the new roster; the busy one is never interrupted.
    expect(aliceWorker.child.killed).toBe(true);
    expect(bobWorker.child.killed).toBe(false);

    // Human-authored team fields are preserved exactly.
    const teamAfter = daemon.getSnapshot().teams.find((t) => t.id === team.id)!;
    expect(teamAfter.task).toBe("Ship the importer");
    expect(teamAfter.templateName).toBe("rostered");

    // alice's next turn relaunches with the current roster.
    const before = spawned.length;
    await daemon.sendInputToSession(alice.id, "Next step");
    await tick();
    expect(spawned.length).toBe(before + 1);
    expect(systemPromptOf(spawned.at(-1)!.args)).toContain("`crew-carol`");
    expect(systemPromptOf(spawned.at(-1)!.args)).toContain("Ship the importer");

    // Roster shrinks: the removed member drops out of everyone else's rules.
    await daemon.removeSession(carol.id);
    expect(liveSession(daemon, alice.id).persistentRules).not.toContain("`crew-carol`");
    expect(liveSession(daemon, bob.id).persistentRules).not.toContain("`crew-carol`");
    expect(bobWorker.child.killed).toBe(false);
  });

  it("uses current team state, not the stored creation-time text, on relaunch and resume", async () => {
    const { daemon, repoDir, spawned } = setup();
    const { team, sessions } = await daemon.createTeam({
      name: "ops",
      templateName: "none",
      task: "Audit production alerts",
      cwd: repoDir,
      slots: [{ name: "dave", harness: "claude" }],
    });
    const dave = sessions[0]!;
    await tick();

    // Simulate a session carrying a Dec-4-era snapshot in state.json.
    const internals = daemon as unknown as {
      state: { sessions: AgentSession[]; teams: Array<{ id: string; task?: string }> };
      protocolManager: { stopSession: (id: string, opts: { forAttach: boolean }) => Promise<void> };
      buildHarnessLaunch: (
        session: AgentSession,
        mode: "start" | "resume" | "import",
      ) => Promise<{ argv: string[] }>;
    };
    const stored = internals.state.sessions.find((s) => s.id === dave.id)!;
    stored.persistentRules = "STALE creation-time rules: roster alice, bob, carol; focus: old UI audit";
    // The human edits the team's task in place after creation.
    internals.state.teams.find((t) => t.id === team.id)!.task = "Audit staging alerts";

    // Protocol relaunch (cold worker, as after a daemon restart) renders from the current team.
    await internals.protocolManager.stopSession(dave.id, { forAttach: true });
    const before = spawned.length;
    await daemon.sendInputToSession(dave.id, "Go");
    await tick();
    expect(spawned.length).toBeGreaterThan(before);
    const prompt = systemPromptOf(spawned.at(-1)!.args);
    expect(prompt).not.toContain("STALE creation-time rules");
    expect(prompt).toContain("Team goal: Audit staging alerts");
    expect(prompt).toContain("on team `ops`");
    expect(liveSession(daemon, dave.id).persistentRules).toContain("Team goal: Audit staging alerts");

    // Interactive resume path renders from the current team too.
    stored.persistentRules = "STALE creation-time rules again";
    const resumed = await internals.buildHarnessLaunch(stored, "resume");
    const resumedText = resumed.argv.join("\n");
    expect(resumedText).not.toContain("STALE creation-time rules");
    expect(resumedText).toContain("Team goal: Audit staging alerts");

    // The human-authored task is left exactly as stored.
    expect(daemon.getSnapshot().teams.find((t) => t.id === team.id)!.task).toBe("Audit staging alerts");
  });

  it("leaves standalone sessions' own rules alone", async () => {
    const { daemon, repoDir } = setup();
    const solo = await daemon.createSession({
      name: "solo",
      harness: "claude",
      cwd: repoDir,
      persistentRules: "Standalone custom rules",
    });
    const internals = daemon as unknown as {
      buildHarnessLaunch: (session: AgentSession, mode: "resume") => Promise<{ argv: string[] }>;
    };
    const built = await internals.buildHarnessLaunch(liveSession(daemon, solo.id), "resume");
    expect(built.argv.join("\n")).toContain("Standalone custom rules");
    expect(liveSession(daemon, solo.id).persistentRules).toBe("Standalone custom rules");
  });
});

describe("stock and untemplated team prompts carry a live roster block", () => {
  const STALE_CONTEXT =
    "Team roster: `alice` (lead), `bob` (builder), `carol` (reviewer).\nFocus: the Dec 5 UI audit.";

  async function expectLiveRoster(daemon: Hq2Daemon, memberIds: string[], profiles: string[], absent: string[]) {
    for (const id of memberIds) {
      const rules = liveSession(daemon, id).persistentRules ?? "";
      const blockStart = rules.indexOf(LIVE_TEAM_ROSTER_HEADING);
      expect(blockStart).toBeGreaterThan(-1);
      const block = rules.slice(blockStart);
      for (const profile of profiles) expect(block).toContain(`\`${profile}\``);
      for (const profile of absent) expect(block).not.toContain(profile);
      expect(block.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(profiles.length);

      // The fully rendered prompt keeps the human context verbatim and the live block separate from it.
      const preview = await daemon.getSessionSystemPromptPreview(id);
      expect(preview.fullText).toContain(STALE_CONTEXT);
      const contextAt = preview.fullText.indexOf(STALE_CONTEXT);
      const liveAt = preview.fullText.indexOf(LIVE_TEAM_ROSTER_HEADING);
      expect(liveAt).toBeGreaterThan(contextAt + STALE_CONTEXT.length);
      for (const profile of profiles) expect(preview.fullText.slice(liveAt)).toContain(profile);
    }
  }

  for (const templateName of ["jam", "none"] as const) {
    it(`lists all current members after add/remove with the ${templateName === "jam" ? "stock jam" : "untemplated"} model and never edits team.context`, async () => {
      const { daemon, repoDir } = setup();
      const { team, sessions } = await daemon.createTeam({
        name: "improve",
        templateName,
        context: STALE_CONTEXT,
        cwd: repoDir,
        slots: [
          { name: "alice", harness: "claude" },
          { name: "bob", harness: "claude" },
          { name: "carol", harness: "claude" },
        ],
      });
      const contextAsAuthored = daemon.getSnapshot().teams.find((t) => t.id === team.id)!.context;
      expect(contextAsAuthored).toBe(STALE_CONTEXT);
      const three = ["improve-alice", "improve-bob", "improve-carol"];
      await expectLiveRoster(daemon, sessions.map((s) => s.id), three, ["improve-dave"]);

      // A 4th member joins: everyone's rules list all four; the stale context is untouched.
      const dave = await daemon.addTeamMember({ teamId: team.id, name: "dave", harness: "claude" });
      const four = [...three, "improve-dave"];
      await expectLiveRoster(daemon, [...sessions.map((s) => s.id), dave.id], four, []);
      expect(daemon.getSnapshot().teams.find((t) => t.id === team.id)!.context).toBe(contextAsAuthored);

      // The 4th leaves: back to three, context still byte-identical.
      await daemon.removeSession(dave.id);
      await expectLiveRoster(daemon, sessions.map((s) => s.id), three, ["improve-dave"]);
      expect(daemon.getSnapshot().teams.find((t) => t.id === team.id)!.context).toBe(contextAsAuthored);
    });
  }

  it("does not duplicate the roster for templates that interpolate {{team.roster}} themselves", async () => {
    const { daemon, repoDir } = setup();
    const { sessions } = await daemon.createTeam({
      name: "crew",
      templateName: "rostered",
      cwd: repoDir,
      slots: [{ name: "alice", harness: "claude" }],
    });
    const rules = liveSession(daemon, sessions[0]!.id).persistentRules ?? "";
    expect(rules).toContain("Teammates:");
    expect(rules).not.toContain(LIVE_TEAM_ROSTER_HEADING);
  });
});

describe("agy protocol launch cleans up stale hq2 rules files", () => {
  function agySession(cwd: string): AgentSession {
    return {
      id: "s-agy-clean",
      name: "neon",
      host: "local",
      harness: "agy",
      settings: { permissions: "auto" },
      cwd,
      tmuxSession: "hq2-neon",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      persistentRules: "hq2 Identity: current",
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };
  }

  function launchProtocol(cwd: string) {
    return new AgyHarnessAdapter().buildProtocolCommand({
      session: agySession(cwd),
      prompt: "hi",
      persistentRules: "hq2 Identity: current",
      socketPath: "/tmp/hq2.sock",
    });
  }

  function writeRules(cwd: string, content: string): string {
    const path = join(cwd, AGY_SESSION_RULES_PATH);
    mkdirSync(join(cwd, ".agents", "rules"), { recursive: true });
    writeFileSync(path, content);
    return path;
  }

  function tempCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), "hq2-agy-rules-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it("removes an hq2-marked rules file written by an interactive launch", () => {
    const cwd = tempCwd();
    const interactive = new AgyHarnessAdapter().buildStartCommand({
      hq2SessionId: "s-agy-clean",
      name: "neon",
      cwd,
      settings: { permissions: "auto" },
      persistentRules: "hq2 Identity: You are `crew/neon` (profile `crew-neon`).",
      isTeamSession: true,
      socketPath: "/tmp/hq2.sock",
    });
    const rulesFile = interactive.preLaunchFiles!.find((f) => f.relativePath === AGY_SESSION_RULES_PATH)!;
    expect(rulesFile.content.startsWith(`${AGY_SESSION_RULES_MARKER}\n`)).toBe(true);
    const path = writeRules(cwd, rulesFile.content);

    const proto = launchProtocol(cwd);
    expect(existsSync(path)).toBe(false);
    expect(proto.preLaunchFiles?.map((f) => f.relativePath)).not.toContain(AGY_SESSION_RULES_PATH);
    expect(proto.acpConfig?.systemPromptAppend).toContain("hq2 Identity: current");
  });

  it("removes a legacy (pre-marker) hq2 rules file recognised by its identity line", () => {
    const cwd = tempCwd();
    const path = writeRules(
      cwd,
      "hq2 Identity: You are `hq2-improve/neon` (profile `hq2-improve-neon`, Board mention `@hq2/hq2-improve-neon`, team `hq2-improve`, mode `jam` in `#hq/hq2-improve`). Load the `hq2` skill.\n- Threads & channel communication: ...\n",
    );
    launchProtocol(cwd);
    expect(existsSync(path)).toBe(false);
  });

  it("never deletes a user-authored rules file", () => {
    const cwd = tempCwd();
    const userContent = "# Team conventions\nAlways use tabs.\n\nhq2 Identity: You are `x` (profile `y`) is quoted here as an example.\n";
    const path = writeRules(cwd, userContent);
    launchProtocol(cwd);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(userContent);
    expect(isHq2GeneratedAgyRules(userContent)).toBe(false);
  });

  it("is a no-op when no rules file exists", () => {
    const cwd = tempCwd();
    expect(() => launchProtocol(cwd)).not.toThrow();
    expect(existsSync(join(cwd, AGY_SESSION_RULES_PATH))).toBe(false);
  });
});
