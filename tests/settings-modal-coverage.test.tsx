import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import { harnessQuotaKey } from "../src/shared/quota.js";
import type {
  AgentSession,
  DaemonSnapshot,
  Hq2Config,
  Team,
} from "../src/shared/protocol.js";
import { loadAllTemplatesAndPrompts } from "../src/shared/templates.js";
import {
  DEFAULT_POINT_PERSON_RANKING,
  groupConversationId,
  resolveConversationPointPersonDetails,
  teamConversationId,
} from "../src/shared/workspace.js";
import { SettingsModal, type SettingsModalProps } from "../src/tui/modals/SettingsModal.js";
import { TeamSettingsModal } from "../src/tui/modals/TeamSettingsModal.js";
import { AgentsDrawer } from "../src/tui/redesign/SidePanels.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  delete process.env.HQ2_VIEWER_SURFACE;
  delete process.env.HQ2_IDE2_BIN;
  delete process.env.IDE2_BIN;
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempHome(prefix = "hq2-settings-cov-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return dir;
}

function makeFakeTmux(): TmuxController {
  return {
    listSessions: async () => [],
    hasSession: async () => false,
    createSession: async () => {},
    killSession: async () => {},
    sendText: async () => {},
    sendKey: async () => {},
    capturePane: async () => "",
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
    switchClient: async () => {},
  } as unknown as TmuxController;
}

const NOW = "2026-12-09T10:00:00.000Z";

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "s-fable",
    name: "fable",
    teamId: "t-improve",
    boardProfile: "hq2-improve-fable",
    host: "local",
    harness: "claude",
    settings: { model: "claude-opus-4-6-fable", effort: "high" },
    model: "claude-opus-4-6-fable",
    cwd: "/workspace/hq2",
    tmuxSession: "hq2-s-fable",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: NOW,
    lastActivityAt: NOW,
    ...overrides,
  };
}

function makeSettingsProps(overrides: Partial<SettingsModalProps> = {}): SettingsModalProps {
  return {
    cwd: "/workspace/hq2",
    harnesses: [
      { id: "claude", name: "Claude", available: true, binary: "claude", source: "builtin" },
      { id: "agy", name: "Antigravity", available: true, binary: "agy", source: "builtin" },
    ],
    templates: loadAllTemplatesAndPrompts({ hq2Home: "/tmp/nonexistent-hq2-home" }),
    plugins: [],
    hosts: [{ alias: "local", target: "local", status: "connected", harnesses: [] }],
    onUpdateConfig: vi.fn(async () => {}),
    loadBoardStatus: vi.fn(async () => ({
      state: "unconfigured" as const,
      vercelCliAvailable: true,
      availableTeams: [],
      checkedAt: NOW,
    })),
    onRunVercelLogin: vi.fn(async () => {}),
    onConfigureBoard: vi.fn(async () => ({
      state: "ready" as const,
      vercelCliAvailable: true,
      availableTeams: [],
      checkedAt: NOW,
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

describe("SettingsModal completeness & Point-person UI parity", () => {
  it("exposes all unified sections in SettingsModal nav and edits Point person ranking with live coverage preview", async () => {
    const fable = makeSession({ id: "s-fable", name: "fable", status: "quota_limited" });
    const neon = makeSession({
      id: "s-neon",
      name: "neon",
      harness: "agy",
      model: "gemini-4-neon",
      settings: { model: "gemini-4-neon", effort: "high" },
    });
    const onUpdatePointPersonRanking = vi.fn(
      async (_next: import("../src/shared/workspace.js").PointPersonRankingConfig) => {},
    );
    const tui = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "point-person",
          sessions: [fable, neon],
          pointPersonRanking: { ...DEFAULT_POINT_PERSON_RANKING },
          harnessQuotas: {
            [harnessQuotaKey("local", "claude", "fable")]: {
              host: "local",
              harness: "claude",
              bucket: "fable",
              state: "exhausted",
              detectedAt: NOW,
            },
          },
          onUpdatePointPersonRanking,
          onOpenTeamSettings: vi.fn(),
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui.settle();
    const frame = tui.lastFrame();

    // All sections present in unified nav
    for (const label of [
      "Assistant",
      "Agent prompt",
      "Point person",
      "Appearance",
      "Quota",
      "Notifications",
      "Board",
      "Teams",
      "Templates",
      "Plugins",
      "Hosts",
    ]) {
      expect(frame).toContain(label);
    }

    // Live roster preview + active quota coverage shown
    expect(frame).toContain("fable");
    expect(frame).toContain("Active coverage: neon covering for fable");

    // Start with 4 families: claude -> gemini -> astra -> other; keep claude first and move astra ahead of gemini!
    await tui.unmount();

    const onSaveCustomOrder = vi.fn(
      async (_next: import("../src/shared/workspace.js").PointPersonRankingConfig) => {},
    );
    const tuiOrder = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "point-person",
          sessions: [fable, neon],
          pointPersonRanking: {
            ...DEFAULT_POINT_PERSON_RANKING,
            familyOrder: ["claude", "gemini", "astra", "other"],
            smallModelPatterns: ["mini", "haiku"],
          },
          harnessQuotas: {
            [harnessQuotaKey("local", "claude", "fable")]: {
              host: "local",
              harness: "claude",
              bucket: "fable",
              state: "exhausted",
              detectedAt: NOW,
            },
          },
          onUpdatePointPersonRanking: onSaveCustomOrder,
          onOpenTeamSettings: vi.fn(),
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tuiOrder.settle();
    const orderFrame = tuiOrder.lastFrame();
    expect(orderFrame).toContain("Active coverage: neon covering for fable");

    // Field 0: change criteria order (→)
    tuiOrder.stdin.write("\x1b[C");
    await tuiOrder.settle();
    // Field 1: move to Family priority, select slot 2 ("astra": → →), press "[" to swap ahead of "gemini"
    tuiOrder.stdin.write("\x1b[B");
    await tuiOrder.settle();
    tuiOrder.stdin.write("\x1b[C");
    tuiOrder.stdin.write("\x1b[C");
    await tuiOrder.settle();
    tuiOrder.stdin.write("[");
    await tuiOrder.settle();
    expect(tuiOrder.lastFrame()).toContain("claude → [astra] → gemini → other");

    // Field 2: move to Small-model tokens, append ", flash", then save (↵)
    tuiOrder.stdin.write("\x1b[B");
    await tuiOrder.settle();
    tuiOrder.stdin.write(", flash");
    await tuiOrder.settle();
    tuiOrder.stdin.write("\r");
    await tuiOrder.settle();

    expect(onSaveCustomOrder).toHaveBeenCalledTimes(1);
    const saved = onSaveCustomOrder.mock.calls[0]?.[0];
    expect(saved?.criteriaOrder).toEqual(["size", "effort", "family"]);
    expect(saved?.familyOrder).toEqual(["claude", "astra", "gemini", "other"]);
    expect(saved?.smallModelPatterns).toEqual(["mini", "haiku", "flash"]);
    await tuiOrder.unmount();

    // Reopen with saved ranking -> preserved verbatim!
    const tuiReopen = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "point-person",
          pointPersonRanking: saved,
          onUpdatePointPersonRanking: onSaveCustomOrder,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tuiReopen.settle();
    expect(tuiReopen.lastFrame()).toContain("claude → astra → gemini → other");
    expect(tuiReopen.lastFrame()).toContain("mini, haiku, flash");
    await tuiReopen.unmount();
  });

  it("edits and saves Quota settings in SettingsModal and persists via daemon updateConfig", async () => {
    const onUpdateConfig = vi.fn(async () => {});
    const tui = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "quota",
          quotaConfig: {
            enabled: true,
            warningThresholdPct: 90,
            resetBufferSeconds: 30,
            notifyTeamChannel: true,
            autoResumeOnReset: true,
          },
          onUpdateConfig,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("Quota & Failover");
    expect(tui.lastFrame()).toContain("90%");
    expect(tui.lastFrame()).toContain("30s");

    // Move to Warning threshold (field 1), step down (← -> 85%), move to Reset buffer (field 2), step up (→ -> 60s), save (↵)
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[D");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();

    expect(onUpdateConfig).toHaveBeenCalledWith({
      quota: {
        enabled: true,
        warningThresholdPct: 85,
        resetBufferSeconds: 60,
        notifyTeamChannel: true,
        autoResumeOnReset: true,
      },
    });
    await tui.unmount();

    // Verify daemon persists quota & notifications cleanly (preserving ntfy credentials)
    const home = makeTempHome();
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify(
        {
          notifications: {
            enabled: true,
            provider: "ntfy",
            ntfy: { server: "https://ntfy.example", topic: "secret-topic", token: "tk_123" },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const snap = await daemon.updateConfig({
      quota: { warningThresholdPct: 85, resetBufferSeconds: 60, notifyTeamChannel: false },
      notifications: { enabled: true, macosBanner: false, rateLimit: { maxPerHour: 10 } },
    });
    expect(daemon.quotaManager.getWarningThresholdPct()).toBe(85);
    expect(daemon.quotaManager.getResetBufferMs()).toBe(60_000);
    expect(daemon.quotaManager.shouldNotifyTeamChannel()).toBe(false);
    expect(snap.quotaConfig?.warningThresholdPct).toBe(85);
    expect(snap.notificationsConfig?.maxPerHour).toBe(10);
    expect(snap.notificationsConfig?.ntfyTopic).toBe("secret-topic");
    expect(snap.notificationsConfig?.hasToken).toBe(true);

    const savedCfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Hq2Config;
    expect(savedCfg.notifications?.ntfy?.token).toBe("tk_123");
    expect(savedCfg.quota?.warningThresholdPct).toBe(85);
  });

  it("edits Notifications (ntfy server/topic, write-only token, per-agent allow/revoke) without exposing stored tokens", async () => {
    const onUpdateConfig = vi.fn(async () => {});
    const onSetNotificationsAllowed = vi.fn(async () => {});
    const fable = makeSession({ id: "s-fable", name: "fable", notificationsAllowed: false });
    const neon = makeSession({ id: "s-neon", name: "neon", notificationsAllowed: true });
    const tui = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "notifications",
          sessions: [fable, neon],
          notificationsConfig: {
            enabled: true,
            provider: "ntfy",
            macosBanner: true,
            maxPerHour: 5,
            ntfyServer: "https://ntfy.sh",
            ntfyTopic: "hq2-alerts",
            hasToken: true,
          },
          onUpdateConfig,
          onSetNotificationsAllowed,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("Notifications");
    expect(frame).toContain("https://ntfy.sh");
    expect(frame).toContain("hq2-alerts");
    expect(frame).toContain("token set — leave blank to keep");
    expect(frame).not.toContain("tk_123");

    // Field 2 (Rate limit): step up -> 10 / hr
    tui.stdin.write("\x1b[B\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();

    // Field 4 (ntfy topic): append "-v2"
    tui.stdin.write("\x1b[B\x1b[B");
    await tui.settle();
    tui.stdin.write("-v2");
    await tui.settle();

    // Field 6 (Agent allowlist): toggle fable -> allowed (Space)
    tui.stdin.write("\x1b[B\x1b[B");
    await tui.settle();
    tui.stdin.write(" ");
    await tui.settle();
    expect(onSetNotificationsAllowed).toHaveBeenCalledWith("s-fable", true);

    // Save (↵) with blank token -> ntfy topic updated, token omitted so daemon keeps stored token intact!
    tui.stdin.write("\r");
    await tui.settle();
    expect(onUpdateConfig).toHaveBeenCalledWith({
      notifications: {
        enabled: true,
        macosBanner: true,
        rateLimit: { maxPerHour: 10 },
        ntfy: {
          server: "https://ntfy.sh",
          topic: "hq2-alerts-v2",
        },
      },
    });
    await tui.unmount();

    // Verify daemon preserves existing token when omitted, replaces token when supplied, and supports session.setNotificationsAllowed RPC
    const home = makeTempHome();
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify(
        {
          notifications: {
            enabled: true,
            provider: "ntfy",
            ntfy: { server: "https://ntfy.sh", topic: "hq2-alerts", token: "secret-orig" },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(home, "state.json"),
      JSON.stringify({ version: 1, teams: [], sessions: [fable] }, null, 2),
      "utf8",
    );
    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    // Omitting token preserves "secret-orig"
    await daemon.updateConfig({
      notifications: { ntfy: { server: "https://ntfy.sh", topic: "hq2-alerts-v2" } },
    });
    const cfgAfterKeep = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Hq2Config;
    expect(cfgAfterKeep.notifications?.ntfy?.topic).toBe("hq2-alerts-v2");
    expect(cfgAfterKeep.notifications?.ntfy?.token).toBe("secret-orig");

    // Supplying write-only replacement token updates it cleanly; snapshot never exposes raw token
    const snapAfterReplace = await daemon.updateConfig({
      notifications: { ntfy: { token: "secret-rotated" } },
    });
    expect(JSON.stringify(snapAfterReplace)).not.toContain("secret-rotated");
    expect(snapAfterReplace.notificationsConfig?.hasToken).toBe(true);
    const cfgAfterReplace = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Hq2Config;
    expect(cfgAfterReplace.notifications?.ntfy?.token).toBe("secret-rotated");

    // RPC session.setNotificationsAllowed flips session flag
    await daemon.handleRpcRequest("session.setNotificationsAllowed", { target: fable.id, allowed: true });
    expect(daemon.getSnapshot().sessions.find((s) => s.id === fable.id)?.notificationsAllowed).toBe(true);
    await daemon.handleRpcRequest("session.setNotificationsAllowed", { target: fable.id, allowed: false });
    expect(daemon.getSnapshot().sessions.find((s) => s.id === fable.id)?.notificationsAllowed).toBeUndefined();
  });

  it("edits Review viewer surface and ide2 binary path in Appearance section and respects env pins", async () => {
    const onChangeViewerSurface = vi.fn();
    const onChangeIde2Bin = vi.fn();
    const tui = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "appearance",
          viewerSurfaceInfo: { surface: "viewer", source: "default" },
          ide2BinInfo: { ide2Bin: "" },
          onChangeViewerSurface,
          onChangeIde2Bin,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("Review viewer");
    expect(tui.lastFrame()).toContain("default (viewer)");
    expect(tui.lastFrame()).toContain("ide2 binary");

    // Move down 4 fields -> Review viewer: cycle default -> viewer -> browser -> iterm -> default
    tui.stdin.write("\x1b[B\x1b[B\x1b[B\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(onChangeViewerSurface).toHaveBeenLastCalledWith("viewer");
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(onChangeViewerSurface).toHaveBeenLastCalledWith("browser");
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(onChangeViewerSurface).toHaveBeenLastCalledWith("iterm");
    expect(tui.lastFrame()).toContain("iTerm2 browser tab (viewer.json)");
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(onChangeViewerSurface).toHaveBeenLastCalledWith(null);

    // Move down to field 5 (ide2 binary), type path and save (↵), then clear (Ctrl+X)
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("/usr/local/bin/ide2");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(onChangeIde2Bin).toHaveBeenCalledWith("/usr/local/bin/ide2");
    tui.stdin.write("\x18"); // Ctrl+X clear
    await tui.settle();
    expect(onChangeIde2Bin).toHaveBeenLastCalledWith(null);
    await tui.unmount();

    // Env pins block editing for both Review viewer and ide2 binary
    process.env.HQ2_VIEWER_SURFACE = "browser";
    process.env.HQ2_IDE2_BIN = "/opt/pinned/ide2";
    const onChangePinned = vi.fn();
    const onChangeIde2Pinned = vi.fn();
    const tui2 = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "appearance",
          viewerSurfaceInfo: { surface: "browser", source: "env" },
          onChangeViewerSurface: onChangePinned,
          onChangeIde2Bin: onChangeIde2Pinned,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui2.settle();
    expect(tui2.lastFrame()).toContain("pinned by HQ2_VIEWER_SURFACE");
    tui2.stdin.write("\x1b[B\x1b[B\x1b[B\x1b[B");
    await tui2.settle();
    tui2.stdin.write(" ");
    await tui2.settle();
    expect(onChangePinned).not.toHaveBeenCalled();
    tui2.stdin.write("\x1b[B");
    await tui2.settle();
    tui2.stdin.write("\r");
    await tui2.settle();
    expect(onChangeIde2Pinned).not.toHaveBeenCalled();
    expect(tui2.lastFrame()).toContain("pinned by HQ2_IDE2_BIN");
    await tui2.unmount();
  });

  it("AgentsDrawer shows covering, quota paused, and waiting badges matching resolveConversationPointPersonDetails", async () => {
    const fable = makeSession({ id: "s-fable", name: "fable", status: "quota_limited" });
    const neon = makeSession({
      id: "s-neon",
      name: "neon",
      harness: "agy",
      model: "gemini-4-neon",
      settings: { model: "gemini-4-neon", effort: "high" },
    });

    const coveringDetails = resolveConversationPointPersonDetails({
      conversationId: teamConversationId("t-improve"),
      participants: [fable, neon],
      ranking: DEFAULT_POINT_PERSON_RANKING,
      harnessQuotas: {
        [harnessQuotaKey("local", "claude", "fable")]: {
          host: "local",
          harness: "claude",
          bucket: "fable",
          state: "exhausted",
          detectedAt: NOW,
        },
      },
    });
    const tui = await renderTui(
      <AgentsDrawer
        width={54}
        height={24}
        title="Agents (2)"
        channelTitle="#hq2-improve"
        members={[fable, neon]}
        pointPersonId={coveringDetails.effective?.id}
        pointPersonDetails={coveringDetails}
        selectedIndex={0}
        focused={true}
        narrowMode={false}
        onOpenPanes={() => {}}
        onOpenSession={() => {}}
        onSetPointPerson={() => {}}
        onClose={() => {}}
      />,
      { columns: 60, rows: 26 },
    );
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("point person · quota paused");
    expect(frame).toContain("point person · covering");
    await tui.unmount();

    const waitingDetails = resolveConversationPointPersonDetails({
      conversationId: teamConversationId("t-improve"),
      participants: [fable, { ...neon, status: "quota_limited" }],
      ranking: DEFAULT_POINT_PERSON_RANKING,
    });
    const tui2 = await renderTui(
      <AgentsDrawer
        width={54}
        height={24}
        title="Agents (2)"
        channelTitle="#hq2-improve"
        members={[fable, { ...neon, status: "quota_limited" }]}
        pointPersonId={waitingDetails.effective?.id}
        pointPersonDetails={waitingDetails}
        selectedIndex={0}
        focused={true}
        narrowMode={false}
        onOpenPanes={() => {}}
        onOpenSession={() => {}}
        onSetPointPerson={() => {}}
        onClose={() => {}}
      />,
      { columns: 60, rows: 26 },
    );
    await tui2.settle();
    expect(tui2.lastFrame()).toContain("Waiting for a point person");
    await tui2.unmount();
  });

  it("WorkspaceApp opens SettingsModal at point-person on /ranking and lists all Settings sections in Ctrl+K", async () => {
    const team: Team = {
      id: "t-improve",
      name: "hq2-improve",
      boardChannel: "hq/hq2-improve",
      cwd: "/workspace/hq2",
      createdAt: NOW,
    };
    const fable = makeSession({ id: "s-fable", name: "fable" });
    const neon = makeSession({
      id: "s-neon",
      name: "neon",
      harness: "agy",
      model: "gemini-4-neon",
      settings: { model: "gemini-4-neon", effort: "high" },
    });
    const snapshot: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [fable, neon],
      teams: [team],
      hosts: [{ alias: "local", target: "local", status: "connected", harnesses: [] }],
      harnesses: [{ id: "claude", name: "Claude", available: true, binary: "claude", source: "builtin" }],
      boardConfigured: true,
      pluginViews: [],
      plugins: [],
      workspace: {
        version: 1,
        groups: [],
        removedGroupChannels: [],
        pointPersonByConversation: {},
        pointPersonRanking: { ...DEFAULT_POINT_PERSON_RANKING },
        paneLayouts: {},
        removedThreadGuests: {},
        localConversations: {},
        activityReadIds: [],
        settledDecisionIds: [],
      },
    };
    const backend: WorkspaceRedesignBackend = {
      getSnapshot: vi.fn(async () => snapshot),
      subscribe: () => () => {},
      capturePane: vi.fn(async () => ""),
      sendInput: vi.fn(async () => ({ delivered: true, steered: false, queued: false })),
      createSession: vi.fn(async () => fable),
      createTeam: vi.fn(async () => ({ team, sessions: [fable, neon] })),
      addTeamMember: vi.fn(async () => fable),
      stopSession: vi.fn(async () => {}),
      startSession: vi.fn(async () => {}),
      stopTeam: vi.fn(async () => {}),
      startTeam: vi.fn(async () => {}),
      discoverExternalSessions: vi.fn(async () => []),
      importSession: vi.fn(async () => fable),
      listTemplates: vi.fn(async () => []),
      listAllTemplates: vi.fn(async () => loadAllTemplatesAndPrompts({ hq2Home: "/tmp/nonexistent-hq2-home" })),
      listBoardThreads: vi.fn(async () => []),
      readBoardThread: vi.fn(async () => null),
      postBoardMessage: vi.fn(async () => null),
      replyBoardThread: vi.fn(async () => null),
      togglePlugin: vi.fn(async () => {}),
      removePlugin: vi.fn(async () => {}),
      installPlugin: vi.fn(async () => {}),
      addHost: vi.fn(async () => {}),
      removeHost: vi.fn(async () => {}),
      invokePluginRpc: vi.fn(async () => null),
      openInIde2: vi.fn(async () => {}),
      attachSession: vi.fn(async () => {}),
      updateConfig: vi.fn(async () => snapshot),
      updatePointPersonRanking: vi.fn(async (p) => ({
        ...DEFAULT_POINT_PERSON_RANKING,
        ...p,
      })),
      setPluginApprovals: vi.fn(async (p) => ({ enabled: p.enabled })),
    };

    const tui = await renderTui(
      <WorkspaceApp backend={backend} cwd="/workspace/hq2" initialSnapshot={snapshot} />,
      { columns: 130, rows: 34 },
    );
    await tui.settle();

    // Open Ctrl+K palette and search for "Settings:"
    tui.stdin.write("\x0b");
    await tui.settle();
    tui.stdin.write("Settings: Quota");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Settings: Quota");
    tui.stdin.write("\x1b"); // close palette
    await tui.settle();

    // Open Ctrl+K palette and launch Settings: Point person ranking -> opens SettingsModal at Point person!
    tui.stdin.write("\x0b");
    await tui.settle();
    tui.stdin.write("Settings: Point person ranking");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();

    const settingsFrame = tui.lastFrame();
    expect(settingsFrame).toContain("hq2 Settings · Point person");
    expect(settingsFrame).toContain("Criteria order");
    expect(settingsFrame).toContain("Family priority");

    // Close SettingsModal (Esc to nav, Esc to close) and test `/ranking` slash command directly from composer
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("hq2 Settings · Point person");

    tui.stdin.write("/ranking\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("hq2 Settings · Point person");
    await tui.unmount();
  });

  it("edits Board Routing & Sync (poll interval, chatter limit, paired humans with <principal>::<actor>, Slack-synced channels) and persists via daemon", async () => {
    const onUpdateConfig = vi.fn(async () => {});
    const onSetPairedHumans = vi.fn(async () => {});
    const onSetSlackSyncedChannels = vi.fn(async () => {});
    const tui = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "board",
          initialBoardSubTab: "routing",
          boardPollIntervalMs: 2000,
          chatterLimit: { maxWakeups: 8, windowMs: 300_000 },
          pairedHumanActorIds: ["slack::U111"],
          pairedHumanHandles: ["alice"],
          trustedSyncPrincipals: ["prj_sync_1"],
          slackSyncedChannels: ["hq/core"],
          onUpdateConfig,
          onSetPairedHumans,
          onSetSlackSyncedChannels,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("Board Routing & Sync");
    expect(tui.lastFrame()).toContain("2000ms");
    expect(tui.lastFrame()).toContain("slack::U111");

    // Step Poll interval (field 0: → -> 5000ms), Chatter max (field 1: → -> 12), Chatter window (field 2: → -> 10m)
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\x1b[B\x1b[C");
    await tui.settle();
    tui.stdin.write("\x1b[B\x1b[C");
    await tui.settle();
    // Field 3 (Paired actor IDs): append ", slack::U222"
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write(", slack::U222");
    await tui.settle();
    // Field 6 (Slack-synced channels): append ", hq/alerts"
    tui.stdin.write("\x1b[B\x1b[B\x1b[B");
    await tui.settle();
    tui.stdin.write(", hq/alerts");
    await tui.settle();
    // Save (↵)
    tui.stdin.write("\r");
    await tui.settle();

    expect(onUpdateConfig).toHaveBeenCalledWith({
      board: { pollIntervalMs: 3000 },
      chatterLimit: { maxWakeups: 12, windowMs: 600_000 },
    });
    expect(onSetPairedHumans).toHaveBeenCalledWith({
      actorIds: ["slack::U111", "slack::U222"],
      handles: ["alice"],
      trustedPrincipals: ["prj_sync_1"],
    });
    expect(onSetSlackSyncedChannels).toHaveBeenCalledWith({
      channels: ["hq/core", "hq/alerts"],
    });
    await tui.unmount();

    // Verify daemon persists board.pollIntervalMs, chatterLimit, and custom callsigns cleanly
    const home = makeTempHome();
    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const snap = await daemon.updateConfig({
      board: { pollIntervalMs: 5000 },
      chatterLimit: { maxWakeups: 12, windowMs: 600_000 },
      callsigns: ["miles", "coltrane"],
    });
    expect(snap.boardPollIntervalMs).toBe(5000);
    expect(snap.chatterLimit).toEqual({ maxWakeups: 12, windowMs: 600_000 });
    expect(snap.callsigns).toEqual(["miles", "coltrane"]);
    const saved = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Hq2Config;
    expect(saved.board?.pollIntervalMs).toBe(5000);
    expect(saved.chatterLimit).toEqual({ maxWakeups: 12, windowMs: 600_000 });
    expect(saved.callsigns).toEqual(["miles", "coltrane"]);

    // Clearing callsigns resets back to default pool (undefined in config.json)
    const snapCleared = await daemon.updateConfig({ callsigns: null });
    expect(snapCleared.callsigns).toBeUndefined();
  });

  it("edits Plugin Approvals (switch + team allowlist) and Slack plugin settings via operator plugin.cli without leaking tokens", async () => {
    const onSetPluginApprovals = vi.fn(async (p) => ({ enabled: p.enabled, teamIds: p.teamIds ?? undefined }));
    const onRunPluginCli = vi.fn(async () => ({ exitCode: 0, stdout: "ok\n", stderr: "" }));
    const tui = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "plugins",
          initialPluginsSubTab: "integrations",
          plugins: [
            {
              id: "slack",
              name: "Slack Bridge",
              version: "1.0.0",
              host: "daemon",
              enabled: true,
              linked: false,
              source: "builtin",
              permissions: ["network", "approval-control"],
              state: "active",
            },
          ],
          pluginApprovalsEnabled: true,
          pluginApprovalTeamIds: undefined,
          initialSlackStatus: {
            slackUserId: "U001",
            botToken: "present (keychain)",
            appToken: "present (keychain)",
            digest: { enabled: true, time: "09:00" },
            channelMappings: [{ slackChannel: "#eng", boardChannel: "hq/eng" }],
          },
          onSetPluginApprovals,
          onRunPluginCli,
        })}
      />,
      { columns: 110, rows: 32 },
    );
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("Plugin Approvals & Slack");
    expect(frame).toContain("present (keychain)");
    expect(frame).toContain("U001");
    expect(frame).toContain("#eng=hq/eng");

    // Field 0 (Plugin approvals): toggle off (Space)
    tui.stdin.write(" ");
    await tui.settle();
    // Field 1 (Team scope): switch all teams -> allowlist (→)
    tui.stdin.write("\x1b[B\x1b[C");
    await tui.settle();
    // Field 2 (Allowed team IDs): enter "t-core, t-ops"
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("t-core, t-ops");
    await tui.settle();
    // Field 5 (Slack mappings): append ", #alerts=hq/alerts"
    tui.stdin.write("\x1b[B\x1b[B\x1b[B");
    await tui.settle();
    tui.stdin.write(", #alerts=hq/alerts");
    await tui.settle();
    // Save (↵)
    tui.stdin.write("\r");
    await tui.settle();

    expect(onSetPluginApprovals).toHaveBeenCalledWith({
      enabled: false,
      teamIds: ["t-core", "t-ops"],
    });
    expect(onRunPluginCli).toHaveBeenCalledWith("slack", [
      "setup",
      "--user",
      "U001",
      "--digest",
      "09:00",
    ]);
    expect(onRunPluginCli).toHaveBeenCalledWith("slack", [
      "channels",
      "add",
      "#alerts",
      "hq/alerts",
    ]);
    await tui.unmount();
  });

  it("edits Team manual point person, cooperation mode, and team context in TeamSettingsModal and group point person in Settings -> Teams", async () => {
    const team: Team = {
      id: "t-core",
      name: "core",
      boardChannel: "hq/core",
      cwd: "/workspace/hq2",
      templateName: "jam",
      context: "Ship cleanly",
      createdAt: NOW,
    };
    const fable = makeSession({ id: "s-fable", name: "fable", teamId: "t-core" });
    const neon = makeSession({ id: "s-neon", name: "neon", teamId: "t-core", harness: "agy" });
    const onSave = vi.fn(async () => {});
    const onSetPointPerson = vi.fn(async () => {});
    const onUpdateTeamTemplate = vi.fn(async () => {});
    const onUpdateTeamContext = vi.fn(async () => {});
    const onClose = vi.fn();

    const tui = await renderTui(
      <TeamSettingsModal
        team={team}
        teamHarnesses={[]}
        teamMembers={[fable, neon]}
        pointPersonOverrideId={undefined}
        availableTemplates={["jam", "delivery"]}
        onSetPointPerson={onSetPointPerson}
        onUpdateTeamTemplate={onUpdateTeamTemplate}
        onUpdateTeamContext={onUpdateTeamContext}
        onSave={onSave}
        onClose={onClose}
      />,
      { columns: 100, rows: 28 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("Manual point person");
    expect(tui.lastFrame()).toContain("Cooperation mode");
    expect(tui.lastFrame()).toContain("Team context");

    // Navigate past 5 base rows (0..4) to row 5 (Manual point person) -> select neon (→ →)
    tui.stdin.write("\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C\x1b[C");
    await tui.settle();
    // Row 6 (Cooperation mode): jam -> delivery (→)
    tui.stdin.write("\x1b[B\x1b[C");
    await tui.settle();
    // Row 7 (Team context): append " daily"
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write(" daily");
    await tui.settle();
    // Save (↵)
    tui.stdin.write("\r");
    await tui.settle();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSetPointPerson).toHaveBeenCalledWith("s-neon");
    expect(onUpdateTeamTemplate).toHaveBeenCalledWith("delivery");
    expect(onUpdateTeamContext).toHaveBeenCalledWith("Ship cleanly daily");
    await tui.unmount();

    // Group manual point person directly in Settings -> Teams
    const onSetGroupPp = vi.fn(async () => {});
    const tuiGroups = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "teams",
          teams: [],
          sessions: [fable, neon],
          groups: [
            {
              id: "g-triage",
              name: "triage",
              boardChannel: "hq/group-triage",
              memberSessionIds: [fable.id, neon.id],
              memberTeamIds: [],
              createdAt: NOW,
            },
          ],
          onSetPointPerson: onSetGroupPp,
          onOpenTeamSettings: vi.fn(),
        })}
      />,
      { columns: 110, rows: 28 },
    );
    await tuiGroups.settle();
    expect(tuiGroups.lastFrame()).toContain("group · triage");
    expect(tuiGroups.lastFrame()).toContain("Point person: auto (ranking)");
    tuiGroups.stdin.write("\x1b[C");
    await tuiGroups.settle();
    expect(onSetGroupPp).toHaveBeenCalledWith(groupConversationId("g-triage"), "s-fable");
    await tuiGroups.unmount();
  });
});
