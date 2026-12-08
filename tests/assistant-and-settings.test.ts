import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatOrgChart } from "../src/cli/index.js";
import {
  ensureAssistantGuides,
  evaluateAssistantCodeEditGuard,
} from "../src/daemon/assistant-guides.js";
import {
  redactBugReportText,
  resolveBugReportRepo,
  submitBugReportToGitHub,
} from "../src/daemon/bug-report.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import { appendLog, getDaemonLogPath, getTuiLogPath } from "../src/shared/logger.js";
import { loadAllSystemPrompts } from "../src/shared/templates.js";

class MockChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = Math.floor(Math.random() * 50_000) + 10_000;
  killed = false;
  kill(): boolean {
    this.killed = true;
    this.emit("close", 0, "SIGTERM");
    return true;
  }
}

const tempDirs: string[] = [];
const daemons: Hq2Daemon[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) {
    await d.shutdown();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("hq2 Assistant & code-edit authorization gate", () => {
  it("loads the built-in assistant system prompt and writes all 3 on-demand assistant guides", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-asst-guides-"));
    tempDirs.push(tmp);

    const sysPrompts = loadAllSystemPrompts({ hq2Home: tmp });
    const asstPrompt = sysPrompts.find((p) => p.name === "assistant");
    expect(asstPrompt).toBeDefined();
    expect(asstPrompt!.body).toContain("hq2 assistant request-code-edit");
    expect(asstPrompt!.body).toContain("hq2 diag");

    const guides = ensureAssistantGuides({
      hq2Home: tmp,
      sourceRepoPath: "/repo/hq2",
      boardFlags: "--scope acme --name eng",
    });
    expect(existsSync(guides.logsGuidePath)).toBe(true);
    expect(existsSync(guides.opsGuidePath)).toBe(true);
    expect(existsSync(guides.devGuidePath)).toBe(true);
    expect(readFileSync(guides.logsGuidePath, "utf8")).toContain("hq2d.log");
    expect(readFileSync(guides.opsGuidePath, "utf8")).toContain("HQ2_SESSION_KIND=assistant");
    expect(readFileSync(guides.devGuidePath, "utf8")).toContain("/repo/hq2");
  });

  it("hard-blocks PreToolUse writes to hq2 source repo without authorization and allows outside files & reads", () => {
    const sourceRepoPath = "/Users/dev/git/hq";

    // 1. Mutating Edit on hq2 source without grant -> DENY
    const deniedEdit = evaluateAssistantCodeEditGuard({
      payload: {
        hq2SessionId: "a1",
        harness: "claude",
        event: "PreToolUse",
        toolName: "Edit",
        toolInputPath: "/Users/dev/git/hq/src/tui/App.tsx",
      },
      sourceRepoPath,
      policy: "ask",
      grant: null,
    });
    expect(deniedEdit.decision).toBe("deny");
    expect(deniedEdit.reason).toContain("request-code-edit");

    // 2. Read tool on hq2 source without grant -> ALLOW
    const allowedRead = evaluateAssistantCodeEditGuard({
      payload: {
        hq2SessionId: "a1",
        harness: "claude",
        event: "PreToolUse",
        toolName: "Read",
        toolInputPath: "/Users/dev/git/hq/src/tui/App.tsx",
      },
      sourceRepoPath,
      policy: "ask",
      grant: null,
    });
    expect(allowedRead.decision).toBe("allow");

    // 3. Edit outside hq2 source (e.g. ~/.hq2/templates/custom.md) -> ALLOW
    const allowedOutside = evaluateAssistantCodeEditGuard({
      payload: {
        hq2SessionId: "a1",
        harness: "claude",
        event: "PreToolUse",
        toolName: "Write",
        toolInputPath: "/Users/dev/.hq2/templates/custom.md",
      },
      sourceRepoPath,
      policy: "ask",
      grant: null,
    });
    expect(allowedOutside.decision).toBe("allow");

    // 4. Mutating Bash inside hq2 source without grant -> DENY
    const deniedBash = evaluateAssistantCodeEditGuard({
      payload: {
        hq2SessionId: "a1",
        harness: "claude",
        event: "PreToolUse",
        toolName: "Bash",
        toolCommand: "cd /Users/dev/git/hq && bun run build",
      },
      sourceRepoPath,
      policy: "ask",
      grant: null,
    });
    expect(deniedBash.decision).toBe("deny");

    // 5. Same Edit WITH active grant -> ALLOW
    const allowedWithGrant = evaluateAssistantCodeEditGuard({
      payload: {
        hq2SessionId: "a1",
        harness: "claude",
        event: "PreToolUse",
        toolName: "Edit",
        toolInputPath: "/Users/dev/git/hq/src/tui/App.tsx",
      },
      sourceRepoPath,
      policy: "ask",
      grant: { scope: "once", grantedAt: new Date().toISOString(), reason: "Add feature" },
    });
    expect(allowedWithGrant.decision).toBe("allow");

    // 6. Read-only policy ALWAYS denies even if grant were somehow set
    const deniedReadOnly = evaluateAssistantCodeEditGuard({
      payload: {
        hq2SessionId: "a1",
        harness: "claude",
        event: "PreToolUse",
        toolName: "Edit",
        toolInputPath: "/Users/dev/git/hq/src/tui/App.tsx",
      },
      sourceRepoPath,
      policy: "read-only",
      grant: { scope: "session", grantedAt: new Date().toISOString() },
    });
    expect(deniedReadOnly.decision).toBe("deny");
    expect(deniedReadOnly.reason).toContain("read-only");
  });

  it("checks each Activity consent ID at the RPC boundary before granting or publishing", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-asst-consent-"));
    tempDirs.push(hq2Home);
    const execGh = vi.fn(() => ({ ok: true, stdout: "test issue", stderr: "" }));
    const daemon = new Hq2Daemon({
      hq2Home, enableBoardPolling: false, enablePlugins: false, installGlobalHooks: false, execGh,
    });
    daemons.push(daemon);
    await daemon.updateConfig({ assistant: { sourceRepoPath: process.cwd() } });
    const edit = daemon.requestAssistantCodeEdit("Fix navigation");
    const report = daemon.requestAssistantBugReportSubmit({ title: "Navigation freezes", repo: "test/issues" });
    const snapshot = daemon.getAssistantSnapshot();
    const editId = snapshot.pendingCodeEditRequest!.id;
    const reportId = snapshot.pendingBugReportRequest!.id;
    const respondEdit = (requestId: string) =>
      daemon.handleRpcRequest("assistant.respondCodeEdit", { requestId, decision: "once" });
    const submitReport = (requestId: string) =>
      daemon.handleRpcRequest("assistant.respondBugReport", { requestId, decision: "submit" });

    await expect(respondEdit(reportId)).rejects.toThrow(/expired|replaced/);
    await expect(submitReport(editId)).rejects.toThrow(/expired|replaced/);
    expect(execGh).not.toHaveBeenCalled();
    expect(daemon.getAssistantSnapshot()).toMatchObject({
      pendingCodeEditRequest: { id: editId }, pendingBugReportRequest: { id: reportId }, codeEditGrant: null,
    });
    await respondEdit(editId);
    expect(await edit).toMatchObject({ approved: true, scope: "once" });
    await submitReport(reportId);
    expect(await report).toMatchObject({ submitted: true });
    await expect(respondEdit(editId)).rejects.toThrow(/expired|replaced/);
    await expect(submitReport(reportId)).rejects.toThrow(/expired|replaced/);
    expect(execGh).toHaveBeenCalledTimes(1);
  });

  it("snapshots simultaneous assistant harness requests and responds only to the requested ID", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-asst-harness-"));
    tempDirs.push(hq2Home);
    const child = new MockChild();
    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: () => child as unknown as ReturnType<SpawnProcessFn>,
    });
    daemons.push(daemon);
    await daemon.updateConfig({ assistant: { enabled: true, harness: "claude" } });
    const { id: sessionId } = await daemon.sendAssistantMessage("Inspect the repository");
    for (const id of ["first", "second"]) {
      child.stdout.write(JSON.stringify({
        type: "control_request",
        request_id: id,
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "git status" } },
      }) + "\n");
    }
    const pendingIds = () => daemon.getSnapshot().assistant?.session?.pendingInteractions?.map((p) => p.id) ?? [];
    await vi.waitFor(() => expect(pendingIds()).toEqual(["first", "second"]));
    expect(daemon.getSnapshot().sessions).toEqual([]);
    const reply = { sessionId, interactionId: "second", decision: "deny" as const };
    expect(await daemon.respondSessionInteraction(reply)).toEqual({ ok: true });
    expect(await daemon.respondSessionInteraction(reply)).toEqual({ ok: false });
    expect(pendingIds()).toEqual(["first"]);
    expect(await daemon.respondSessionInteraction({ ...reply, interactionId: "first" })).toEqual({ ok: true });
    expect(pendingIds()).toEqual([]);
  });

  it("manages assistant lifecycle in Hq2Daemon: isolated from peers, enforces PreToolUse & auto-relocks once grants, switches harnesses, and reports diagnostics", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-asst-daemon-"));
    tempDirs.push(tmp);
    const hq2Home = join(tmp, ".hq2");
    const fakeHqRepo = join(tmp, "hq2-src");
    mkdirSync(join(fakeHqRepo, "src"), { recursive: true });
    writeFileSync(join(fakeHqRepo, "package.json"), JSON.stringify({ name: "hq2" }));

    const spawnedEnvs: Array<Record<string, string | undefined>> = [];
    const spawnedArgs: string[][] = [];
    const spawnProtocolProcess: SpawnProcessFn = (_cmd, args, opts) => {
      spawnedArgs.push(args);
      spawnedEnvs.push(opts.env ?? {});
      const child = new MockChild();
      setTimeout(() => {
        child.stdout.write(
          `${JSON.stringify({
            type: "system",
            subtype: "init",
            session_id: "claude-asst-1",
            model: "claude-opus-5-5",
          })}\n`,
        );
        child.stdout.write(
          `${JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: "Checked hq2d.log — everything looks healthy." }] },
          })}\n`,
        );
        child.stdout.write(
          `${JSON.stringify({ type: "result", subtype: "success", result: "Done" })}\n`,
        );
      }, 15);
      return child as unknown as ReturnType<SpawnProcessFn>;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      spawnProtocolProcess,
    });
    daemons.push(daemon);

    // 1. Configure Assistant harness + sourceRepoPath via updateConfig
    const snapAfterCfg = await daemon.updateConfig({
      defaultHarness: "claude",
      assistant: {
        enabled: true,
        harness: "claude",
        codeEditPolicy: "ask",
        sourceRepoPath: fakeHqRepo,
      },
    });
    expect(snapAfterCfg.defaultHarness).toBe("claude");
    expect(snapAfterCfg.assistant?.config.harness).toBe("claude");
    expect(snapAfterCfg.assistant?.sourceRepoPath).toBe(fakeHqRepo);

    // 2. Send a message to the assistant -> spawns with HQ2_SESSION_KIND=assistant & hidden from fleet/peers!
    const asstSession = await daemon.sendAssistantMessage("Check hq2 logs");
    expect(asstSession.kind).toBe("assistant");
    expect(asstSession.harness).toBe("claude");
    await new Promise((r) => setTimeout(r, 40));

    expect(spawnedEnvs[0]?.HQ2_SESSION_KIND).toBe("assistant");
    expect(spawnedEnvs[0]?.HQ2_SESSION_ID).toBe(asstSession.id);
    const sysPromptIdx = spawnedArgs[0]!.indexOf("--append-system-prompt");
    expect(sysPromptIdx).toBeGreaterThan(-1);
    expect(spawnedArgs[0]![sysPromptIdx + 1]).toContain("hq2 Assistant");
    expect(spawnedArgs[0]![sysPromptIdx + 1]).toContain(fakeHqRepo);

    // Assistant is NOT in snapshot.sessions or `hq2 peers`!
    const liveSnap = daemon.getSnapshot();
    expect(liveSnap.sessions).toHaveLength(0);
    expect(liveSnap.assistant?.session?.id).toBe(asstSession.id);
    expect(formatOrgChart(liveSnap).text).not.toContain("hq2-assistant");

    // 3. PreToolUse hook blocks Edit inside fakeHqRepo BEFORE authorization
    const blockedHook = daemon.handleHookEvent({
      hq2SessionId: asstSession.id,
      harness: "claude",
      event: "PreToolUse",
      toolName: "Edit",
      toolInputPath: join(fakeHqRepo, "src", "cli.ts"),
    });
    expect(blockedHook.decision).toBe("deny");

    // reloadDaemonFromAssistant also rejects without active grant
    await expect(daemon.reloadDaemonFromAssistant()).rejects.toThrow(/requires an active code-edit/);

    // 4. Request code-edit authorization -> blocks until human approves ("once")
    const reqPromise = daemon.requestAssistantCodeEdit("Add new hotkey");
    expect(daemon.getSnapshot().assistant?.pendingCodeEditRequest?.reason).toBe("Add new hotkey");
    daemon.respondAssistantCodeEdit({ decision: "once" });
    const reqResult = await reqPromise;
    expect(reqResult.approved).toBe(true);
    expect(reqResult.scope).toBe("once");

    // Now PreToolUse ALLOWS Edit inside fakeHqRepo!
    const allowedHook = daemon.handleHookEvent({
      hq2SessionId: asstSession.id,
      harness: "claude",
      event: "PreToolUse",
      toolName: "Edit",
      toolInputPath: join(fakeHqRepo, "src", "cli.ts"),
    });
    expect(allowedHook.decision).toBeUndefined();

    // When the turn finishes (Stop hook -> completed), `"once"` grant auto-relocks!
    daemon.handleHookEvent({
      hq2SessionId: asstSession.id,
      harness: "claude",
      event: "Stop",
    });
    expect(daemon.getSnapshot().assistant?.codeEditGrant).toBeNull();
    const reblockedHook = daemon.handleHookEvent({
      hq2SessionId: asstSession.id,
      harness: "claude",
      event: "PreToolUse",
      toolName: "Edit",
      toolInputPath: join(fakeHqRepo, "src", "cli.ts"),
    });
    expect(reblockedHook.decision).toBe("deny");

    // 5. Switching assistant harness retires the old assistant session
    const switchedSnap = await daemon.updateConfig({
      assistant: { harness: "codex" },
    });
    expect(switchedSnap.assistant?.config.harness).toBe("codex");
    expect(switchedSnap.assistant?.session).toBeUndefined();

    // 6. Diagnostics includes log paths and recent errors from hq2d.log & tui.log
    appendLog(getDaemonLogPath(hq2Home), "error", "board", "Simulated 502 error");
    appendLog(getTuiLogPath(hq2Home), "warn", "tui", "Simulated render warning");
    const diag = daemon.getDiagnostics();
    expect((diag.recentDaemonErrors as string[]).some((l) => l.includes("Simulated 502 error"))).toBe(true);
    expect((diag.recentTuiErrors as string[]).some((l) => l.includes("Simulated render warning"))).toBe(true);
  });

  it("redacts secrets/paths/private identifiers and submits approved bug reports to expect2/hq2 via gh or browser fallback", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-bug-report-"));
    tempDirs.push(tmp);
    const hq2Home = join(tmp, ".hq2");

    // 1. Redactor strips tokens, home paths, emails, SSH targets, Vercel actor IDs, and custom private identifiers
    const fakeAnthropicKey = ["sk-ant-", "api03-secretvalue1234567890"].join("");
    const fakeGithubPat = ["ghp_", "1234567890abcdef1234567890abcdef"].join("");
    const raw = [
      "Error in /Users/alice/git/secret-app with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456",
      `ANTHROPIC_API_KEY=${fakeAnthropicKey}`,
      fakeGithubPat,
      "ssh alice@mini.tailnet · alice@example.com · vercel:user:AbcDef123456",
      "Board acme-private/secret-board failed",
    ].join("\n");
    const redacted = redactBugReportText(raw, {
      homeDir: "/Users/alice",
      sensitiveValues: [
        { value: "acme-private", replacement: "<redacted-board-scope>" },
        { value: "secret-board", replacement: "<redacted-board-name>" },
      ],
    });
    expect(redacted).not.toContain("/Users/alice");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain(fakeAnthropicKey);
    expect(redacted).not.toContain(fakeGithubPat);
    expect(redacted).not.toContain("alice@example.com");
    expect(redacted).not.toContain("alice@mini.tailnet");
    expect(redacted).not.toContain("AbcDef123456");
    expect(redacted).not.toContain("acme-private");
    expect(redacted).not.toContain("secret-board");

    // 2. Default repo resolves to expect2/hq2
    expect(resolveBugReportRepo()).toBe("expect2/hq2");
    expect(resolveBugReportRepo("https://github.com/expect2/hq2/issues")).toBe("expect2/hq2");

    // 3. Browser fallback works when `gh` fails
    const openedUrls: string[] = [];
    const fallbackRes = submitBugReportToGitHub({
      repo: "expect2/hq2",
      title: "Spinner stalls",
      body: "## Summary\n\nSpinner freezes on reconnect",
      execGh: () => ({ ok: false, stdout: "", stderr: "gh: not logged in" }),
      openBrowser: (u) => {
        openedUrls.push(u);
        return true;
      },
    });
    expect(fallbackRes.method).toBe("browser");
    expect(openedUrls[0]).toContain("https://github.com/expect2/hq2/issues/new?");
    expect(openedUrls[0]).toContain("Spinner+stalls");

    // 4. Full daemon draft -> review gate -> gh issue create submission flow
    const ghCalls: string[][] = [];
    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      execGh: (args) => {
        ghCalls.push(args);
        return { ok: true, stdout: "https://github.com/expect2/hq2/issues/42\n", stderr: "" };
      },
    });
    daemons.push(daemon);

    const submitPromise = daemon.requestAssistantBugReportSubmit({
      title: "Board 502 retry loops",
      summary: `Hit error in /Users/alice/git/hq with ${fakeGithubPat}`,
      codePointer: "src/daemon/board-router.ts:310",
    });

    const pending = daemon.getSnapshot().assistant?.pendingBugReportRequest;
    expect(pending).toBeDefined();
    expect(pending!.repo).toBe("expect2/hq2");
    expect(pending!.body).not.toContain("/Users/alice");
    expect(pending!.body).not.toContain(fakeGithubPat);
    expect(existsSync(pending!.filePath)).toBe(true);

    // Human approves in TUI -> submits via `gh issue create --repo expect2/hq2 ...`
    daemon.respondAssistantBugReport({ decision: "submit" });
    const submitted = await submitPromise;
    expect(submitted.submitted).toBe(true);
    expect(submitted.method).toBe("gh");
    expect(submitted.url).toBe("https://github.com/expect2/hq2/issues/42");
    expect(ghCalls[0]).toEqual(
      expect.arrayContaining(["issue", "create", "--repo", "expect2/hq2", "--title", "Board 502 retry loops"]),
    );
    expect(daemon.getSnapshot().assistant?.pendingBugReportRequest).toBeNull();
  });

  it("continues the existing Assistant session across daemon restarts/stops and never lets a superseded daemon unlink a newer daemon's socket", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-asst-persist-"));
    tempDirs.push(tmp);
    const hq2Home = join(tmp, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({ assistant: { enabled: true, harness: "claude" } }, null, 2),
      "utf8",
    );

    // 1. Daemon 1 creates the assistant session and persists harnessSessionId
    const d1 = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    daemons.push(d1);
    const created = await d1.ensureAssistantSession();
    created.harnessSessionId = "persisted-conv-999";
    created.harnessSessionPersisted = true;
    created.desiredState = "stopped";
    created.status = "stopped";
    (d1 as unknown as { saveState(): void }).saveState();

    // Even when stopped, ensureAssistantSession MUST continue the existing session (never reset/recreate!)
    const resumedSame = await d1.ensureAssistantSession();
    expect(resumedSame.id).toBe(created.id);
    expect(resumedSame.harnessSessionId).toBe("persisted-conv-999");
    expect(resumedSame.desiredState).toBe("running");
    expect(resumedSame.status).toBe("completed");

    // 2. Simulate daemon restart (new Hq2Daemon instance loading same state.json) -> continues exact same assistant session!
    const d2 = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    daemons.push(d2);
    const continued = await d2.ensureAssistantSession();
    expect(continued.id).toBe(created.id);
    expect(continued.harnessSessionId).toBe("persisted-conv-999");

    // 3. Simulate superseded daemon shutdown: pidPath belongs to a DIFFERENT pid -> MUST NOT delete socketPath or pidPath!
    const fakeSock = join(hq2Home, "hq2d.sock");
    const fakePid = join(hq2Home, "hq2d.pid");
    writeFileSync(fakeSock, "live-newer-socket", "utf8");
    writeFileSync(fakePid, `${process.pid + 12345}\n`, "utf8");
    (d1 as unknown as { ownsPidFile: boolean }).ownsPidFile = true;
    await d1.shutdown({ stopSessions: false });
    expect(existsSync(fakeSock)).toBe(true);
    expect(existsSync(fakePid)).toBe(true);
  });
});
