import type { ChildProcess } from "node:child_process";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { afterEach, describe, expect, it } from "vitest";
import { formatSystemPromptPreview } from "../src/cli/index.js";
import { AgyHarnessAdapter } from "../src/daemon/harnesses/agy.js";
import { CODEX_SAFE_COMMANDS_RULE } from "../src/daemon/harnesses/codex.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { buildHq2SkillMarkdown } from "../src/daemon/skill-install.js";
import type { RenderedSystemPromptPreview, RestartAgentsForPromptResult } from "../src/shared/protocol.js";
import {
  classifySystemPromptCategory,
  loadAllSystemPrompts,
  renderSystemPromptBody,
  validateAgentSystemPromptTemplate,
} from "../src/shared/templates.js";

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

  constructor() {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        queueMicrotask(() => {
          this.stdout.write(
            `${JSON.stringify({
              type: "result",
              subtype: "success",
              session_id: "claude-sid-sys-prompt",
              result: "ok",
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

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

describe("Unified agent-system-prompt template & conditionals", () => {
  it("supports nested and sequential {{#if}} blocks with clean blank-line collapsing", () => {
    const tpl = [
      "Header{{#if role}} ({{role}}){{/if}}.",
      "{{#if outer}}",
      "Outer start",
      "{{#if inner}}",
      "Inner line: {{inner}}",
      "{{/if}}",
      "Outer end",
      "{{/if}}",
      "{{#if optA}}",
      "Opt A: {{optA}}",
      "{{/if}}",
      "",
      "{{#if optB}}",
      "Opt B: {{optB}}",
      "{{/if}}",
      "Footer",
    ].join("\n");

    const allOn = renderSystemPromptBody(tpl, {
      role: "lead",
      outer: "1",
      inner: "yes",
      optA: "alpha",
      optB: "beta",
    });
    expect(allOn).toBe(
      "Header (lead).\nOuter start\nInner line: yes\nOuter end\nOpt A: alpha\n\nOpt B: beta\nFooter",
    );

    const innerOff = renderSystemPromptBody(tpl, {
      role: "",
      outer: "1",
      inner: "",
      optA: "",
      optB: "beta",
    });
    expect(innerOff).toBe("Header.\nOuter start\nOuter end\n\nOpt B: beta\nFooter");

    const outerOff = renderSystemPromptBody(tpl, {
      role: undefined,
      outer: "",
      inner: "ignored",
      optA: "",
      optB: "",
    });
    expect(outerOff).toBe("Header.\n\nFooter");
  });

  it("classifies all built-in system prompts into the 3 explicit categories", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-cat-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const prompts = loadAllSystemPrompts({ hq2Home: tmp });
    const byCat = {
      "agent-prompt": prompts.filter((p) => p.category === "agent-prompt").map((p) => p.name),
      "agent-message": prompts.filter((p) => p.category === "agent-message").map((p) => p.name),
      "board-notice": prompts.filter((p) => p.category === "board-notice").map((p) => p.name),
    };

    expect(byCat["agent-prompt"]).toEqual(
      expect.arrayContaining([
        "agent-system-prompt",
        "assistant",
        "standalone-board-rules",
        "codex-team-rules",
      ]),
    );
    expect(byCat["agent-message"]).toEqual(
      expect.arrayContaining([
        "board-wakeup",
        "board-wakeup-batch",
        "join-team",
        "join-team-fallback",
        "resume-boot",
        "resume-crash",
        "quota-reset-resume",
        "import-standalone",
      ]),
    );
    expect(byCat["board-notice"]).toEqual(
      expect.arrayContaining([
        "board-notice-joined",
        "board-notice-left",
        "board-notice-moved",
        "board-notice-removed",
        "quota-team-notice",
      ]),
    );
    expect(classifySystemPromptCategory("custom-plugin-notice", "board-notice")).toBe("board-notice");
  });

  it("validates critical routing elements in agent-system-prompt.md", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-val-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const builtin = loadAllSystemPrompts({ hq2Home: tmp }).find((p) => p.name === "agent-system-prompt")!;
    expect(builtin).toBeDefined();
    expect(builtin.category).toBe("agent-prompt");

    const ok = validateAgentSystemPromptTemplate(builtin.rawContent);
    expect(ok.valid).toBe(true);
    expect(ok.missing).toEqual([]);

    const missingMentionRule = validateAgentSystemPromptTemplate(
      "---\nname: agent-system-prompt\n---\nYou are {{agent.profile}}. Run {{hq2.cli}} peers.",
    );
    expect(missingMentionRule.valid).toBe(false);
    expect(missingMentionRule.missing).toContain("@hq2/<profile> mention rule");

    const missingAll = validateAgentSystemPromptTemplate("---\nname: agent-system-prompt\n---\nHello world");
    expect(missingAll.valid).toBe(false);
    expect(missingAll.missing).toEqual(
      expect.arrayContaining(["@hq2/<profile> mention rule", "{{agent.profile}}", "{{hq2.cli}}"]),
    );
  });
});

describe("Daemon unified prompt assembly, delegation preference, fail-safe & RPCs", () => {
  it("renders delegation rule ONLY in Git repos, orders sections properly, and keeps helpers/assistant separate", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-prompt-repo-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const hq2Home = join(tmp, ".hq2");
    const gitRepo = join(tmp, "repo");
    const nonGitDir = join(tmp, "plain-dir");
    initTempGitRepo(gitRepo);
    mkdirSync(nonGitDir, { recursive: true });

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

    // 1. Team agent in a Git repo -> includes delegation rule, shared team context, and team cooperation rules
    const { team } = await daemon.createTeam({
      name: "alpha",
      cwd: gitRepo,
      templateName: "jam",
      context: "Use strict TypeScript everywhere.",
      slots: [],
    });
    const repoAgent = await daemon.addTeamMember({
      teamId: team.id,
      name: "neon",
      harness: "claude",
      role: "lead",
    });

    const repoPreview = (await daemon.handleRpcRequest("session.getSystemPrompt", {
      target: repoAgent.id,
    })) as RenderedSystemPromptPreview;

    expect(repoPreview.kind).toBe("agent");
    expect(repoPreview.templateSource).toBe("builtin");
    expect(repoPreview.appliesNote).toContain("next launch");
    expect(repoPreview.routingSafeguardApplied).toBeUndefined();
    expect(repoPreview.sections.map((s) => s.label)).toEqual([
      "IDENTITY & RULES",
      "SHARED TEAM CONTEXT",
      "TEAM COOPERATION & ROLE",
    ]);

    const full = repoPreview.fullText;
    const idxIdentity = full.indexOf("hq2 Identity:");
    const idxThreads = full.indexOf("- Threads & channel communication:");
    const idxArtifacts = full.indexOf("- Artifacts for human review:");
    const idxDelegate = full.indexOf("- Prefer delegating implementation (ephemeral helpers):");
    const idxContext = full.indexOf("## Shared Team Context (alpha)");
    const idxTeamRules = full.indexOf("Collective Jam");
    expect(idxIdentity).toBeGreaterThanOrEqual(0);
    expect(idxThreads).toBeGreaterThan(idxIdentity);
    expect(idxArtifacts).toBeGreaterThan(idxThreads);
    expect(idxDelegate).toBeGreaterThan(idxArtifacts);
    expect(idxContext).toBeGreaterThan(idxDelegate);
    expect(idxTeamRules).toBeGreaterThan(idxContext);
    expect(full).toContain("Do small few-line edits, quick read-only checks, or work that needs your live session yourself.");

    // Verify the actual spawned Claude process receives the exact same prompt
    await daemon.sendInputToSession(repoAgent.id, "ping");
    await new Promise((r) => setTimeout(r, 30));
    const sysIdx = spawnedArgs[0]!.indexOf("--append-system-prompt");
    expect(spawnedArgs[0]![sysIdx + 1]).toBe(repoPreview.fullText);

    // 2. Standalone agent in a non-Git folder -> NO delegation rule
    const nonGitAgent = await daemon.createSession({
      name: "miles",
      harness: "claude",
      cwd: nonGitDir,
    });
    const nonGitPreview = await daemon.getSessionSystemPromptPreview(nonGitAgent.id);
    expect(nonGitPreview.fullText).toContain("hq2 Identity:");
    expect(nonGitPreview.fullText).not.toContain("Prefer delegating implementation");
    expect(nonGitPreview.fullText).not.toContain("spawn \"<brief>\"");

    // 3. Codex team session -> folds codex-team-rules once without duplicating + preview includes Codex extras
    const codexAgent = await daemon.addTeamMember({
      teamId: team.id,
      name: "ella",
      harness: "codex",
    });
    const codexPreview = await daemon.getSessionSystemPromptPreview(codexAgent.id);
    expect(codexPreview.sections.map((s) => s.label)).toEqual(
      expect.arrayContaining([
        "IDENTITY & RULES",
        "HARNESS EXTRAS (codex-team-rules)",
        "HARNESS EXTRAS (codex)",
      ]),
    );
    expect(codexPreview.fullText).toContain(CODEX_SAFE_COMMANDS_RULE);
    // Ensure codex-team-rules text appears exactly once
    const codexRuleNeedle = "You are permitted to run `vercel board` and `hq2` coordination commands";
    expect(codexPreview.fullText.split(codexRuleNeedle).length - 1).toBe(1);

    // 4. Ephemeral helper keeps its dedicated prompt branch (never gets persistent agent delegation prompt)
    const spawnedWork = await daemon.spawnWork({
      callerSessionId: repoAgent.id,
      brief: "Add unit test",
      title: "unit test",
    });
    const workPreview = await daemon.getSessionSystemPromptPreview(spawnedWork.sessionId);
    expect(workPreview.kind).toBe("work");
    expect(workPreview.sections[0]!.label).toBe("EPHEMERAL HELPER RULES");
    expect(workPreview.fullText).toContain("Ephemeral Work Session");
    expect(workPreview.fullText).not.toContain("hq2 Identity:");
    expect(workPreview.fullText).not.toContain("Prefer delegating implementation");

    // 5. Assistant keeps its dedicated prompt branch
    await daemon.updateConfig({ assistant: { enabled: true, harness: "claude" } });
    const assistant = await daemon.ensureAssistantSession();
    const asstPreview = await daemon.getSessionSystemPromptPreview(assistant.id);
    expect(asstPreview.kind).toBe("assistant");
    expect(asstPreview.sections[0]!.label).toBe("ASSISTANT SYSTEM PROMPT");
    expect(asstPreview.fullText).toContain("hq2 Assistant");
    expect(asstPreview.fullText).not.toContain("Prefer delegating implementation");

    // 6. Restart running persistent agents RPC restarts idle persistent sessions only (skips work, assistant, and busy turns)
    const restartRes = (await daemon.handleRpcRequest(
      "session.restartAllForPrompt",
      {},
    )) as RestartAgentsForPromptResult;
    expect(restartRes.failed).toEqual([]);
    expect(restartRes.restarted).toEqual(expect.arrayContaining(["neon", "miles"]));
    const ellaHandled =
      restartRes.restarted.includes("ella") ||
      Boolean(restartRes.skipped?.some((s) => s.name === "ella" && s.reason === "currently working"));
    expect(ellaHandled).toBe(true);
    expect(restartRes.restarted).not.toContain("assistant");
    expect(restartRes.restarted.some((n) => n.startsWith("work-"))).toBe(false);
  });

  it("enforces runtime routing fail-safe when a user override deletes @hq2/<profile> or preview CLI binding", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-preview-safeguard-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    // Naming dir with `hq2-preview` activates preview mode (isPreviewHq2Home)
    const previewHome = join(tmp, "hq2-preview-test");
    const repoDir = join(tmp, "repo");
    initTempGitRepo(repoDir);

    // Write a bad user override that deletes @hq2/<profile>, {{agent.profile}}, and {{hq2.cli}}
    const sysDir = join(previewHome, "templates", "system");
    mkdirSync(sysDir, { recursive: true });
    writeFileSync(
      join(sysDir, "agent-system-prompt.md"),
      "---\nname: agent-system-prompt\nkind: system\ncategory: agent-prompt\ndescription: Broken custom prompt\n---\nJust be helpful and write clean code.\n",
    );

    const daemon = new Hq2Daemon({
      hq2Home: previewHome,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });

    const { team } = await daemon.createTeam({ name: "ops", cwd: repoDir, slots: [] });
    const member = await daemon.addTeamMember({
      teamId: team.id,
      name: "fable",
      harness: "claude",
    });

    const preview = await daemon.getSessionSystemPromptPreview(member.id);
    expect(preview.templateSource).toBe("user");
    expect(preview.routingSafeguardApplied).toBe(true);
    expect(preview.sections.some((s) => s.id === "routing-safeguard")).toBe(true);
    expect(preview.fullText).toContain("hq2 Routing (required):");
    expect(preview.fullText).toContain(`@hq2/${member.boardProfile}`);
    expect(preview.fullText).toContain("@hq2/<profile>");
    expect(preview.fullText).toContain(daemon.getAgentCliCommand());

    // Verify CLI formatter surfaces the safeguard warning and labelled sections
    const formatted = formatSystemPromptPreview(preview);
    expect(formatted).toContain("WARNING: Routing safeguard was auto-appended");
    expect(formatted).toContain("=== IDENTITY & RULES (user");
    expect(formatted).toContain("=== ROUTING SAFEGUARD (required) (runtime) ===");
  });

  it("deduplicates persistentRules in Agy protocol mode while preserving interactive rules file", () => {
    const agy = new AgyHarnessAdapter();
    const session = {
      id: "s-agy-dedup",
      name: "miles",
      host: "local",
      harness: "agy" as const,
      settings: { permissions: "auto" as const },
      cwd: "/tmp/work",
      tmuxSession: "hq2-miles",
      desiredState: "running" as const,
      status: "completed" as const,
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      persistentRules: "hq2 Identity: miles",
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };

    const proto = agy.buildProtocolCommand({
      session,
      prompt: "hi",
      persistentRules: "hq2 Identity: miles",
      socketPath: "/tmp/hq2.sock",
    });
    expect(proto.acpConfig?.systemPromptAppend).toBe("hq2 Identity: miles");
    expect(proto.preLaunchFiles?.map((f) => f.relativePath)).not.toContain(
      ".agents/rules/hq2-session.md",
    );
    expect(proto.preLaunchFiles?.map((f) => f.relativePath)).toContain(".agents/hooks.json");

    // Interactive tmux launch still writes .agents/rules/hq2-session.md
    const interactive = agy.buildStartCommand({
      hq2SessionId: session.id,
      name: session.name,
      cwd: session.cwd,
      settings: session.settings,
      persistentRules: "hq2 Identity: miles",
      isTeamSession: false,
      socketPath: "/tmp/hq2.sock",
    });
    expect(interactive.preLaunchFiles?.map((f) => f.relativePath)).toContain(
      ".agents/rules/hq2-session.md",
    );
  });

  it("preserves standalone-board-rules.md and codex-team-rules.md overrides inside the unified prompt and preview", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-overrides-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const hq2Home = join(tmp, ".hq2");
    const repoDir = join(tmp, "repo");
    initTempGitRepo(repoDir);

    const sysDir = join(hq2Home, "templates", "system");
    mkdirSync(sysDir, { recursive: true });
    writeFileSync(
      join(sysDir, "standalone-board-rules.md"),
      "---\nname: standalone-board-rules\nkind: system\ndescription: Custom standalone rule\n---\nCUSTOM_STANDALONE_RULE for {{agent.profile}}\n",
    );
    writeFileSync(
      join(sysDir, "codex-team-rules.md"),
      "---\nname: codex-team-rules\nkind: system\ndescription: Custom codex rule\n---\nCUSTOM_CODEX_TEAM_RULE for {{agent.profile}}\n",
    );
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({ board: { scope: "acme", name: "eng" } }),
    );

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });

    const solo = await daemon.createSession({
      name: "solo",
      harness: "claude",
      cwd: repoDir,
    });
    const soloPreview = await daemon.getSessionSystemPromptPreview(solo.id);
    expect(soloPreview.sections.map((s) => s.label)).toContain("STANDALONE BOARD RULES");
    expect(soloPreview.fullText).toContain(`CUSTOM_STANDALONE_RULE for ${solo.boardProfile}`);

    const { team } = await daemon.createTeam({ name: "beta", cwd: repoDir, slots: [] });
    const codexMember = await daemon.addTeamMember({
      teamId: team.id,
      name: "stan",
      harness: "codex",
    });
    const codexPreview = await daemon.getSessionSystemPromptPreview(codexMember.id);
    expect(codexPreview.sections.map((s) => s.label)).toContain("HARNESS EXTRAS (codex-team-rules)");
    expect(codexPreview.fullText).toContain(`CUSTOM_CODEX_TEAM_RULE for ${codexMember.boardProfile}`);
    // Must not be duplicated
    expect(codexPreview.fullText.split("CUSTOM_CODEX_TEAM_RULE").length - 1).toBe(1);
  });

  it("documents writing a good helper brief in SKILL.md", () => {
    const skill = buildHq2SkillMarkdown();
    expect(skill).toContain("Writing a good helper brief");
    expect(skill).toContain("hq2 spawn");
    expect(skill).toContain("acceptance check");
  });
});

describe("CLI hq2 prompt show / edit / reset", () => {
  const cliEntry = resolve("src/cli/index.ts");

  it("refuses hq2 prompt edit and hq2 prompt reset inside agent and assistant sessions", () => {
    for (const sub of ["edit", "reset"]) {
      const agentRes = spawnSync("bun", ["run", cliEntry, "prompt", sub], {
        encoding: "utf8",
        env: { ...process.env, HQ2_SESSION_ID: "sess-123" },
      });
      expect(agentRes.status).not.toBe(0);
      expect(agentRes.stderr).toMatch(/Refused to run `hq2 prompt (edit|reset)`/);

      const asstRes = spawnSync("bun", ["run", cliEntry, "prompt", sub], {
        encoding: "utf8",
        env: { ...process.env, HQ2_SESSION_KIND: "assistant" },
      });
      expect(asstRes.status).not.toBe(0);
      expect(asstRes.stderr).toMatch(/Refused to run `hq2 prompt (edit|reset)`/);
    }
  });

  it("runs hq2 prompt show <agent> in labelled, --raw, and --json modes even from inside an agent session", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-cli-prompt-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const hq2Home = join(tmp, ".hq2");
    const repoDir = join(tmp, "repo");
    initTempGitRepo(repoDir);

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.shutdown());

    const { team } = await daemon.createTeam({
      name: "core",
      cwd: repoDir,
      context: "Keep API backwards-compatible.",
      slots: [],
    });
    const member = await daemon.addTeamMember({
      teamId: team.id,
      name: "nova",
      harness: "claude",
    });

    const env = {
      ...process.env,
      HQ2_HOME: hq2Home,
      HQ2_SOCKET: daemon.socketPath,
      HQ2_SESSION_ID: member.id,
    };

    const labelled = await execFileAsync("bun", ["run", cliEntry, "prompt", "show", "core/nova"], {
      encoding: "utf8",
      env,
    });
    expect(labelled.stdout).toContain("Agent: core/nova");
    expect(labelled.stdout).toContain("=== IDENTITY & RULES");
    expect(labelled.stdout).toContain("=== SHARED TEAM CONTEXT");
    expect(labelled.stdout).toContain("Prefer delegating implementation (ephemeral helpers):");

    const raw = await execFileAsync(
      "bun",
      ["run", cliEntry, "prompt", "show", "core/nova", "--raw"],
      { encoding: "utf8", env },
    );
    expect(raw.stdout).toContain("hq2 Identity: You are `core/nova`");
    expect(raw.stdout).not.toContain("=== IDENTITY & RULES");

    const json = await execFileAsync(
      "bun",
      ["run", cliEntry, "prompt", "show", "core/nova", "--json"],
      { encoding: "utf8", env },
    );
    const parsed = JSON.parse(json.stdout) as RenderedSystemPromptPreview;
    expect(parsed.sessionId).toBe(member.id);
    expect(parsed.sections.length).toBeGreaterThanOrEqual(2);
    expect(parsed.fullText.trim()).toBe(raw.stdout.trim());

    // session.restartAllForPrompt refuses agent/assistant/work callers (operator-only)
    await expect(
      daemon.handleRpcRequest("session.restartAllForPrompt", { callerSessionId: member.id }),
    ).rejects.toThrow(/Refused to run `session\.restartAllForPrompt` from an agent session/);
    await expect(
      daemon.handleRpcRequest("session.restartAllForPrompt", { callerSessionKind: "assistant" }),
    ).rejects.toThrow(/Refused to run `session\.restartAllForPrompt` from an agent session/);

    // restartAllSessionsForPrompt restarts idle running persistent agents and safely skips working/waiting/attached agents
    const busyMember = await daemon.addTeamMember({
      teamId: team.id,
      name: "lyra",
      harness: "claude",
    });
    const attachedMember = await daemon.addTeamMember({
      teamId: team.id,
      name: "orion",
      harness: "claude",
    });
    const waitingMember = await daemon.addTeamMember({
      teamId: team.id,
      name: "vega",
      harness: "claude",
    });
    const internalSessions = (daemon as unknown as { state: { sessions: Array<{ id: string; status: string; attachedClients: number }> } }).state.sessions;
    internalSessions.find((s) => s.id === busyMember.id)!.status = "working";
    internalSessions.find((s) => s.id === attachedMember.id)!.attachedClients = 1;
    internalSessions.find((s) => s.id === waitingMember.id)!.status = "waiting_for_input";

    const restartRes = await daemon.restartAllSessionsForPrompt();
    expect(restartRes.restarted).toEqual(["nova"]);
    expect(restartRes.skipped?.map((s) => s.name).sort()).toEqual(["lyra", "orion", "vega"]);
    expect(restartRes.failed).toEqual([]);
  });
});
