import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgyHarnessAdapter } from "../src/daemon/harnesses/agy.js";
import { ClaudeHarnessAdapter } from "../src/daemon/harnesses/claude.js";
import { CodexHarnessAdapter } from "../src/daemon/harnesses/codex.js";
import { GrokHarnessAdapter } from "../src/daemon/harnesses/grok.js";
import {
  mergeAgyHooksFile,
  mergeCodexHooksFile,
} from "../src/daemon/harnesses/hooks-install.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import {
  detectPermissionPromptFromPane,
  inferModelFromPane,
  inferSessionStateFromPane,
} from "../src/daemon/hooks-receiver.js";
import {
  discoverAllExternalSessions,
  resolveImportCollisionPolicy,
} from "../src/daemon/importer.js";
import type { AgentSession } from "../src/shared/protocol.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Per-harness flag & environment translation", () => {
  const baseCtx = {
    hq2SessionId: "hq2-sess-1",
    name: "miles",
    cwd: "/work/app",
    isTeamSession: true,
    socketPath: "/tmp/hq2d.sock",
    prompt: "Implement billing meter",
    persistentRules: "Always coordinate in #hq/billing",
    settings: {
      model: "opus",
      effort: "high" as const,
      permissions: "auto" as const,
      subagents: "off" as const,
      swarmsAndWorkflows: "off" as const,
    },
  };

  it("maps Claude Code flags, hooks, team vercel board allow, and fork import", () => {
    const claude = new ClaudeHarnessAdapter();
    const start = claude.buildStartCommand(baseCtx);
    expect(start.argv).toContain("--session-id");
    expect(start.preassignedSessionId).toBeTruthy();
    expect(start.argv).toContain("--model");
    expect(start.argv).toContain("opus");
    expect(start.argv).toContain("--effort");
    expect(start.argv).toContain("high");
    expect(start.argv).toContain("--permission-mode");
    expect(start.argv).toContain("auto");
    expect(start.argv).toContain("--disallowedTools");
    expect(start.argv).toContain("Agent");
    expect(start.argv).toContain("--allowedTools");
    expect(start.argv).toContain("Bash(vercel board *)");
    expect(start.argv).toContain("--append-system-prompt");
    expect(start.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBe("0");
    expect(start.env.CLAUDE_CODE_DISABLE_WORKFLOWS).toBe("1");
    expect(start.env.HQ2_SESSION_ID).toBe("hq2-sess-1");

    // Verify hooks JSON injected via --settings
    const settingsIdx = start.argv.indexOf("--settings");
    const parsedSettings = JSON.parse(start.argv[settingsIdx + 1]!) as { hooks: Record<string, unknown> };
    expect(Object.keys(parsedSettings.hooks)).toEqual(
      expect.arrayContaining(["SessionStart", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop"]),
    );

    const forked = claude.buildImportCommand({
      ...baseCtx,
      title: "Original architecture chat",
      originalSessionId: "orig-uuid-1",
      fork: true,
    });
    expect(forked.argv).toContain("--resume");
    expect(forked.argv).toContain("orig-uuid-1");
    expect(forked.argv).toContain("--fork-session");
    expect(forked.argv).toContain("-n");
    expect(forked.argv).toContain("Original architecture chat");
    expect(forked.preassignedSessionId).not.toBe("orig-uuid-1");
  });

  it("maps Antigravity (agy) flags, pre-launch rules & hooks files", () => {
    const agy = new AgyHarnessAdapter();
    const start = agy.buildStartCommand(baseCtx);
    expect(start.argv).toContain("--mode");
    expect(start.argv).toContain("auto");
    expect(start.argv).toContain("-i");
    const settingsIdx = start.argv.indexOf("--settings");
    const parsed = JSON.parse(start.argv[settingsIdx + 1]!) as {
      permissions: { allow: string[]; deny: string[] };
    };
    expect(parsed.permissions.allow).toContain("command(vercel board)");
    expect(parsed.permissions.deny).toEqual(
      expect.arrayContaining(["invoke_subagent", "define_subagent", "swarm", "run_workflow"]),
    );
    expect(start.preLaunchFiles?.map((f) => f.relativePath)).toEqual(
      expect.arrayContaining([".agents/rules/hq2-session.md", ".agents/hooks.json"]),
    );
  });

  it("maps Grok Build flags, env, and fork import", () => {
    const grok = new GrokHarnessAdapter();
    const start = grok.buildStartCommand(baseCtx);
    expect(start.argv).toContain("-s");
    expect(start.argv).toContain("-m");
    expect(start.argv).toContain("--permission-mode");
    expect(start.argv).toContain("--no-subagents");
    expect(start.argv).toContain("--allow");
    expect(start.argv).toContain("Bash(vercel board *)");
    expect(start.argv).toContain("--rules");
    expect(start.env.GROK_WORKFLOWS).toBe("0");
    expect(start.env.GROK_GOAL).toBe("0");

    const forked = grok.buildImportCommand({
      ...baseCtx,
      originalSessionId: "grok-orig",
      fork: true,
    });
    expect(forked.argv).toContain("-r");
    expect(forked.argv).toContain("grok-orig");
    expect(forked.argv).toContain("--fork-session");
  });

  it("maps Codex CLI flags, developer_instructions, and fork subcommand", () => {
    const codex = new CodexHarnessAdapter("/tmp/fake-home");
    const start = codex.buildStartCommand(baseCtx);
    expect(start.argv.slice(0, 3)).toEqual(["codex", "-C", "/work/app"]);
    expect(start.argv).toContain("--approve-for-me");
    expect(start.argv).not.toContain("-s");
    expect(start.argv).toContain("sandbox_workspace_write.network_access=true");
    const writableArg = start.argv.find((a) => a.startsWith("sandbox_workspace_write.writable_roots="));
    expect(writableArg).toBeDefined();
    expect(writableArg).toContain("/tmp");
    expect(writableArg).toContain("com.vercel.cli");
    expect(start.argv).toContain("multi_agent");
    expect(start.argv).toContain("multi_agent_v2");
    expect(start.argv.some((a) => a.startsWith("developer_instructions="))).toBe(true);

    const readOnly = codex.buildStartCommand({
      ...baseCtx,
      settings: { ...baseCtx.settings, permissions: "plan" },
    });
    expect(readOnly.argv).not.toContain("sandbox_workspace_write.network_access=true");

    const forked = codex.buildImportCommand({
      ...baseCtx,
      originalSessionId: "codex-orig",
      fork: true,
    });
    expect(forked.argv.slice(0, 3)).toEqual(["codex", "fork", "codex-orig"]);
  });
});

describe("External session discovery & live-PID collision protection", () => {
  it("discovers sessions across claude, agy, grok, and codex fixture stores", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "hq2-home-"));
    tempDirs.push(fakeHome);

    // 1. Claude fixture (live PID = current process.pid)
    const claudeProj = join(fakeHome, ".claude", "projects", "-work-app");
    mkdirSync(claudeProj, { recursive: true });
    mkdirSync(join(fakeHome, ".claude", "sessions"), { recursive: true });
    writeFileSync(
      join(claudeProj, "11111111-1111-4111-8111-111111111111.jsonl"),
      `${JSON.stringify({ cwd: "/work/app", gitBranch: "feat/pay", type: "user", message: { content: "Design billing schema" } })}\n`,
    );
    writeFileSync(
      join(fakeHome, ".claude", "sessions", "live.json"),
      JSON.stringify({ pid: process.pid, sessionId: "11111111-1111-4111-8111-111111111111" }),
    );

    // 2. Agy fixture
    const agyBrain = join(fakeHome, ".gemini", "antigravity-cli", "brain", "22222222-2222-4222-8222-222222222222");
    mkdirSync(agyBrain, { recursive: true });
    writeFileSync(
      join(agyBrain, "metadata.json"),
      JSON.stringify({ workspace: "/work/app", title: "Audit webhooks", status: "idle" }),
    );

    // 3. Grok fixture
    const grokSess = join(fakeHome, ".grok", "sessions", encodeURIComponent("/work/app"), "grok-sess-3");
    mkdirSync(grokSess, { recursive: true });
    writeFileSync(
      join(grokSess, "meta.json"),
      JSON.stringify({ cwd: "/work/app", title: "Refactor queue" }),
    );

    // 4. Codex fixture
    const codexDir = join(fakeHome, ".codex", "sessions", "2026", "11", "28");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout-2026-33333333-3333-4333-8333-333333333333.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "33333333-3333-4333-8333-333333333333", cwd: "/work/app", git: { branch: "main" } },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "user_message", message: "Write unit tests" },
        }),
      ].join("\n"),
    );

    const registry = new HarnessRegistry(fakeHome);
    const found = await discoverAllExternalSessions(registry, { host: "local" });

    const byHarness = new Map(found.map((c) => [c.harness, c]));
    expect(byHarness.get("claude")?.isLiveElsewhere).toBe(true);
    expect(byHarness.get("claude")?.title).toBe("Design billing schema");
    expect(byHarness.get("agy")?.title).toBe("Audit webhooks");
    expect(byHarness.get("grok")?.title).toBe("Refactor queue");
    expect(byHarness.get("codex")?.title).toBe("Write unit tests");

    // Collision policy forces fork when live elsewhere
    const decision = resolveImportCollisionPolicy({
      candidate: byHarness.get("claude"),
    });
    expect(decision.shouldFork).toBe(true);
    expect(decision.warning).toMatch(/forking/i);
  });

  it("extracts real session titles across Claude, Codex, Grok, and Agy and hides Agy subagents", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "hq2-titles-"));
    tempDirs.push(fakeHome);

    // 1. Claude: tail custom-title in a >200KB transcript + sessions/*.json name + ai-title
    const claudeProj = join(fakeHome, ".claude", "projects", "-work-app");
    mkdirSync(claudeProj, { recursive: true });
    mkdirSync(join(fakeHome, ".claude", "sessions"), { recursive: true });

    const fillerLines = Array.from({ length: 1200 }, (_, i) =>
      JSON.stringify({
        type: "assistant",
        message: { content: `padding-${i}-${"x".repeat(200)}` },
      }),
    );
    writeFileSync(
      join(claudeProj, "aaaa1111-1111-4111-8111-111111111111.jsonl"),
      [
        JSON.stringify({
          cwd: "/work/app",
          gitBranch: "main",
          type: "user",
          message: { content: "Long raw first message that should not be the title" },
        }),
        ...fillerLines,
        JSON.stringify({ type: "ai-title", aiTitle: "Auto AI title" }),
        JSON.stringify({ type: "custom-title", customTitle: "Expect2 onboarding" }),
      ].join("\n"),
    );
    writeFileSync(
      join(claudeProj, "aaaa2222-2222-4222-8222-222222222222.jsonl"),
      JSON.stringify({
        cwd: "/work/app",
        type: "user",
        message: { content: "Build me a teleprompter app" },
      }),
    );
    writeFileSync(
      join(fakeHome, ".claude", "sessions", "named.json"),
      JSON.stringify({
        pid: 999999,
        sessionId: "aaaa2222-2222-4222-8222-222222222222",
        name: "Teleprompt",
      }),
    );

    const claudeFound = await new ClaudeHarnessAdapter(fakeHome).discoverExternalSessions();
    const claudeById = new Map(claudeFound.map((c) => [c.sessionId, c]));
    expect(claudeById.get("aaaa1111-1111-4111-8111-111111111111")?.title).toBe("Expect2 onboarding");
    expect(claudeById.get("aaaa2222-2222-4222-8222-222222222222")?.title).toBe("Teleprompt");

    // 2. Codex: session_index.jsonl thread_name (last wins) + fallback plugin-tag stripping
    const codexDir = join(fakeHome, ".codex", "sessions", "2026", "11", "29");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(fakeHome, ".codex", "session_index.jsonl"),
      [
        JSON.stringify({ id: "bbbb1111-1111-4111-8111-111111111111", thread_name: "Old title" }),
        JSON.stringify({
          id: "bbbb1111-1111-4111-8111-111111111111",
          thread_name: "Find missing WhatsApp group members",
        }),
      ].join("\n"),
    );
    writeFileSync(
      join(codexDir, "rollout-indexed.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "bbbb1111-1111-4111-8111-111111111111", cwd: "/work/app" },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "user_message",
            message: "[@Computer](plugin://computer-use@openai-bundled) check this spreadsheet",
          },
        }),
      ].join("\n"),
    );
    writeFileSync(
      join(codexDir, "rollout-unindexed.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "bbbb2222-2222-4222-8222-222222222222", cwd: "/work/app" },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "user_message",
            message:
              "[@Computer](plugin://computer-use@openai-bundled) [@Browser](plugin://browser@openai-bundled) inspect logs",
          },
        }),
      ].join("\n"),
    );

    writeFileSync(
      join(codexDir, "rollout-subagent.jsonl"),
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: "bbbb3333-3333-4333-8333-333333333333",
          parent_thread_id: "bbbb1111-1111-4111-8111-111111111111",
          cwd: "/work/app",
          source: { subagent: { other: "guardian" } },
        },
      }),
    );

    const codexFound = await new CodexHarnessAdapter(fakeHome).discoverExternalSessions();
    const codexById = new Map(codexFound.map((c) => [c.sessionId, c]));
    expect(codexById.get("bbbb1111-1111-4111-8111-111111111111")?.title).toBe(
      "Find missing WhatsApp group members",
    );
    expect(codexById.get("bbbb2222-2222-4222-8222-222222222222")?.title).toBe("inspect logs");
    expect(codexById.has("bbbb3333-3333-4333-8333-333333333333")).toBe(false);

    // 3. Grok: pretty-printed multi-line summary.json
    const grokSess = join(
      fakeHome,
      ".grok",
      "sessions",
      encodeURIComponent("/work/app"),
      "01a2193e-97df-7d31-9053-10c95ef55604",
    );
    mkdirSync(grokSess, { recursive: true });
    writeFileSync(
      join(grokSess, "summary.json"),
      JSON.stringify(
        {
          info: { id: "01a2193e-97df-7d31-9053-10c95ef55604", cwd: "/private/tmp/ide2-review" },
          generated_title: "Add formatByteSize helper, await ide2 review",
          session_summary: "Add formatByteSize helper, await ide2 review",
          head_branch: "feat/demo-review-helper",
          updated_at: "2026-11-26T19:05:11.946623Z",
        },
        null,
        2,
      ),
    );

    const grokFound = await new GrokHarnessAdapter(fakeHome).discoverExternalSessions();
    expect(grokFound).toHaveLength(1);
    expect(grokFound[0]?.title).toBe("Add formatByteSize helper, await ide2 review");
    expect(grokFound[0]?.cwd).toBe("/private/tmp/ide2-review");
    expect(grokFound[0]?.gitBranch).toBe("feat/demo-review-helper");

    // 4. Agy: titled CLI conversations + untitled user chat fallback + subagent exclusion
    const brainRoot = join(fakeHome, ".gemini", "antigravity-cli", "brain");
    const subagentLogs = join(
      brainRoot,
      "d44fe61a-e76b-4fd8-8b7f-9d6c813e444e",
      ".system_generated",
      "logs",
    );
    mkdirSync(subagentLogs, { recursive: true });
    writeFileSync(
      join(subagentLogs, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>sender=c287f459</SYSTEM_MESSAGE>",
      })}\n`,
    );

    const untitledUserLogs = join(
      brainRoot,
      "cccc3333-3333-4333-8333-333333333333",
      ".system_generated",
      "logs",
    );
    mkdirSync(untitledUserLogs, { recursive: true });
    writeFileSync(
      join(untitledUserLogs, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nFix broken pagination in sidebar\n</USER_REQUEST>",
      })}\n`,
    );

    const fakeAgyCliOutput = [
      "Saved conversations: 4 (total 10.0 MB)",
      "",
      "ID                                    SIZE      MODIFIED          STATUS  TITLE",
      "425a1046-86df-4009-99ea-8266282bfe28  22.7 MB   2026-11-29 12:16  active  HQ2 Spec and Design",
      "d44fe61a-e76b-4fd8-8b7f-9d6c813e444e  2.5 MB    2026-11-26 12:15  idle    (untitled)",
      "cccc3333-3333-4333-8333-333333333333  1.1 MB    2026-11-29 12:10  idle    (untitled)",
      "eeee4444-4444-4444-8444-444444444444  0.5 MB    2026-11-25 09:00  idle    (untitled)",
    ].join("\n");

    const agyFound = await new AgyHarnessAdapter(
      fakeHome,
      async () => fakeAgyCliOutput,
    ).discoverExternalSessions();
    const agyById = new Map(agyFound.map((c) => [c.sessionId, c]));

    expect(agyById.get("425a1046-86df-4009-99ea-8266282bfe28")?.title).toBe("HQ2 Spec and Design");
    expect(agyById.get("425a1046-86df-4009-99ea-8266282bfe28")?.isLiveElsewhere).toBe(true);
    expect(agyById.get("cccc3333-3333-4333-8333-333333333333")?.title).toBe(
      "Fix broken pagination in sidebar",
    );
    // Internal subagent and bare untitled rows are filtered out
    expect(agyById.has("d44fe61a-e76b-4fd8-8b7f-9d6c813e444e")).toBe(false);
    expect(agyById.has("eeee4444-4444-4444-8444-444444444444")).toBe(false);
  });
});

describe("Non-Claude hook installers & pane state inference", () => {
  it("merges Codex and Antigravity hooks non-destructively and idempotently", async () => {
    const { readFileSync } = await import("node:fs");
    const tmp = mkdtempSync(join(tmpdir(), "hq2-hooks-"));
    tempDirs.push(tmp);

    // 1. Codex: preserve existing user hook and stay idempotent
    const codexHooksPath = join(tmp, "codex-hooks.json");
    writeFileSync(
      codexHooksPath,
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "/custom/cc-status" }] }],
        },
      }),
    );
    mergeCodexHooksFile(codexHooksPath, "/usr/local/bin/hq2");
    mergeCodexHooksFile(codexHooksPath, "/usr/local/bin/hq2");
    const codexOut = JSON.parse(readFileSync(codexHooksPath, "utf8")) as {
      hooks: Record<string, unknown[]>;
    };
    expect(codexOut.hooks.Stop).toHaveLength(2);
    expect(JSON.stringify(codexOut.hooks.Stop)).toContain("/custom/cc-status");
    expect(JSON.stringify(codexOut.hooks.PermissionRequest)).toContain(
      "internal hook-event --harness codex --event PermissionRequest",
    );

    // 2. Agy: named "hq2" hook with PreInvocation, grouped PostToolUse, Stop, no PreToolUse
    const agyHooksPath = join(tmp, "agy-hooks.json");
    writeFileSync(
      agyHooksPath,
      JSON.stringify({
        "user-linter": { Stop: [{ type: "command", command: "./lint.sh" }] },
        hooks: {
          Stop: [{ command: "hq2 internal hook-event --harness agy --event Stop" }],
        },
      }),
    );
    mergeAgyHooksFile(agyHooksPath, "/usr/local/bin/hq2");
    const agyOut = JSON.parse(readFileSync(agyHooksPath, "utf8")) as Record<string, Record<string, unknown>>;
    expect(agyOut["user-linter"]).toBeDefined();
    expect(agyOut.hooks).toBeUndefined();
    expect(agyOut.hq2?.PreInvocation).toBeDefined();
    expect(agyOut.hq2?.PostToolUse).toBeDefined();
    expect(agyOut.hq2?.Stop).toBeDefined();
    expect(agyOut.hq2?.PreToolUse).toBeUndefined();
  });

  it("accurately classifies Codex and Agy panes without false waiting_for_input triggers", () => {
    const codexIdle = [
      "Note: the user can Approve with [y/n] in the test fixture.",
      "Worked for 1m 57s • 13:26",
      "› Ask Codex to do anything",
      "GPT-6.2-Astra medium · ~/git/expect2-ide",
      "← for agents · ? for shortcuts                     ⚠ 9 warnings · f2 to view",
    ].join("\n");
    expect(inferSessionStateFromPane(codexIdle).status).toBe("completed");

    const agyIdle = [
      "Done with audit.",
      "────────────────────────────────────────",
      "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      "────────────────────────────────────────",
      "? for shortcuts                                      auto · Gemini 4 Neon · high",
    ].join("\n");
    expect(inferSessionStateFromPane(agyIdle).status).toBe("completed");

    const agyWorking = [
      "⠋ Thinking… (esc to cancel)",
      "? for shortcuts                                      auto · Gemini 4 Neon · high",
    ].join("\n");
    expect(inferSessionStateFromPane(agyWorking).status).toBe("working");

    const trustDialog = [
      "Quick safety check: Is this a project you created or one you trust?",
      "❯ No, exit",
      "  Yes, I trust this folder",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    expect(inferSessionStateFromPane(trustDialog).status).toBe("waiting_for_input");
  });

  // Grok CLI 1.0.116 full-screen TUI, captured from real panes. The boxed `❯`
  // prompt and model label show in every state, so only the footer and the
  // activity line separate a finished turn from a running one.
  describe("Grok CLI panes", () => {
    const banner = [
      "Help improve Grok                                   [Opt out] [Opt in]",
      "Off by default. Opt-in to allow SpaceXSI to retain coding data, e.g., prompts, traces, & metrics.",
      "Read Terms and Privacy Policy.",
    ];
    const box = (label: string) => [
      "╭──────────────────────────────────────────────────────╮",
      "│ ❯                                                    │",
      `╰─────────────────────────────────────── ${label} ─╯`,
    ];
    const idleFooter = "Shift+Tab:mode  │  Ctrl+x:shortcuts";
    const workingFooter = "Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts";

    it("treats a finished turn as completed, even when the reply says something is still running", () => {
      const pane = [
        "     Worked for 10s",
        "  ┃  ◆ Recap",
        "  ┃  We finished every research-agent wave with none still running.",
        ...banner,
        ...box("Grok 4.7 (medium) · auto-review"),
        idleFooter,
      ].join("\n");
      expect(inferSessionStateFromPane(pane).status).toBe("completed");
      expect(detectPermissionPromptFromPane(pane).detected).toBe(false);
    });

    it.each([
      { name: "waiting for the model", activity: "   ⠋ Waiting for response… 0.0s          0.0s ⇣1.33k [stop]", footer: workingFooter },
      { name: "thinking", activity: "   ⠴ Thinking… 0.1s          6.3s ⇣2.28k [stop]", footer: workingFooter },
      {
        name: "running a tool",
        activity: "   ⠸ Sleep 8 seconds then echo done… 2.3s          10s ⇣28.7k [↓][stop]",
        footer: "Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+b:send to bg  │  Ctrl+x:shortcuts",
      },
    ])("keeps a running turn working while $name", ({ activity, footer }) => {
      const pane = ["   ❯ Run the shell command", activity, ...banner, ...box("Grok 4.7 (medium) · auto-review"), footer].join("\n");
      expect(inferSessionStateFromPane(pane).status).toBe("working");
    });

    it("keeps a running turn working from the footer alone when the activity line is off the tail", () => {
      const pane = [
        "   ⠴ Thinking… 0.1s          6.3s ⇣2.28k [stop]",
        ...banner,
        "An extra notice row",
        "Another notice row",
        "A third notice row",
        ...box("Grok 4.7 (medium)"),
        workingFooter,
      ].join("\n");
      expect(inferSessionStateFromPane(pane).status).toBe("working");
    });

    it("keeps a blocking wait working", () => {
      const pane = ["◎  1 command still running · send a message to interrupt", ...box("Grok 4.7 (medium)"), idleFooter].join("\n");
      expect(inferSessionStateFromPane(pane).status).toBe("working");
    });
  });

  // Codex TUI approval_overlay snapshots (command, network, and additional permissions).
  it.each([
    {
      title: "Would you like to run the following command?",
      body: "$ cat /tmp/readme.txt",
      choices: ["› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)"],
      detail: "$ cat /tmp/readme.txt",
    },
    {
      title: 'Do you want to approve network access to "example.com"?',
      body: "Reason: network request blocked",
      choices: ["  1. Yes, just this once (y)", "› 2. Yes, and allow this host for this conversation (a)"],
      detail: 'Do you want to approve network access to "example.com"?',
    },
    {
      title: "Would you like to grant these permissions?",
      body: "Reason: need workspace access",
      choices: ["› 1. Yes, grant these permissions for this turn (y)", "  2. No, continue without permissions (d)"],
      detail: "Would you like to grant these permissions?",
    },
  ])("keeps a native Codex approval waiting: $title", ({ title, body, choices, detail }) => {
    const pane = ["$ echo previous", title, body, ...choices, "Press enter to confirm or esc to cancel"].join("\n");
    expect(inferSessionStateFromPane(pane)).toEqual({ status: "waiting_for_input", detail });
  });

  it("resumes a Claude session whose transcript is on disk even if hq2 never recorded a finished turn", () => {
    // A daemon restart during the first turn leaves harnessSessionPersisted unset while Claude
    // already wrote <id>.jsonl; `--session-id <id>` would then fail with "already in use".
    const fakeHome = mkdtempSync(join(tmpdir(), "hq2-claude-first-turn-"));
    tempDirs.push(fakeHome);
    const projDir = join(fakeHome, ".claude", "projects", "-work-repo");
    mkdirSync(projDir, { recursive: true });
    const adapter = new ClaudeHarnessAdapter(fakeHome);
    const sid = "4c1e2d3f-0000-4aaa-8bbb-123456789abc";
    const session: AgentSession = {
      id: "hq2-work-1",
      name: "helper",
      host: "local",
      harness: "claude",
      settings: { permissions: "auto" },
      cwd: "/work/repo",
      tmuxSession: "hq2-work-helper",
      harnessSessionId: sid,
      desiredState: "running",
      status: "crashed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };

    // No transcript yet: a fresh start with the preassigned id.
    expect(adapter.buildProtocolCommand({ session, prompt: "go", socketPath: "/tmp/hq2.sock" }).argv).toContain("--session-id");

    writeFileSync(join(projDir, `${sid}.jsonl`), JSON.stringify({ type: "user" }) + "\n", "utf8");
    for (const argv of [
      adapter.buildProtocolCommand({ session, prompt: "continue", socketPath: "/tmp/hq2.sock" }).argv,
      adapter.buildResumeCommand({ session, socketPath: "/tmp/hq2.sock" }).argv,
    ]) {
      expect(argv).toContain("--resume");
      expect(argv).toContain(sid);
      expect(argv).not.toContain("--session-id");
    }
  });

  it("falls back to --session-id when Claude transcript .jsonl does not exist on disk yet", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "hq2-claude-unpersisted-"));
    tempDirs.push(fakeHome);
    const projDir = join(fakeHome, ".claude", "projects", "-work-repo");
    mkdirSync(projDir, { recursive: true });

    const adapter = new ClaudeHarnessAdapter(fakeHome);
    const sid = "61d3415d-65ab-4ba7-832d-21362017dc12";
    const baseSession: AgentSession = {
      id: "hq2-sess-1",
      name: "builder",
      host: "local",
      harness: "claude",
      settings: { permissions: "auto" },
      cwd: "/work/repo",
      tmuxSession: "hq2-team-builder-1",
      harnessSessionId: sid,
      harnessSessionPersisted: true,
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };

    // Before <sid>.jsonl exists on disk -> MUST use --session-id, never --resume!
    const resumeBefore = adapter.buildResumeCommand({
      session: baseSession,
      socketPath: "/tmp/hq2.sock",
    });
    expect(resumeBefore.argv).toContain("--session-id");
    expect(resumeBefore.argv).toContain(sid);
    expect(resumeBefore.argv).not.toContain("--resume");

    const protoBefore = adapter.buildProtocolCommand({
      session: baseSession,
      prompt: "hello",
      socketPath: "/tmp/hq2.sock",
    });
    expect(protoBefore.argv).toContain("--session-id");
    expect(protoBefore.argv).toContain(sid);
    expect(protoBefore.argv).not.toContain("--resume");

    // Once <sid>.jsonl is written on disk -> MUST use --resume!
    writeFileSync(join(projDir, `${sid}.jsonl`), JSON.stringify({ type: "user" }) + "\n", "utf8");
    const resumeAfter = adapter.buildResumeCommand({
      session: baseSession,
      socketPath: "/tmp/hq2.sock",
    });
    expect(resumeAfter.argv).toContain("--resume");
    expect(resumeAfter.argv).toContain(sid);
    expect(resumeAfter.argv).not.toContain("--session-id");

    const protoAfter = adapter.buildProtocolCommand({
      session: baseSession,
      prompt: "hello",
      socketPath: "/tmp/hq2.sock",
    });
    expect(protoAfter.argv).toContain("--resume");
    expect(protoAfter.argv).toContain(sid);
    expect(protoAfter.argv).not.toContain("--session-id");
  });

  it("extracts active LLM models from Agy/Codex/Claude panes and Claude/Codex transcripts", () => {
    expect(
      inferModelFromPane("? for shortcuts      auto · Gemini 4 Neon · high", "agy"),
    ).toBe("Gemini 4 Neon");
    expect(
      inferModelFromPane("GPT-6.2-Astra medium · ~/git/expect2-ide", "codex"),
    ).toBe("GPT-6.2-Astra");
    expect(
      inferModelFromPane("Opus 4.6 · /workspace", "claude"),
    ).toBe("Opus 4.6");

    const fakeHome = mkdtempSync(join(tmpdir(), "hq2-model-meta-"));
    tempDirs.push(fakeHome);
    const claudeProj = join(fakeHome, ".claude", "projects", "-work-repo");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      join(claudeProj, "sess-c1.jsonl"),
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5" } }) + "\n",
      "utf8",
    );
    const claudeMeta = new ClaudeHarnessAdapter(fakeHome).detectSessionMetadata({
      id: "1",
      name: "lead",
      host: "local",
      harness: "claude",
      settings: {},
      cwd: "/work/repo",
      tmuxSession: "hq2-1",
      harnessSessionId: "sess-c1",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-11-30T00:00:00.000Z",
      lastActivityAt: "2026-11-30T00:00:00.000Z",
    });
    expect(claudeMeta?.model).toBe("claude-opus-5-5");
    expect(claudeMeta?.lastMessageAt).toBeTruthy();

    const codexDir = join(fakeHome, ".codex", "sessions", "2026", "11", "30");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout-sess-x1.jsonl"),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-astra" } }) + "\n",
      "utf8",
    );
    const codexMeta = new CodexHarnessAdapter(fakeHome).detectSessionMetadata({
      id: "2",
      name: "brent",
      host: "local",
      harness: "codex",
      settings: {},
      cwd: "/work/repo",
      tmuxSession: "hq2-2",
      harnessSessionId: "sess-x1",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-11-30T00:00:00.000Z",
      lastActivityAt: "2026-11-30T00:00:00.000Z",
    });
    expect(codexMeta?.model).toBe("gpt-6.2-astra");
    expect(codexMeta?.lastMessageAt).toBeTruthy();
  });
});
