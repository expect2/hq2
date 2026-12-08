import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import {
  anonymizeId,
  categorizeToastMessage,
  clearAnalyticsData,
  formatAnalyticsReport,
  generateAnalyticsReport,
  getAnalyticsSaltPath,
  getAnalyticsStatus,
  isAnalyticsEnabled,
  readAnalyticsEvents,
  recordAnalyticsEvent,
  sanitizeAnalyticsEvent,
  type AnalyticsEventInput,
} from "../src/shared/analytics.js";
import { getHq2Paths } from "../src/shared/paths.js";
import type { DaemonEvent, DaemonSnapshot, HarnessProbeResult } from "../src/shared/protocol.js";
import { loadAllTemplatesAndPrompts } from "../src/shared/templates.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { SettingsModal, type SettingsModalProps } from "../src/tui/modals/SettingsModal.js";
import { Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const cleanups: Array<() => Promise<void> | void> = [];
const savedEnv = { ...process.env };

beforeEach(() => {
  delete process.env.HQ2_ANALYTICS;
  delete process.env.HQ2_THEME;
  delete process.env.HQ2_MOUSE;
  delete process.env.HQ2_REDUCED_MOTION;
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  process.env = { ...savedEnv };
});

function makeTempHome(prefix = "hq2-analytics-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;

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
    tmuxBin: "tmux",
    socketName: "hq2-analytics-test",
    listSessions: vi.fn(async () => []),
    hasSession: vi.fn(async () => false),
    createSession: vi.fn(async () => {}),
    killSession: vi.fn(async () => {}),
    sendText: vi.fn(async () => {}),
    capturePane: vi.fn(async () => ""),
    switchClient: vi.fn(async () => {}),
    ensureLayoutWindow: vi.fn(async () => {}),
    setWaitingBanner: vi.fn(async () => {}),
  } as unknown as TmuxController;
}

function makeTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hq2-analytics-repo-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("local analytics core — privacy, anonymization, rotation, and enablement", () => {
  it("strictly strips unknown keys, raw IDs, prompts, file paths, handles, and raw errors from disk and reports", () => {
    const home = makeTempHome();
    const paths = getHq2Paths(home);

    const sensitiveStrings = [
      "SUPER_SECRET_PROMPT_BODY",
      "/Users/alice/private/secret-repo/file.ts",
      "https://github.com/acme-corp/private-repo.git",
      "@alice_handle",
      "payments-secret-team",
      "my-secret-agent-name",
      "channel-secret-ops",
      "ECONNREFUSED secret.internal.corp:5432 password=hunter2",
      "custom-secret-harness-name",
      "my-secret-slash-arg",
      "secret-palette-target-id",
    ];

    // Record events loaded with forbidden extra keys and raw sensitive values
    recordAnalyticsEvent(
      {
        type: "nav.command",
        src: "tui",
        ui: "redesign",
        kind: "slash",
        command: "/team payments-secret-team my-secret-slash-arg",
        teamId: "payments-secret-team",
        sessionId: "my-secret-agent-name",
        threadId: "channel-secret-ops",
        harness: "custom-secret-harness-name",
        // Unknown keys that must be completely dropped:
        ...({
          prompt: "SUPER_SECRET_PROMPT_BODY",
          filePath: "/Users/alice/private/secret-repo/file.ts",
          repoUrl: "https://github.com/acme-corp/private-repo.git",
          handle: "@alice_handle",
          error: "ECONNREFUSED secret.internal.corp:5432 password=hunter2",
        } as Record<string, unknown>),
      } as AnalyticsEventInput,
      { hq2Home: home },
    );

    recordAnalyticsEvent(
      {
        type: "nav.command",
        src: "tui",
        ui: "redesign",
        kind: "palette",
        command: "team-secret-palette-target-id",
      },
      { hq2Home: home },
    );

    recordAnalyticsEvent(
      {
        type: "nav.command",
        src: "tui",
        ui: "redesign",
        kind: "slash",
        command: "/my-secret-slash-arg with extra prompt text SUPER_SECRET_PROMPT_BODY",
      },
      { hq2Home: home },
    );

    const toastCategory = categorizeToastMessage(
      "Send to @alice_handle failed: /Users/alice/private/secret-repo/file.ts ECONNREFUSED secret.internal.corp:5432 password=hunter2",
    );
    expect(toastCategory).toBe("send_failed");

    recordAnalyticsEvent(
      {
        type: "friction.toast",
        src: "tui",
        ui: "redesign",
        tone: "error",
        category: toastCategory,
        ...({ rawMessage: "ECONNREFUSED secret.internal.corp:5432 password=hunter2" } as Record<string, unknown>),
      } as AnalyticsEventInput,
      { hq2Home: home },
    );

    const diskContent = readFileSync(paths.analyticsEventsPath, "utf8");
    const report = generateAnalyticsReport(home, { days: 7 });
    const formatted = formatAnalyticsReport(report);
    const reportJson = JSON.stringify(report);

    for (const secret of sensitiveStrings) {
      expect(diskContent).not.toContain(secret);
      expect(reportJson).not.toContain(secret);
      expect(formatted).not.toContain(secret);
    }

    const events = readAnalyticsEvents(home);
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      v: 1,
      src: "tui",
      ui: "redesign",
      type: "nav.command",
      kind: "slash",
      command: "/team",
      harness: "other",
    });
    expect(events[0]!.anonTeamId).toMatch(/^t_[0-9a-f]{12}$/);
    expect(events[0]!.anonSessionId).toMatch(/^s_[0-9a-f]{12}$/);
    expect(events[0]!.anonThreadId).toMatch(/^th_[0-9a-f]{12}$/);
    expect(events[1]).toMatchObject({ type: "nav.command", kind: "palette", command: "palette:team" });
    expect(events[2]).toMatchObject({ type: "nav.command", kind: "slash", command: "/custom" });
    expect(events[3]).toMatchObject({ type: "friction.toast", tone: "error", category: "send_failed" });

    // noop_key with repeatCount < 2 is rejected by sanitizer
    expect(
      sanitizeAnalyticsEvent(
        { type: "friction.noop_key", src: "tui", key: "z", view: "team", repeatCount: 1 },
        home,
      ),
    ).toBeNull();
  });

  it("generates deterministic salted anonymous IDs with 0600 salt file permissions", () => {
    const homeA = makeTempHome("hq2-salt-a-");
    const homeB = makeTempHome("hq2-salt-b-");

    const t1 = anonymizeId("team", "team-alpha", homeA);
    const t2 = anonymizeId("team", "team-alpha", homeA);
    const s1 = anonymizeId("session", "sess-123", homeA);
    const th1 = anonymizeId("thread", "thread-999", homeA);

    expect(t1).toMatch(/^t_[0-9a-f]{12}$/);
    expect(t1).toBe(t2);
    expect(s1).toMatch(/^s_[0-9a-f]{12}$/);
    expect(th1).toMatch(/^th_[0-9a-f]{12}$/);

    // Different home uses a distinct random salt
    const tOther = anonymizeId("team", "team-alpha", homeB);
    expect(tOther).toMatch(/^t_[0-9a-f]{12}$/);
    expect(tOther).not.toBe(t1);

    // Salt file must have 0600 permissions
    const saltPath = getAnalyticsSaltPath(homeA);
    expect(existsSync(saltPath)).toBe(true);
    const mode = statSync(saltPath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("rotates events.jsonl keeping up to 5 rotated files and reads across all files in order", () => {
    const home = makeTempHome("hq2-rotate-");
    const paths = getHq2Paths(home);

    const baseTs = Date.parse("2026-12-07T12:00:00.000Z");
    // Write 40 events with tiny maxFileBytes (220 bytes) so we rotate > 5 times
    for (let i = 0; i < 40; i++) {
      recordAnalyticsEvent(
        {
          type: "nav.view",
          src: "tui",
          ui: "redesign",
          view: "team",
          dwellMs: i * 100,
          ts: new Date(baseTs + i * 1_000).toISOString(),
        },
        { hq2Home: home, maxFileBytes: 220, maxRotatedFiles: 5 },
      );
    }

    const files = readdirSync(paths.analyticsDir).filter((f) => f.startsWith("events"));
    expect(files).toContain("events.jsonl");
    expect(files).toContain("events.1.jsonl");
    expect(files).toContain("events.5.jsonl");
    expect(files).not.toContain("events.6.jsonl");

    // Append a corrupt line to events.jsonl and verify reader skips it cleanly
    writeFileSync(paths.analyticsEventsPath, `${readFileSync(paths.analyticsEventsPath, "utf8")}{not valid json\n`, "utf8");

    const read = readAnalyticsEvents(home);
    expect(read.length).toBeGreaterThan(5);
    expect(read.length).toBeLessThan(40); // oldest files dropped past 5 rotated
    // Must be in chronological order across rotated files
    for (let i = 1; i < read.length; i++) {
      expect(Date.parse(read[i]!.ts)).toBeGreaterThanOrEqual(Date.parse(read[i - 1]!.ts));
    }
    // Latest event must be the final one written
    expect((read[read.length - 1] as { dwellMs?: number }).dwellMs).toBe(3900);
  });

  it("enforces HQ2_ANALYTICS env var precedence over config and default-on behavior, and never throws on write failure", () => {
    const home = makeTempHome("hq2-toggle-");
    const paths = getHq2Paths(home);

    // Default: enabled
    expect(isAnalyticsEnabled({ hq2Home: home })).toBe(true);
    expect(getAnalyticsStatus({ hq2Home: home }).source).toBe("default");

    // Config false disables recording
    writeFileSync(paths.configPath, JSON.stringify({ analytics: { enabled: false } }), "utf8");
    expect(isAnalyticsEnabled({ hq2Home: home })).toBe(false);
    expect(getAnalyticsStatus({ hq2Home: home }).source).toBe("config");
    expect(recordAnalyticsEvent({ type: "nav.view", src: "tui", view: "team" }, { hq2Home: home })).toBeNull();
    expect(existsSync(paths.analyticsEventsPath)).toBe(false);

    // HQ2_ANALYTICS=1 overrides config false
    expect(isAnalyticsEnabled({ hq2Home: home, env: { HQ2_ANALYTICS: "1" } })).toBe(true);
    expect(isAnalyticsEnabled({ hq2Home: home, env: { HQ2_ANALYTICS: "true" } })).toBe(true);
    expect(isAnalyticsEnabled({ hq2Home: home, env: { HQ2_ANALYTICS: "on" } })).toBe(true);
    expect(isAnalyticsEnabled({ hq2Home: home, env: { HQ2_ANALYTICS: "yes" } })).toBe(true);

    // Config true, env false disables recording
    writeFileSync(paths.configPath, JSON.stringify({ analytics: { enabled: true } }), "utf8");
    for (const offVal of ["0", "false", "off", "no", " FALSE "]) {
      expect(isAnalyticsEnabled({ hq2Home: home, env: { HQ2_ANALYTICS: offVal } })).toBe(false);
      expect(
        recordAnalyticsEvent(
          { type: "nav.view", src: "tui", view: "team" },
          { hq2Home: home, env: { HQ2_ANALYTICS: offVal } },
        ),
      ).toBeNull();
    }
    expect(existsSync(paths.analyticsEventsPath)).toBe(false);

    // Best-effort never throws even if eventsPath is a directory
    mkdirSync(paths.analyticsEventsPath, { recursive: true });
    expect(() =>
      recordAnalyticsEvent({ type: "nav.view", src: "tui", view: "team" }, { hq2Home: home }),
    ).not.toThrow();
  });
});

describe("analytics reporter — percentiles, features, friction, and period trends", () => {
  it("computes accurate p50/p90, dwell times, unused features, friction counts, and period-over-period trends", () => {
    const home = makeTempHome("hq2-report-");
    const now = new Date("2026-12-08T12:00:00.000Z");
    const dayMs = 24 * 60 * 60 * 1000;
    const rec = (daysAgo: number, ev: AnalyticsEventInput) => {
      recordAnalyticsEvent(
        { ...ev, ts: new Date(now.getTime() - daysAgo * dayMs).toISOString() },
        { hq2Home: home },
      );
    };

    // Previous 7-day window (8..13 days ago): 1 active day, 1 message, 1 request, 1 friction
    rec(10, { type: "message.sent", src: "daemon", channel: "direct", delivery: "immediate", replyMs: 2_000 });
    rec(10, { type: "request.lifecycle", src: "daemon", stage: "answered", requestKind: "permission", outcome: "allow", waitMs: 5_000 });
    rec(10, { type: "friction.toast", src: "tui", ui: "redesign", tone: "warn", category: "send_failed" });

    // Current 7-day window (0.5..5 days ago)
    rec(5, { type: "ui.session", src: "tui", ui: "redesign", action: "start", cols: 120, rows: 40 });
    rec(5, { type: "ui.session", src: "tui", ui: "redesign", action: "end", dwellMs: 120_000, cols: 120, rows: 40 });
    rec(4, { type: "ui.session", src: "tui", ui: "classic", action: "start", cols: 100, rows: 30 });
    rec(4, { type: "ui.session", src: "tui", ui: "classic", action: "end", dwellMs: 30_000, cols: 100, rows: 30 });

    // Views (activity: 3 opens, dwells 1000, 2000, 6000 -> total 9000, p50 2000; team: 1 open, dwell 5000)
    rec(3, { type: "nav.view", src: "tui", ui: "redesign", view: "activity", dwellMs: 1_000 });
    rec(2, { type: "nav.view", src: "tui", ui: "redesign", view: "activity", dwellMs: 2_000 });
    rec(1, { type: "nav.view", src: "tui", ui: "redesign", view: "activity", dwellMs: 6_000 });
    rec(1, { type: "nav.view", src: "tui", ui: "redesign", view: "team", dwellMs: 5_000 });

    // Commands
    rec(2, { type: "nav.command", src: "tui", ui: "redesign", kind: "slash", command: "/review" });
    rec(2, { type: "nav.command", src: "tui", ui: "redesign", kind: "slash", command: "/review" });
    rec(1, { type: "nav.command", src: "tui", ui: "redesign", kind: "palette", command: "settings-main" });

    // Requests with waitMs [1000, 2000, 3000, 4000, 10000] -> p50 = 3000, p90 = 7600
    rec(2, { type: "request.lifecycle", src: "daemon", stage: "appeared", requestKind: "permission" });
    rec(2, { type: "request.lifecycle", src: "tui", ui: "redesign", stage: "opened", requestKind: "permission" });
    for (const w of [1_000, 2_000, 3_000, 4_000, 10_000]) {
      rec(1, {
        type: "request.lifecycle",
        src: "daemon",
        stage: "answered",
        requestKind: "permission",
        outcome: "allow",
        waitMs: w,
      });
    }

    // Messaging: 2 direct, 2 thread; 2 immediate, 1 steered, 1 queued; replyMs [1000, 3000, 5000]
    rec(2, { type: "message.sent", src: "daemon", channel: "direct", delivery: "immediate", replyMs: 1_000 });
    rec(2, { type: "message.sent", src: "daemon", channel: "direct", delivery: "steered", replyMs: 3_000 });
    rec(1, { type: "message.sent", src: "daemon", channel: "thread", delivery: "queued", replyMs: 5_000 });
    rec(1, { type: "message.sent", src: "daemon", channel: "thread", delivery: "immediate" });

    // Helpers & daemon
    rec(2, { type: "helper.lifecycle", src: "daemon", stage: "spawned", harness: "claude", effort: "high" });
    rec(2, { type: "helper.lifecycle", src: "daemon", stage: "completed", harness: "claude", durationMs: 25_000 });
    rec(2, { type: "helper.lifecycle", src: "daemon", stage: "done", harness: "claude", durationMs: 30_000, removedWorktree: true });
    rec(3, { type: "daemon.lifecycle", src: "daemon", stage: "started", durationMs: 420, sessionCount: 4 });
    rec(1, { type: "daemon.lifecycle", src: "daemon", stage: "restarted", durationMs: 600, sessionCount: 6 });

    // Friction
    rec(1, { type: "friction.slow_send", src: "tui", ui: "redesign", channel: "thread", waitMs: 4_200, failed: true });
    rec(1, { type: "friction.dialog_abandoned", src: "tui", ui: "redesign", dialog: "settings", dwellMs: 3_500 });
    rec(1, { type: "friction.noop_key", src: "tui", ui: "redesign", key: "z", view: "team", repeatCount: 3 });
    rec(1, { type: "friction.toast", src: "tui", ui: "redesign", tone: "error", category: "network" });

    const report = generateAnalyticsReport(home, { days: 7, now });
    expect(report.current.activeDays).toBe(5);
    expect(report.current.uiSessions.redesign.starts).toBe(1);
    expect(report.current.uiSessions.redesign.totalDwellMs).toBe(120_000);
    expect(report.current.uiSessions.classic.starts).toBe(1);
    expect(report.current.uiSessions.classic.totalDwellMs).toBe(30_000);

    expect(report.current.features.views[0]).toEqual({
      view: "activity",
      opens: 3,
      totalDwellMs: 9_000,
      medianDwellMs: 2_000,
    });
    expect(report.current.features.topCommands[0]).toEqual({ kind: "slash", command: "/review", count: 2 });
    expect(report.current.features.unusedKnownFeatures).toContain("view:assistant");
    expect(report.current.features.unusedKnownFeatures).not.toContain("view:activity");
    expect(report.current.features.unusedKnownFeatures).not.toContain("command:/review");

    expect(report.current.requests.appeared).toBe(1);
    expect(report.current.requests.opened).toBe(1);
    expect(report.current.requests.answered).toBe(5);
    expect(report.current.requests.waitMs.p50Ms).toBe(3_000);
    expect(report.current.requests.waitMs.p90Ms).toBe(7_600);

    expect(report.current.messaging).toMatchObject({
      total: 4,
      direct: 2,
      thread: 2,
      immediate: 2,
      steered: 1,
      queued: 1,
    });
    expect(report.current.messaging.replyMs.p50Ms).toBe(3_000);

    expect(report.current.helpers).toMatchObject({
      spawned: 1,
      completed: 1,
      done: 1,
      worktreesRemoved: 1,
      worktreesKept: 0,
    });
    expect(report.current.daemon).toMatchObject({
      starts: 1,
      restarts: 1,
      avgSessionCount: 5,
    });

    expect(report.current.friction.total).toBe(4);
    expect(report.current.friction.slowSends).toMatchObject({ count: 1, failed: 1 });
    expect(report.current.friction.abandonedDialogs.count).toBe(1);
    expect(report.current.friction.noopKeys).toMatchObject({ count: 1, totalPresses: 3 });
    expect(report.current.friction.toasts.count).toBe(1);

    // Trends vs previous window
    expect(report.trends.activeDays).toEqual({ current: 5, previous: 1, delta: 4, pctChange: 400 });
    expect(report.trends.messagesSent).toEqual({ current: 4, previous: 1, delta: 3, pctChange: 300 });
    expect(report.trends.requestsAnswered).toEqual({ current: 5, previous: 1, delta: 4, pctChange: 400 });
    expect(report.trends.frictionTotal).toEqual({ current: 4, previous: 1, delta: 3, pctChange: 300 });

    const text = formatAnalyticsReport(report);
    expect(text).toContain("Overview");
    expect(text).toContain("Most Used & Unused Features");
    expect(text).toContain("Requests & Wait Times");
    expect(text).toContain("Messaging & Replies");
    expect(text).toContain("Helpers & Restarts");
    expect(text).toContain("Friction Signals");
    expect(text).toContain("Trends vs Previous 7-Day Period");
  });
});

describe("daemon analytics integration", () => {
  it("records daemon lifecycle, config toggle, messages with replyMs, requests with waitMs, and helper lifecycle", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = makeTempHome("hq2-daemon-analytics-");
    writeFileSync(
      getHq2Paths(hq2Home).configPath,
      JSON.stringify({
        notifications: { enabled: true, provider: "ntfy", ntfy: { topic: "test-analytics-topic" } },
      }),
      "utf8",
    );
    const spawned: Array<{ proc: FakeChildProcess; cwd: string }> = [];
    const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      const proc = new FakeChildProcess();
      spawned.push({ proc, cwd: String(opts?.cwd ?? "") });
      return proc as unknown as ChildProcess;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      registry: new HarnessRegistry(hq2Home),
      tmux: makeFakeTmux(),
      boardRouter: new BoardRouter({ boardConfig: {} }),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      spawnProtocolProcess: spawnProcess,
    });
    cleanups.push(async () => {
      await daemon.shutdown();
    });

    await daemon.start({ listenSocket: false });

    // Snapshot reflects default enabled
    expect(daemon.getSnapshot().analyticsEnabled).toBe(true);

    // Toggle off via updateConfig, confirm persisted & snapshot updated, then re-enable
    const snapOff = await daemon.updateConfig({ analytics: { enabled: false } });
    expect(snapOff.analyticsEnabled).toBe(false);
    const savedCfg = JSON.parse(readFileSync(getHq2Paths(hq2Home).configPath, "utf8")) as {
      analytics?: { enabled?: boolean };
    };
    expect(savedCfg.analytics?.enabled).toBe(false);
    const snapOn = await daemon.updateConfig({ analytics: { enabled: true } });
    expect(snapOn.analyticsEnabled).toBe(true);

    // Create team with a claude session
    const { sessions } = await daemon.createTeam({
      name: "alpha-team",
      cwd: repoDir,
      slots: [{ name: "nova", harness: "claude" }],
    });
    const nova = sessions[0]!;

    // 1. Direct message -> turn completes with assistant text -> message.sent + message.reply
    await daemon.sendInputToSession(nova.id, "hello nova", { source: { kind: "human" } });
    await waitFor(() => spawned.length >= 1);
    const novaProc = spawned[0]!.proc;
    novaProc.emitStdout({ type: "system", subtype: "init", session_id: "claude-s1" });
    novaProc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Hi there" }] },
    });
    novaProc.emitStdout({ type: "result", subtype: "success", is_error: false });
    await waitFor(() =>
      readAnalyticsEvents(hq2Home).some((e) => e.type === "message.reply" && e.channel === "direct"),
    );

    // 2. Notification auth request appeared + answered with waitMs
    const notifyPromise = daemon.agentNotifyRequest({
      senderSessionId: nova.id,
      reason: "alert me on deploy",
      authTimeoutMs: 5_000,
    });
    await waitFor(() => (daemon.getSnapshot().pendingNotificationAuthRequests?.length ?? 0) === 1);
    const pendingNotif = daemon.getSnapshot().pendingNotificationAuthRequests![0]!;
    daemon.respondNotificationAuth({ requestId: pendingNotif.id, decision: "allow" });
    await notifyPromise;

    // 3. Helper lifecycle: spawn -> complete -> done (dirty worktree triggers work_cleanup request!)
    const work = await daemon.spawnWork({
      callerSessionId: nova.id,
      brief: "implement helper task",
    });
    await waitFor(() => spawned.length >= 2);
    const helperProc = spawned[1]!.proc;
    helperProc.emitStdout({ type: "system", subtype: "init", session_id: "claude-helper-1" });
    helperProc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Done helper work" }] },
    });
    helperProc.emitStdout({ type: "result", subtype: "success", is_error: false });
    await waitFor(() =>
      readAnalyticsEvents(hq2Home).some((e) => e.type === "helper.lifecycle" && e.stage === "completed"),
    );

    // Make worktree dirty so completeWork creates a work_cleanup request
    writeFileSync(join(work.worktreePath, "uncommitted.txt"), "dirty\n", "utf8");
    const doneRes = await daemon.completeWork({ callerSessionId: nova.id, workId: work.workId });
    expect(doneRes.removedWorktree).toBe(false);
    expect(doneRes.cleanupRequestId).toBeTruthy();

    await daemon.respondWorkCleanup({ requestId: doneRes.cleanupRequestId!, action: "remove" });

    // Shutdown records daemon.lifecycle shutdown
    await daemon.shutdown();

    const events = readAnalyticsEvents(hq2Home);
    expect(events.some((e) => e.type === "daemon.lifecycle" && e.stage === "started")).toBe(true);
    expect(events.some((e) => e.type === "daemon.lifecycle" && e.stage === "shutdown")).toBe(true);

    const directMsg = events.find((e) => e.type === "message.sent" && e.channel === "direct");
    expect(directMsg).toBeDefined();
    expect(directMsg?.type === "message.sent" && directMsg.delivery).toBe("immediate");
    const directReply = events.find((e) => e.type === "message.reply" && e.channel === "direct");
    expect(directReply).toBeDefined();
    expect(typeof (directReply?.type === "message.reply" ? directReply.replyMs : undefined)).toBe("number");

    expect(
      events.some((e) => e.type === "request.lifecycle" && e.requestKind === "notify_auth" && e.stage === "appeared"),
    ).toBe(true);
    const notifAnswered = events.find(
      (e) => e.type === "request.lifecycle" && e.requestKind === "notify_auth" && e.stage === "answered",
    );
    expect(notifAnswered).toBeDefined();
    expect(notifAnswered?.type === "request.lifecycle" && notifAnswered.outcome).toBe("allow");
    expect(typeof (notifAnswered?.type === "request.lifecycle" ? notifAnswered.waitMs : undefined)).toBe("number");

    expect(
      events.some((e) => e.type === "request.lifecycle" && e.requestKind === "work_cleanup" && e.stage === "appeared"),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "request.lifecycle" &&
          e.requestKind === "work_cleanup" &&
          e.stage === "answered" &&
          e.outcome === "remove",
      ),
    ).toBe(true);

    expect(events.some((e) => e.type === "helper.lifecycle" && e.stage === "spawned")).toBe(true);
    expect(events.some((e) => e.type === "helper.lifecycle" && e.stage === "completed")).toBe(true);
    expect(
      events.some((e) => e.type === "helper.lifecycle" && e.stage === "done" && e.removedWorktree === false),
    ).toBe(true);

    // Privacy check: none of the names/prompts/paths leaked to disk
    const rawDisk = readFileSync(getHq2Paths(hq2Home).analyticsEventsPath, "utf8");
    expect(rawDisk).not.toContain("hello nova");
    expect(rawDisk).not.toContain("alpha-team");
    expect(rawDisk).not.toContain("alert me on deploy");
    expect(rawDisk).not.toContain("implement helper task");
    expect(rawDisk).not.toContain(repoDir);
  });
});

describe("SettingsModal Local Analytics toggle", () => {
  const harness = (id: string): HarnessProbeResult => ({
    id,
    name: id,
    available: true,
    binary: id,
    source: "builtin",
  });

  function makeSettingsProps(overrides: Partial<SettingsModalProps> = {}): SettingsModalProps {
    return {
      cwd: "/workspace/demo",
      harnesses: [harness("claude")],
      templates: loadAllTemplatesAndPrompts({ hq2Home: "/tmp/nonexistent-hq2-home" }),
      plugins: [],
      hosts: [],
      analyticsEnabled: true,
      onUpdateConfig: vi.fn(async () => {}),
      loadBoardStatus: vi.fn(async () => ({
        state: "unconfigured" as const,
        vercelCliAvailable: true,
        availableTeams: [],
        checkedAt: "2026-12-08T00:00:00.000Z",
      })),
      onRunVercelLogin: vi.fn(async () => {}),
      onConfigureBoard: vi.fn(async () => ({
        state: "ready" as const,
        vercelCliAvailable: true,
        availableTeams: [],
        checkedAt: "2026-12-08T00:00:00.000Z",
      })),
      onEditTemplate: vi.fn(async () => {}),
      onResetTemplate: vi.fn(async () => {}),
      onRefreshTemplates: vi.fn(async () => {}),
      onTogglePlugin: vi.fn(async () => {}),
      onRemovePlugin: vi.fn(async () => {}),
      onInstallPlugin: vi.fn(async () => {}),
      onAddHost: vi.fn(async () => {}),
      onRemoveHost: vi.fn(async () => {}),
      onClose: vi.fn(),
      ...overrides,
    };
  }

  it("toggles Local analytics via onUpdateConfig", async () => {
    const home = makeTempHome("hq2-settings-analytics-");
    process.env.HQ2_HOME = home;
    const onUpdateConfig = vi.fn(async () => {});
    const tui = await renderTui(
      createElement(SettingsModal, makeSettingsProps({ initialSection: "appearance", onUpdateConfig })),
      { columns: 100, rows: 28 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("Local analytics");
    expect(tui.lastFrame()).toContain("local-only, no message text");

    // Navigate down 3 fields (Theme -> Mouse -> Reduced motion -> Local analytics) and press Space
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write(" ");
    await tui.settle();
    await tui.settle();

    expect(onUpdateConfig).toHaveBeenCalledWith({ analytics: { enabled: false } });
    expect(tui.lastFrame()).toContain("Saved local analytics off");
    await tui.unmount();
  });

  it("shows HQ2_ANALYTICS env pin and refuses to toggle when overridden", async () => {
    const home = makeTempHome("hq2-settings-pin-");
    process.env.HQ2_HOME = home;
    process.env.HQ2_ANALYTICS = "0";
    const onUpdateConfig = vi.fn(async () => {});
    const tui = await renderTui(
      createElement(SettingsModal, makeSettingsProps({ initialSection: "appearance", onUpdateConfig })),
      { columns: 100, rows: 28 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("pinned by HQ2_ANALYTICS");

    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write(" ");
    await tui.settle();

    expect(onUpdateConfig).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain("pinned by HQ2_ANALYTICS");
    expect(tui.lastFrame()).toContain("unset it");
    await tui.unmount();
  });
});

describe("CLI hq2 analytics commands", () => {
  it("supports status, off, on, report (--days, --json), and clear --yes", async () => {
    const home = makeTempHome("hq2-cli-analytics-");
    process.env.HQ2_HOME = home;

    recordAnalyticsEvent(
      { type: "nav.view", src: "tui", ui: "redesign", view: "activity", dwellMs: 4_500 },
      { hq2Home: home },
    );
    recordAnalyticsEvent(
      { type: "message.sent", src: "daemon", channel: "thread", delivery: "steered", replyMs: 1_800 },
      { hq2Home: home },
    );

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    cleanups.push(() => spy.mockRestore());

    // report (plain text)
    await runCli(["analytics", "report", "--days", "7"]);
    const reportText = logs.join("\n");
    expect(reportText).toContain("hq2 Local Analytics Report (last 7 days)");
    expect(reportText).toContain("Most Used & Unused Features");
    expect(reportText).toContain("activity");
    expect(reportText).toContain("Messaging & Replies");

    // report --json
    logs.length = 0;
    await runCli(["analytics", "report", "--days", "14", "--json"]);
    const parsed = JSON.parse(logs.join("\n")) as { days: number; current: { messaging: { steered: number } } };
    expect(parsed.days).toBe(14);
    expect(parsed.current.messaging.steered).toBe(1);

    // off -> status -> on
    logs.length = 0;
    await runCli(["analytics", "off"]);
    expect(logs.join("\n")).toContain("Local analytics disabled");

    logs.length = 0;
    await runCli(["analytics", "status"]);
    expect(logs.join("\n")).toContain("analytics:    off (source: config)");

    logs.length = 0;
    await runCli(["analytics", "on"]);
    expect(logs.join("\n")).toContain("Local analytics enabled");

    // clear without --yes rejects
    await expect(runCli(["analytics", "clear"])).rejects.toThrow(/--yes/);

    // clear --yes removes events
    logs.length = 0;
    await runCli(["analytics", "clear", "--yes"]);
    expect(logs.join("\n")).toContain("Cleared local analytics data");
    expect(readAnalyticsEvents(home)).toHaveLength(0);
  });

  it("blocks agent sessions from mutating analytics (on/off/clear) while allowing read-only report/status and teleport analytics", async () => {
    const home = makeTempHome("hq2-cli-analytics-guard-");
    process.env.HQ2_HOME = home;
    const prevId = process.env.HQ2_SESSION_ID;
    const prevKind = process.env.HQ2_SESSION_KIND;
    const prevProfile = process.env.HQ2_BOARD_PROFILE;
    cleanups.push(() => {
      if (prevId === undefined) delete process.env.HQ2_SESSION_ID;
      else process.env.HQ2_SESSION_ID = prevId;
      if (prevKind === undefined) delete process.env.HQ2_SESSION_KIND;
      else process.env.HQ2_SESSION_KIND = prevKind;
      if (prevProfile === undefined) delete process.env.HQ2_BOARD_PROFILE;
      else process.env.HQ2_BOARD_PROFILE = prevProfile;
    });

    recordAnalyticsEvent(
      {
        type: "teleport.lifecycle",
        src: "daemon",
        stage: "completed",
        direction: "remote_to_remote",
        gitMode: "wip-commit",
        resumeMode: "native",
        durationMs: 2_300,
        harness: "claude",
        sessionId: "s_secret_agent",
        teamId: "t_secret_team",
      },
      { hq2Home: home },
    );

    process.env.HQ2_SESSION_ID = "s_agent_1";
    delete process.env.HQ2_SESSION_KIND;
    delete process.env.HQ2_BOARD_PROFILE;

    // Agents cannot toggle or wipe operator analytics
    await expect(runCli(["analytics", "off"])).rejects.toThrow(/Refused to run `hq2 analytics off`/);
    await expect(runCli(["analytics", "on"])).rejects.toThrow(/Refused to run `hq2 analytics on`/);
    await expect(runCli(["analytics", "clear", "--yes"])).rejects.toThrow(/Refused to run `hq2 analytics clear`/);

    // Assistant cannot mutate either
    process.env.HQ2_SESSION_KIND = "assistant";
    await expect(runCli(["analytics", "clear", "--yes"])).rejects.toThrow(/hq2 Assistant session/);

    // Persistent agents CAN read anonymized report & status
    delete process.env.HQ2_SESSION_KIND;
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    cleanups.push(() => spy.mockRestore());

    await runCli(["analytics", "status"]);
    await runCli(["analytics", "report", "--json"]);
    const out = logs.join("\n");
    expect(out).toContain("analytics:");
    expect(out).not.toContain("s_secret_agent");
    expect(out).not.toContain("t_secret_team");
  });
});

describe("Astra A21@1 & Fable #8 review regressions", () => {
  async function createTwoAgentRig() {
    const home = makeTempHome("hq2-review-rig-");
    const repo = makeTempGitRepo();
    const procs: FakeChildProcess[] = [];
    const daemon = new Hq2Daemon({
      hq2Home: home,
      registry: new HarnessRegistry(home),
      tmux: makeFakeTmux(),
      boardRouter: new BoardRouter({ boardConfig: {} }),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      spawnProtocolProcess: () => {
        const p = new FakeChildProcess();
        procs.push(p);
        return p as unknown as ChildProcess;
      },
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());
    const { team, sessions } = await daemon.createTeam({
      name: "demo",
      cwd: repo,
      slots: [
        { name: "alto", harness: "claude" },
        { name: "tenor", harness: "claude" },
      ],
    });
    const finishSilent = (i: number) => {
      procs[i]!.emitStdout({ type: "result", subtype: "success", is_error: false });
    };
    return { daemon, home, procs, team, sessions, finishSilent };
  }

  it("Astra #1 + Fable #2: a message sent while disabled stays excluded after opt-in", async () => {
    const { daemon, home, sessions, finishSilent } = await createTwoAgentRig();
    await daemon.updateConfig({ analytics: { enabled: false } });
    await daemon.sendInputToSession(sessions[0]!.id, "fixture correction", { source: { kind: "human" } });
    await daemon.updateConfig({ analytics: { enabled: true } });
    finishSilent(0);
    await new Promise((r) => setTimeout(r, 80));
    const events = readAnalyticsEvents(home);
    expect(events.filter((e) => e.type === "message.sent")).toHaveLength(0);
    expect(events.filter((e) => e.type === "message.reply")).toHaveLength(0);
  });

  it("Astra #2: clearAnalyticsData invalidates cached salt across processes so old and new writers agree", () => {
    const home = makeTempHome("hq2-cross-proc-salt-");
    const write = () =>
      recordAnalyticsEvent(
        { type: "nav.view", src: "tui", view: "activity", dwellMs: 1, sessionId: "fixture" },
        { hq2Home: home },
      )!.anonSessionId;
    const prior = write();
    const childScript =
      'import {clearAnalyticsData,recordAnalyticsEvent} from "./src/shared/analytics.ts"; const home=process.argv.at(-1); clearAnalyticsData(home); console.log(recordAnalyticsEvent({type:"nav.view",src:"tui",view:"activity",dwellMs:1,sessionId:"fixture"}, {hq2Home:home}).anonSessionId)';
    const newWriter = execFileSync(process.execPath, ["-e", childScript, home], { encoding: "utf8" }).trim();
    const oldWriter = write();
    expect(newWriter).not.toBe(prior);
    expect(oldWriter).toBe(newWriter);
  });

  it("Astra #3 + Fable #3: one team post counts once immediately; silent turns record no replyMs; peer sends excluded", async () => {
    const { home, daemon, procs, team, sessions, finishSilent } = await createTwoAgentRig();
    const sent = await daemon.sendLocalConversationPost({
      conversationId: `team:${team.id}`,
      text: "@all status check",
    });
    expect(sent.deliveredSessionIds).toHaveLength(2);
    const afterSend = generateAnalyticsReport(home).current.messaging;

    // Neither harness emits assistant text or a Board reply
    for (let i = 0; i < procs.length; i++) finishSilent(i);
    await new Promise((r) => setTimeout(r, 100));
    const afterFinish = generateAnalyticsReport(home).current.messaging;
    expect([afterSend.total, afterFinish.total, afterFinish.replyMs.count]).toEqual([1, 1, 0]);

    // Peer / system sends do not inflate human messaging counts
    await daemon.sendInputToSession(sessions[0]!.id, "peer ping", { source: { kind: "peer", label: "tenor" } });
    await daemon.sendInputToSession(sessions[1]!.id, "system notice", { source: { kind: "system", label: "hq2" } });
    expect(generateAnalyticsReport(home).current.messaging.total).toBe(1);
  });

  it("Astra #4: a withdrawn permission records stage=withdrawn and adds 0 human answers and 0 wait samples", async () => {
    const { daemon, home, procs, sessions } = await createTwoAgentRig();
    await daemon.sendInputToSession(sessions[0]!.id, "fixture", { source: { kind: "human" } });
    const p = procs[0]!;
    p.emitStdout({
      type: "control_request",
      request_id: "fixture-request",
      request: { subtype: "can_use_tool", tool_name: "Read", input: { file_path: "fixture.txt" } },
    });
    await waitFor(() =>
      readAnalyticsEvents(home).some((e) => e.type === "request.lifecycle" && e.stage === "appeared"),
    );
    p.emitStdout({ type: "control_cancel_request", request_id: "fixture-request" });
    await waitFor(() =>
      readAnalyticsEvents(home).some((e) => e.type === "request.lifecycle" && e.stage === "withdrawn"),
    );
    const report = generateAnalyticsReport(home).current.requests;
    expect(report.appeared).toBe(1);
    expect(report.withdrawn).toBe(1);
    expect([report.answered, report.waitMs.count]).toEqual([0, 0]);
  });

  it("Astra #5: Ctrl+K in redesigned WorkspaceApp records a palette shortcut command", async () => {
    const home = makeTempHome("hq2-ctrlk-shortcut-");
    process.env.HQ2_HOME = home;
    const snap: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [],
      teams: [],
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
      boardConfigured: true,
      boardStatus: "eng/hq2",
      pluginViews: [],
      plugins: [],
      workspace: createEmptyWorkspaceState(),
      artifacts: [],
      analyticsEnabled: true,
    };
    const backend = {
      getSnapshot: async () => snap,
      subscribe: (_l: (evt: DaemonEvent) => void) => () => {},
      capturePane: async () => "",
      getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
      sendInput: async () => {},
      respondInteraction: async () => ({ ok: true }),
      listTemplates: async () => [],
      listAllTemplates: async () => ({ team: [], system: [] }),
      listBoardChannels: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      postBoardMessage: async () => null,
      replyBoardThread: async () => null,
      setLastConversation: async () => {},
      markActivityRead: async () => {},
    } as unknown as WorkspaceRedesignBackend;

    const tui = await renderTui(createElement(WorkspaceApp, { initialSnapshot: snap, backend }));
    tui.stdin.write("\x0b"); // Ctrl+K
    await tui.settle();
    expect(tui.lastFrame()).toContain("Commands");
    tui.stdin.write("\x1b"); // Esc
    await tui.settle();
    await tui.unmount();

    const shortcuts = readAnalyticsEvents(home).filter(
      (e) => e.type === "nav.command" && e.kind === "shortcut",
    );
    expect(shortcuts).toEqual([expect.objectContaining({ command: "palette" })]);
  });

  it("Fable #1 & #4 & #8b: empty report wording, daemon env pin in SettingsModal, and stale rotation lock recovery", async () => {
    const home = makeTempHome("hq2-fable-fixes-");
    const paths = getHq2Paths(home);

    // Fable #4: empty report shows concise message and never claims every feature is unused
    const emptyReport = generateAnalyticsReport(home, { days: 7 });
    const emptyText = formatAnalyticsReport(emptyReport);
    expect(emptyText).toContain("No events yet");
    expect(emptyText).not.toContain("Unused known features");

    writeFileSync(paths.configPath, JSON.stringify({ analytics: { enabled: false } }), "utf8");
    const offEmptyText = formatAnalyticsReport(generateAnalyticsReport(home, { days: 7 }));
    expect(offEmptyText).toContain("local analytics is currently off");

    // Fable #1: SettingsModal refuses toggle when daemon reports analyticsEnvPinned=true
    process.env.HQ2_HOME = home;
    const onUpdateConfig = vi.fn(async () => {});
    const tui = await renderTui(
      createElement(SettingsModal, {
        initialSection: "appearance",
        cwd: "/workspace/demo",
        harnesses: [{ id: "claude", name: "claude", available: true, binary: "claude", source: "builtin" }],
        templates: loadAllTemplatesAndPrompts({ hq2Home: "/tmp/nonexistent-hq2-home" }),
        plugins: [],
        hosts: [],
        analyticsEnabled: false,
        analyticsEnvPinned: true,
        onUpdateConfig,
        loadBoardStatus: vi.fn(async () => ({
          state: "unconfigured" as const,
          vercelCliAvailable: true,
          availableTeams: [],
          checkedAt: "2026-12-08T00:00:00.000Z",
        })),
        onRunVercelLogin: vi.fn(async () => {}),
        onConfigureBoard: vi.fn(async () => ({
          state: "ready" as const,
          vercelCliAvailable: true,
          availableTeams: [],
          checkedAt: "2026-12-08T00:00:00.000Z",
        })),
        onEditTemplate: vi.fn(async () => {}),
        onResetTemplate: vi.fn(async () => {}),
        onRefreshTemplates: vi.fn(async () => {}),
        onTogglePlugin: vi.fn(async () => {}),
        onRemovePlugin: vi.fn(async () => {}),
        onInstallPlugin: vi.fn(async () => {}),
        onAddHost: vi.fn(async () => {}),
        onRemoveHost: vi.fn(async () => {}),
        onClose: vi.fn(),
      }),
      { columns: 100, rows: 28 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("pinned by HQ2_ANALYTICS (daemon)");
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write(" ");
    await tui.settle();
    expect(onUpdateConfig).not.toHaveBeenCalled();
    await tui.unmount();

    // Fable #8b: stale rotation lock (>5s old) is recovered cleanly
    const lockHome = makeTempHome("hq2-stale-lock-");
    const lockPaths = getHq2Paths(lockHome);
    mkdirSync(lockPaths.analyticsDir, { recursive: true });
    const lockFile = join(lockPaths.analyticsDir, ".rotate.lock");
    writeFileSync(lockFile, "", "utf8");
    const tenSecAgo = new Date(Date.now() - 10_000);
    utimesSync(lockFile, tenSecAgo, tenSecAgo);
    for (let i = 0; i < 6; i++) {
      recordAnalyticsEvent(
        { type: "nav.view", src: "tui", ui: "redesign", view: "team", dwellMs: i * 10 },
        { hq2Home: lockHome, maxFileBytes: 180, maxRotatedFiles: 5 },
      );
    }
    expect(existsSync(join(lockPaths.analyticsDir, "events.1.jsonl"))).toBe(true);
    expect(existsSync(lockFile)).toBe(false);
  });

  it("Astra A21@2 #1: enabling analytics mid-session resets dwell timers in both WorkspaceApp and classic Hq2App", async () => {
    // 1. Redesign WorkspaceApp
    {
      const home = makeTempHome("hq2-consent-redesign-");
      process.env.HQ2_HOME = home;
      let listeners: Array<(evt: DaemonEvent) => void> = [];
      const snapshot: DaemonSnapshot = {
        daemonPid: 1,
        hostAlias: "local",
        sessions: [],
        teams: [],
        hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
        harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
        boardConfigured: true,
        boardStatus: "eng/hq2",
        pluginViews: [],
        plugins: [],
        workspace: createEmptyWorkspaceState(),
        artifacts: [],
        analyticsEnabled: false,
      };
      const backend = {
        getSnapshot: async () => snapshot,
        subscribe: (l: (evt: DaemonEvent) => void) => {
          listeners.push(l);
          return () => {
            listeners = listeners.filter((x) => x !== l);
          };
        },
        capturePane: async () => "",
        getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
        sendInput: async () => {},
        respondInteraction: async () => ({ ok: true }),
        listTemplates: async () => [],
        listAllTemplates: async () => ({ team: [], system: [] }),
        listBoardChannels: async () => [],
        listBoardThreads: async () => [],
        readBoardThread: async () => null,
        postBoardMessage: async () => null,
        replyBoardThread: async () => null,
        setLastConversation: async () => {},
        markActivityRead: async () => {},
      } as unknown as WorkspaceRedesignBackend;

      const tui = await renderTui(createElement(WorkspaceApp, { initialSnapshot: snapshot, backend }));
      await new Promise((r) => setTimeout(r, 350));
      expect(readAnalyticsEvents(home)).toHaveLength(0);

      const enabledAt = Date.now();
      for (const l of listeners) l({ type: "snapshot", snapshot: { ...snapshot, analyticsEnabled: true } });
      await tui.settle();
      tui.stdin.write("\x0b"); // Ctrl+K
      await tui.settle();
      expect(readAnalyticsEvents(home).some((e) => e.type === "nav.command")).toBe(true);
      await tui.unmount();

      const eligibleMs = Date.now() - enabledAt;
      const durations = readAnalyticsEvents(home).flatMap((e) =>
        (e.type === "nav.view" || e.type === "ui.session") && e.dwellMs !== undefined ? [e.dwellMs] : [],
      );
      expect(durations.length).toBeGreaterThanOrEqual(2);
      expect(durations.some((dwell) => dwell > eligibleMs + 70)).toBe(false);
    }

    // 2. Classic Hq2App
    {
      const home = makeTempHome("hq2-consent-classic-");
      process.env.HQ2_HOME = home;
      let listeners: Array<(evt: DaemonEvent) => void> = [];
      const snapshot: DaemonSnapshot = {
        daemonPid: 1,
        hostAlias: "local",
        sessions: [],
        teams: [],
        hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
        harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
        boardConfigured: false,
        pluginViews: [],
        plugins: [],
        analyticsEnabled: false,
      };
      const backend = {
        getSnapshot: async () => snapshot,
        subscribe: (l: (evt: DaemonEvent) => void) => {
          listeners.push(l);
          return () => {
            listeners = listeners.filter((x) => x !== l);
          };
        },
        capturePane: async () => "",
        getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
        sendInput: async () => {},
        listTemplates: async () => [],
        listAllTemplates: async () => ({ team: [], system: [] }),
        listBoardChannels: async () => [],
        listBoardThreads: async () => [],
        readBoardThread: async () => null,
      } as unknown as Hq2TuiBackend;

      const tui = await renderTui(createElement(Hq2App, { cwd: "/workspace", initialSnapshot: snapshot, backend }));
      await new Promise((r) => setTimeout(r, 350));
      expect(readAnalyticsEvents(home)).toHaveLength(0);

      const enabledAt = Date.now();
      for (const l of listeners) l({ type: "snapshot", snapshot: { ...snapshot, analyticsEnabled: true } });
      await tui.settle();
      await tui.unmount();

      const eligibleMs = Date.now() - enabledAt;
      const durations = readAnalyticsEvents(home).flatMap((e) =>
        (e.type === "nav.view" || e.type === "ui.session") && e.dwellMs !== undefined ? [e.dwellMs] : [],
      );
      expect(durations.length).toBeGreaterThanOrEqual(2);
      expect(durations.some((dwell) => dwell > eligibleMs + 70)).toBe(false);
    }
  });

  it("Astra A21@2 #2: a queued human DM only records replyMs from its own consuming turn, never an earlier peer turn", async () => {
    const { daemon, sessions, home, procs, finishSilent } = await createTwoAgentRig();
    const id = sessions[0]!.id;
    const peer = await daemon.sendInputToSession(id, "peer task", { source: { kind: "peer", label: "tenor" } });
    expect(peer.delivered).toBe(true);
    const proc = procs[0]!;
    const queued = await daemon.sendInputToSession(id, "human follow-up", {
      source: { kind: "human" },
      delivery: "queue",
    });
    expect(queued.queued).toBe(true);

    const count = () => generateAnalyticsReport(home).current.messaging.replyMs.count;
    proc.emitStdout({ type: "assistant", message: { content: [{ type: "text", text: "answer to the peer" }] } });
    finishSilent(0);
    await new Promise((r) => setTimeout(r, 80));
    const afterPeer = count();

    proc.emitStdout({ type: "assistant", message: { content: [{ type: "text", text: "answer to the human" }] } });
    finishSilent(0);
    await new Promise((r) => setTimeout(r, 80));
    expect([afterPeer, count()]).toEqual([0, 1]);
  });

  it("Astra A21@2 #3: private transcript text does not settle a team/thread reply sample until a visible thread reply lands", async () => {
    const { daemon, sessions, home, procs, finishSilent, team } = await createTwoAgentRig();
    const sent = await daemon.sendLocalConversationPost({
      conversationId: `team:${team.id}`,
      text: "@alto review this",
    });
    expect(sent.deliveredSessionIds).toHaveLength(1);
    const count = () => generateAnalyticsReport(home).current.messaging.replyMs.count;

    procs[0]!.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "private progress in transcript only" }] },
    });
    finishSilent(0);
    await new Promise((r) => setTimeout(r, 85));
    const actualReplies = (await daemon.readBoardThread(sent.message.id))!.replies.length;
    const afterTranscript = count();

    const writer = sessions.find((s) => s.id === sent.deliveredSessionIds[0])!;
    await daemon.replyBoardThread(sent.message.id, "visible thread reply", { asProfile: writer.boardProfile });
    const afterPost = count();
    expect([actualReplies, afterTranscript, afterPost]).toEqual([0, 0, 1]);
  });

  it("Astra A21@3: ignores older polled Board replies and computes latency from Board creation timestamps", async () => {
    const home = makeTempHome("hq2-analytics-board-poll-");
    const boardConfig = { scope: "example-scope", name: "example-board" };
    writeFileSync(getHq2Paths(home).configPath, JSON.stringify({ board: boardConfig }), "utf8");
    const threadId = "msg_poll_thread";
    const agentProfile = "fixture-agent";
    const baseMs = Date.now();
    const humanCreatedAt = new Date(baseMs).toISOString();
    const staleReplyCreatedAt = new Date(baseMs - 60_000).toISOString();
    const freshReplyCreatedAt = new Date(baseMs + 4_200).toISOString();

    let pollRows: import("../src/shared/protocol.js").BoardMessage[] = [];
    let polls = 0;
    const router = new BoardRouter({
      boardConfig,
      pollIntervalMs: 20,
      useDirectHttp: false,
      runner: async (_exe, argv) => {
        if (argv[0] === "board" && argv[1] === "reply") {
          return {
            stdout: JSON.stringify([
              {
                id: "msg_human_q",
                threadId,
                parentId: threadId,
                channel: "hq/test",
                text: String(argv[3]),
                createdAt: humanCreatedAt,
                by: { name: "you" },
              },
            ]),
            stderr: "",
          };
        }
        if (argv[0] === "board" && argv[1] === "read") {
          if (argv[2] === "--json") polls += 1;
          return { stdout: JSON.stringify(pollRows), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    router.seedThreadParticipation(threadId, agentProfile);

    const daemon = new Hq2Daemon({
      hq2Home: home,
      boardRouter: router,
      tmux: makeFakeTmux(),
      enablePlugins: false,
      enableBoardPolling: true,
      installGlobalHooks: false,
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    await daemon.replyBoardThread(threadId, "new human question");
    expect(generateAnalyticsReport(home).current.messaging.total).toBe(1);

    // 1. Poll returns an older unseen agent reply created 60s before the human question -> MUST NOT consume!
    const staleReply: import("../src/shared/protocol.js").BoardMessage = {
      id: "msg_old_agent_reply",
      threadId,
      parentId: threadId,
      channel: "hq/test",
      text: "older answer",
      createdAt: staleReplyCreatedAt,
      by: { profile: agentProfile },
    };
    pollRows = [staleReply];
    const beforeStale = polls;
    await waitFor(() => polls >= beforeStale + 2);
    expect(generateAnalyticsReport(home).current.messaging.replyMs.count).toBe(0);

    // 2. Poll returns fresh reply created 4,200ms after the human question -> consumes once with exact 4200ms!
    const freshReply: import("../src/shared/protocol.js").BoardMessage = {
      id: "msg_fresh_agent_reply",
      threadId,
      parentId: threadId,
      channel: "hq/test",
      text: "fresh answer",
      createdAt: freshReplyCreatedAt,
      by: { profile: agentProfile },
    };
    pollRows = [staleReply, freshReply];
    const beforeFresh = polls;
    await waitFor(() => polls >= beforeFresh + 2);
    const report = generateAnalyticsReport(home).current.messaging;
    expect(report.replyMs.count).toBe(1);
    expect(report.replyMs.p50Ms).toBe(4_200);
  });
});
