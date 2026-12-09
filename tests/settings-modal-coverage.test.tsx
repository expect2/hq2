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
  resolveConversationPointPersonDetails,
  teamConversationId,
} from "../src/shared/workspace.js";
import { SettingsModal, type SettingsModalProps } from "../src/tui/modals/SettingsModal.js";
import { AgentsDrawer } from "../src/tui/redesign/SidePanels.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  delete process.env.HQ2_VIEWER_SURFACE;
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

    // Change criteria order (→) then move down to family order (↓) and rotate (→), then save (↵)
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();

    expect(onUpdatePointPersonRanking).toHaveBeenCalledTimes(1);
    const saved = onUpdatePointPersonRanking.mock.calls[0]?.[0];
    expect(saved?.criteriaOrder).toEqual(["size", "effort", "family"]);
    expect(saved?.familyOrder).toEqual(["gemini", "astra", "claude"]);
    await tui.unmount();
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

  it("edits Notifications & toggles Phone / plugin approvals live inside SettingsModal", async () => {
    const onUpdateConfig = vi.fn(async () => {});
    const onSetPluginApprovals = vi.fn(async (p) => ({ enabled: p.enabled }));
    const tui = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "notifications",
          notificationsConfig: {
            enabled: true,
            provider: "ntfy",
            macosBanner: true,
            maxPerHour: 5,
            ntfyServer: "https://ntfy.sh",
            ntfyTopic: "hq2-alerts",
            hasToken: true,
          },
          pluginApprovalsEnabled: true,
          pluginApprovalTeamIds: ["t-core"],
          pairedHumanActorIds: ["slack:U123"],
          pairedHumanHandles: ["meir"],
          slackSyncedChannels: ["hq/core"],
          onUpdateConfig,
          onSetPluginApprovals,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("Notifications & Phone Approvals");
    expect(frame).toContain("ntfy: https://ntfy.sh / hq2-alerts (token set)");
    expect(frame).toContain("Team allowlist: t-core");
    expect(frame).toContain("Paired humans: 2 · Slack synced channels: 1");

    // Move to field 3 (Phone approvals) and press Space -> toggles live via onSetPluginApprovals!
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write(" ");
    await tui.settle();

    expect(onSetPluginApprovals).toHaveBeenCalledWith({ enabled: false });

    // Move back to Rate limit (field 2), increase (→ -> 10 / hr), and save (↵)
    tui.stdin.write("\x1b[A");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();

    expect(onUpdateConfig).toHaveBeenCalledWith({
      notifications: {
        enabled: true,
        macosBanner: true,
        rateLimit: { maxPerHour: 10 },
      },
    });
    await tui.unmount();
  });

  it("edits Review viewer surface in Appearance section and respects HQ2_VIEWER_SURFACE pin", async () => {
    const onChangeViewerSurface = vi.fn();
    const tui = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "appearance",
          viewerSurfaceInfo: { surface: "viewer", source: "default" },
          onChangeViewerSurface,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("Review viewer");
    expect(tui.lastFrame()).toContain("viewer");

    // Move down 4 fields (Theme -> Mouse -> Reduced motion -> Local analytics -> Review viewer) and press →
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();

    expect(onChangeViewerSurface).toHaveBeenCalledWith("browser");
    expect(tui.lastFrame()).toContain("Saved review viewer browser");
    await tui.unmount();

    // Env pin blocks editing
    process.env.HQ2_VIEWER_SURFACE = "browser";
    const onChangePinned = vi.fn();
    const tui2 = await renderTui(
      <SettingsModal
        {...makeSettingsProps({
          initialSection: "appearance",
          viewerSurfaceInfo: { surface: "browser", source: "env" },
          onChangeViewerSurface: onChangePinned,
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
});
