import type { ChildProcess } from "node:child_process";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatSystemPromptPreview } from "../src/cli/index.js";
import { AgyHarnessAdapter } from "../src/daemon/harnesses/agy.js";
import { CODEX_SAFE_COMMANDS_RULE } from "../src/daemon/harnesses/codex.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { AcpProtocolDriver } from "../src/daemon/protocol/acp-driver.js";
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
    const idxArtifacts = full.indexOf("- Artifacts (immutable review snapshots):");
    const idxPages = full.indexOf("- Living Pages (co-authored evolving drafts):");
    const idxDelegate = full.indexOf("- Prefer delegating implementation (ephemeral helpers):");
    const idxContext = full.indexOf("## Shared Team Context (alpha)");
    const idxTeamRules = full.indexOf("Collective Jam");
    expect(idxIdentity).toBeGreaterThanOrEqual(0);
    expect(idxThreads).toBeGreaterThan(idxIdentity);
    expect(idxArtifacts).toBeGreaterThan(idxThreads);
    expect(idxPages).toBeGreaterThan(idxArtifacts);
    expect(idxDelegate).toBeGreaterThan(idxPages);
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

  it("matches the legacy hard-coded persistent prompt verbatim line-by-line except for the upgraded delegation line", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-legacy-parity-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const hq2Home = join(tmp, ".hq2");
    const repoDir = join(tmp, "repo");
    const nonGitDir = join(tmp, "plain");
    initTempGitRepo(repoDir);
    mkdirSync(nonGitDir, { recursive: true });

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    const cli = daemon.getAgentCliCommand();
    const previewMode = Boolean((daemon as unknown as { previewMode?: boolean }).previewMode);
    const previewSnippet = previewMode
      ? ` PREVIEW MODE: Always run hq2 commands using the bound command \`${cli}\` (NEVER bare \`hq2\` from PATH) — e.g. \`${cli} board reply <id> "..."\`, \`${cli} artifact publish ...\`, \`${cli} peers\`.`
      : "";

    const { team } = await daemon.createTeam({
      name: "parity",
      cwd: repoDir,
      templateName: "jam",
      context: "Keep shipping clean diffs.",
      slots: [],
    });
    const gitAgent = await daemon.addTeamMember({
      teamId: team.id,
      name: "fable",
      harness: "claude",
      role: "lead",
    });

    const gitPreview = await daemon.getSessionSystemPromptPreview(gitAgent.id);
    const expectedIdentityBlock = [
      `hq2 Identity: You are \`parity/fable\` (profile \`${gitAgent.boardProfile}\`, Board mention \`@hq2/${gitAgent.boardProfile}\`, role \`lead\`, team \`parity\`, mode \`jam\` in \`#${team.boardChannel}\`).${previewSnippet} Load the \`hq2\` skill (\`${cli} peers\`, \`${cli} send\`, \`${cli} broadcast\`, \`${cli} peek\`, \`${cli} decision\`, \`${cli} notify\`, \`${cli} artifact\`) whenever you need to inspect the org chart, publish artifacts, or message other agents. If the user asks you to notify them later about specific events, run \`${cli} notify request --reason "<what you will notify about>"\` immediately in that turn so they can approve notification access once while at the terminal, then run \`${cli} notify "<msg>"\` when the event occurs.`,
      `- Threads & channel communication: Discuss all work on the channel as replies inside the originating thread (\`${cli} board reply <threadId> "..."\` or \`${cli} send <peer> --thread <threadId> "..."\`); start a new top-level thread only for a genuinely new subject. Never rely on hidden DMs for work. On Board posts/replies, always mention hq2 agents as \`@hq2/<profile>\` (never \`@<vercel-user>/<profile>\` or bare \`@<profile>\`, and ignore Vercel CLI's "names no one here" warning) — only explicitly \`@hq2/<profile>\`-mentioned agents are woken (unaddressed updates stay quiet for others to read later).`,
      `- Artifacts (immutable review snapshots): When asking the human to review a finished snapshot of work (diffs, walkthroughs, verification reports, screenshots), publish an artifact into the work thread (\`${cli} artifact publish --thread <threadId> ...\`), state what feedback you need, and revise the same artifact in place (\`--revise\`) on subsequent passes.`,
      `- Living Pages (co-authored evolving drafts): For collaborative prose, outlines, specs, plans, diagrams, or typed tables that teammates or the human will co-edit over time, use the thread's 1:1 Living Page via \`page_read\` / \`page_apply({ threadId: "<threadId>", ... })\` / \`page_run\` (or \`${cli} page apply --json-stdin\`) per the \`hq2\` skill. Status questions, quick Q&A, and progress updates need only a plain thread reply (keep the Page unmaterialized). The user's explicit surface choice always takes precedence.`,
      `- Prefer delegating implementation (ephemeral helpers): When work can be handed off in this Git repo, prefer handing implementation work (writing or changing code, long builds or test runs) to an hq2 helper via \`${cli} spawn "<brief>" [--title "..."] [--model <m>] [--effort low|medium|high|xhigh|max]\` (use lighter effort/model for smaller checks; give each helper a clear goal, scope/files, and acceptance check). Stay free to think, coordinate, and review; verify returned changes before merging, and close helpers with \`${cli} spawn done <id>\` when finished (follow up with \`${cli} spawn send <id> "<more>"\`, inspect with \`${cli} spawn list\`, stop with \`${cli} spawn stop <id>\`). Do small few-line edits, quick read-only checks, or work that needs your live session yourself.`,
    ].join("\n");

    const expectedFull = [
      expectedIdentityBlock,
      `## Shared Team Context (parity)\n\nKeep shipping clean diffs.`,
      gitAgent.persistentRules!.trim(),
    ].join("\n\n");

    expect(gitPreview.fullText).toBe(expectedFull);
    // Labelled preview preserves every single line of fullText in order
    const formatted = formatSystemPromptPreview(gitPreview);
    for (const line of gitPreview.fullText.split("\n")) {
      if (line.trim()) expect(formatted).toContain(line);
    }

    // Non-Git standalone agent matches lines 1-3 verbatim and omits the delegation line
    const plainAgent = await daemon.createSession({
      name: "solo-plain",
      harness: "claude",
      cwd: nonGitDir,
    });
    const plainPreview = await daemon.getSessionSystemPromptPreview(plainAgent.id);
    const expectedPlain = [
      `hq2 Identity: You are \`solo-plain\` (profile \`${plainAgent.boardProfile}\`, Board mention \`@hq2/${plainAgent.boardProfile}\`, standalone).${previewSnippet} Load the \`hq2\` skill (\`${cli} peers\`, \`${cli} send\`, \`${cli} broadcast\`, \`${cli} peek\`, \`${cli} decision\`, \`${cli} notify\`, \`${cli} artifact\`) whenever you need to inspect the org chart, publish artifacts, or message other agents. If the user asks you to notify them later about specific events, run \`${cli} notify request --reason "<what you will notify about>"\` immediately in that turn so they can approve notification access once while at the terminal, then run \`${cli} notify "<msg>"\` when the event occurs.`,
      `- Threads & channel communication: Discuss all work on the channel as replies inside the originating thread (\`${cli} board reply <threadId> "..."\` or \`${cli} send <peer> --thread <threadId> "..."\`); start a new top-level thread only for a genuinely new subject. Never rely on hidden DMs for work. On Board posts/replies, always mention hq2 agents as \`@hq2/<profile>\` (never \`@<vercel-user>/<profile>\` or bare \`@<profile>\`, and ignore Vercel CLI's "names no one here" warning) — only explicitly \`@hq2/<profile>\`-mentioned agents are woken (unaddressed updates stay quiet for others to read later).`,
      `- Artifacts (immutable review snapshots): When asking the human to review a finished snapshot of work (diffs, walkthroughs, verification reports, screenshots), publish an artifact into the work thread (\`${cli} artifact publish --thread <threadId> ...\`), state what feedback you need, and revise the same artifact in place (\`--revise\`) on subsequent passes.`,
      `- Living Pages (co-authored evolving drafts): For collaborative prose, outlines, specs, plans, diagrams, or typed tables that teammates or the human will co-edit over time, use the thread's 1:1 Living Page via \`page_read\` / \`page_apply({ threadId: "<threadId>", ... })\` / \`page_run\` (or \`${cli} page apply --json-stdin\`) per the \`hq2\` skill. Status questions, quick Q&A, and progress updates need only a plain thread reply (keep the Page unmaterialized). The user's explicit surface choice always takes precedence.`,
    ].join("\n");
    expect(plainPreview.fullText).toBe(expectedPlain);
  });

  it("preserves acknowledged queued human DMs and queued wakeups through idle prompt refresh", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-queue-refresh-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const d = new Hq2Daemon({
      hq2Home: tmp,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    const s = await d.createSession({ name: "test-reader", harness: "claude", cwd: tmp });
    const daemon = d as unknown as {
      state: { sessions: Array<Record<string, unknown>> };
      tmux: { killSession: () => Promise<void>; hasSession: () => Promise<boolean> };
      protocolManager: { getQueuedCount: (id: string) => number };
    };
    const session = daemon.state.sessions.find((x) => x.id === s.id)!;
    Object.assign(session, {
      runtimeMode: "interactive",
      attachedClients: 0,
      status: "completed",
      desiredState: "running",
    });
    vi.spyOn(daemon.tmux, "killSession").mockResolvedValue(undefined);
    vi.spyOn(daemon.tmux, "hasSession").mockResolvedValue(false);

    const receipt = await d.sendInputToSession(s.id, "Please check the acceptance test", {
      delivery: "queue",
      textOnly: true,
      source: { kind: "human" },
    });
    expect(receipt.queued).toBe(true);
    expect(daemon.protocolManager.getQueuedCount(s.id)).toBe(1);

    const result = await d.restartAllSessionsForPrompt();
    expect(result.restarted).not.toContain(s.name);
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: s.name, reason: "queued messages pending delivery" }),
      ]),
    );
    expect(daemon.protocolManager.getQueuedCount(s.id)).toBe(1);
  });

  it("preserves custom conditional text and section ordering identically in raw and labelled previews", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-custom-cond-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const sys = join(tmp, "templates", "system");
    mkdirSync(sys, { recursive: true });
    writeFileSync(
      join(sys, "agent-system-prompt.md"),
      [
        "---",
        "name: agent-system-prompt",
        "kind: system",
        "---",
        "@hq2/{{agent.profile}}. Address others with @hq2/<profile>. Use {{hq2.cli}}.",
        "{{#if team.context}}Council instruction: verify in staging first.",
        "{{team.context}}",
        "Post-context closing note.",
        "{{/if}}",
      ].join("\n"),
    );

    const d = new Hq2Daemon({
      hq2Home: tmp,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    const { team } = await d.createTeam({
      name: "test-team",
      cwd: tmp,
      context: "Support both versions.",
      slots: [],
    });
    const s = await d.addTeamMember({ teamId: team.id, name: "reader", harness: "claude" });
    const preview = await d.getSessionSystemPromptPreview(s.id);
    const formatted = formatSystemPromptPreview(preview);

    const beforePhrase = "Council instruction: verify in staging first.";
    const contextPhrase = "Support both versions.";
    const afterPhrase = "Post-context closing note.";

    expect(preview.fullText).toContain(beforePhrase);
    expect(preview.fullText).toContain(afterPhrase);
    expect(formatted).toContain(beforePhrase);
    expect(formatted).toContain(contextPhrase);
    expect(formatted).toContain(afterPhrase);
    expect(formatted.indexOf(beforePhrase)).toBeLessThan(formatted.indexOf(contextPhrase));
    expect(formatted.indexOf(contextPhrase)).toBeLessThan(formatted.indexOf(afterPhrase));
  });

  it("supplies the edited systemPromptAppend metadata on ACP session/resume fallback", async () => {
    const append = "Use the reviewed acceptance checklist.";
    const driver = new AcpProtocolDriver({
      cwd: "/tmp",
      resumeSessionId: "prior",
      acpConfig: { systemPromptAppend: append },
      callbacks: { onSessionId: () => {}, onModel: () => {} },
    } as unknown as ConstructorParameters<typeof AcpProtocolDriver>[0]) as unknown as {
      rpc: { request: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>> };
      runHandshake: () => Promise<void>;
    };
    const seen = new Map<string, Record<string, unknown>>();
    driver.rpc = {
      request: async (method, params) => {
        seen.set(method, params);
        if (method === "session/load") throw new Error("load unsupported");
        return { sessionId: "prior" };
      },
    };
    await driver.runHandshake();
    const loadMeta = seen.get("session/load")?._meta as
      | { antigravity?: { systemPrompt?: { append?: string } } }
      | undefined;
    const resumeMeta = seen.get("session/resume")?._meta as
      | { antigravity?: { systemPrompt?: { append?: string } } }
      | undefined;
    expect(loadMeta?.antigravity?.systemPrompt?.append).toBe(append);
    expect(resumeMeta?.antigravity?.systemPrompt?.append).toBe(append);
  });

  it("checks live eligibility on the owning remote daemon before restarting remote sessions", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "hq2-remote-hub-"));
    const hostDir = mkdtempSync(join(tmpdir(), "hq2-remote-host-"));
    cleanups.push(() => rmSync(hubDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(hostDir, { recursive: true, force: true }));

    const hub = new Hq2Daemon({
      hq2Home: hubDir,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    const host = new Hq2Daemon({
      hq2Home: hostDir,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });

    const s = await host.createSession({ name: "remote-reader", harness: "claude", cwd: hostDir });
    const remote = host as unknown as {
      state: { sessions: Array<Record<string, unknown>> };
      tmux: { hasSession: () => Promise<boolean>; killSession: () => Promise<void> };
    };
    const local = hub as unknown as {
      remoteSnapshots: Map<string, unknown>;
      remoteProxies: Map<string, { call: (method: string, args?: Record<string, unknown>) => Promise<unknown> }>;
    };
    const live = remote.state.sessions.find((x) => x.id === s.id)!;
    Object.assign(live, {
      desiredState: "running",
      status: "completed",
      runtimeMode: "protocol",
      attachedClients: 0,
    });

    // Hub caches a stale snapshot showing completed, then remote transitions to waiting_for_input
    local.remoteSnapshots.set("test-host", structuredClone(host.getSnapshot()));
    live.status = "waiting_for_input";
    vi.spyOn(remote.tmux, "hasSession").mockResolvedValue(false);
    vi.spyOn(remote.tmux, "killSession").mockResolvedValue(undefined);

    const methods: string[] = [];
    local.remoteProxies.set("test-host", {
      call: async (method, args) => {
        methods.push(method);
        return host.handleRpcRequest(method, args ?? {});
      },
    });

    const result = await hub.restartAllSessionsForPrompt();
    expect(methods).toContain("session.restartAllForPrompt");
    expect(methods).not.toContain("session.stop");
    expect(live.status).toBe("waiting_for_input");
    expect(result.restarted).toHaveLength(0);
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "remote-reader", reason: "waiting for approval or input" }),
      ]),
    );
  });
});
