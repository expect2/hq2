import { HQ2_BUILD_ID } from "../shared/build-info.js";
import { findSessionTarget } from "../shared/session-target.js";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createElement } from "react";
import { normalizeChannel, parseBoardMessagesJson } from "../daemon/board-router.js";
import {
  backfillManagedBootMarkerIfNeeded,
  type BootExecFile,
  checkLinuxLingerStatus,
  clearPendingUpgradeNotice,
  type EndpointSupervisorInspection,
  formatLinuxLingerWarning,
  formatWorkingAgentsSkipRestartMessage,
  inspectEndpointSupervisor,
  inspectRunningDaemonForUpgrade,
  installBootPersistence,
  parseLaunchctlPrintOutput,
  readPendingUpgradeNotice,
  removeHq2InstallerPathBlocks,
  type RunningDaemonUpgradeInfo,
  sameFilesystemEndpointPath,
  terminateVerifiedIncumbentDaemon,
  uninstallBootPersistence,
  UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE,
  verifySupervisedHandover,
  writeBootOwnershipMarker,
} from "../daemon/boot.js";
import {
  resolveServiceFileEndpoint,
  type SupervisorExecFile,
} from "../daemon/supervisor.js";
import {
  connectOrStartDaemonSocket,
  detectMacPreLoginGuiDomain,
  formatMacPreLoginHint,
  Hq2Client,
  inspectExistingDaemonPid,
  resolveDaemonEndpoint,
} from "../daemon/client.js";
import { loadHq2Config, loadRosterPresets, readGlobalConfigStrict, saveGlobalHq2Config } from "../daemon/config.js";
import { pickForwardedJevEnv } from "../shared/jev.js";
import {
  clearAnalyticsData,
  formatAnalyticsReport,
  generateAnalyticsReport,
  getAnalyticsStatus,
  readAnalyticsEvents,
} from "../shared/analytics.js";
import { formatActivityLogReport, generateActivityLogReport } from "../shared/activity-log-report.js";
import {
  classifyPidAsHq2Daemon,
  isPidHq2Daemon,
  type PidDaemonClassification,
  probeHealthyDaemonSocket,
  runDaemonCli,
} from "../daemon/entry-cli.js";
import {
  probeIde2SupportsReview,
  resolveBinEntry,
  resolveIde2BinaryWithSource,
  validateIde2BinPath,
} from "../daemon/ide2-bridge.js";
import {
  getOperatorViewerPrefPath,
  parseViewerSurface,
  readOperatorViewerIde2Bin,
  readOperatorViewerSurface,
  writeOperatorViewerIde2Bin,
  writeOperatorViewerSurface,
} from "../daemon/viewer-pref.js";
import { createReviewUrlOpener, getViewerBinPath, MacViewer } from "../tui/viewer/mac-viewer.js";
import { getHarnessInstallHint } from "../daemon/harnesses/probe.js";
import { parseRawHookStdin } from "../daemon/hooks-receiver.js";
import {
  installPlugin,
  loadPluginLockfile,
  readPluginManifest,
  removePlugin,
  scaffoldPluginStarter,
  setPluginEnabled,
  updatePlugin,
} from "../daemon/plugins/installer.js";
import { buildSshAttachArgs } from "../daemon/ssh-host.js";
import {
  formatQuotaCountdown,
  formatQuotaHarnessLabel,
  formatQuotaResetClock,
  resolveEffectiveQuotaForSession,
} from "../daemon/quota.js";
import { ensureHq2AgentSkills, uninstallHq2Skill } from "../daemon/skill-install.js";
import { TmuxController } from "../daemon/tmux.js";
import { findWorkspaceRoot, inspectGitRepo } from "../daemon/worktree.js";
import { appendLog, getDaemonLogPath, getTuiLogPath, readRecentLogLines } from "../shared/logger.js";
import { getEffectiveHomeDir, getHq2Home, getHq2Paths, isPreviewHq2Home } from "../shared/paths.js";
import {
  isReadOnlyApprovalPluginCliArgs,
  OPERATOR_ONLY_PLUGIN_CLI_ERROR,
} from "../shared/plugin-protocol.js";
import {
  DEFAULT_MAX_HELPERS_PER_AGENT,
  EFFORT_LEVELS,
  MAX_MAX_HELPERS_PER_AGENT,
  MIN_MAX_HELPERS_PER_AGENT,
} from "../shared/protocol.js";
import type {
  AgentBroadcastParams,
  AgentBroadcastResult,
  AgentDecisionParams,
  AgentDecisionResult,
  AgentNotifyParams,
  AgentNotifyRequestParams,
  AgentNotifyRequestResult,
  AgentNotifyResult,
  AgentSendParams,
  AgentSendResult,
  AgentSession,
  AssistantCodeEditPolicy,
  AssistantSendResult,
  AssistantStateSnapshot,
  BoardAuthStatus,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  ConfigureBoardParams,
  CreateSessionParams,
  CreateTeamParams,
  DaemonSnapshot,
  DeferredQuotaContext,
  EffortLevel,
  EphemeralEffortSetting,
  ExternalSessionCandidate,
  HarnessId,
  HarnessQuotaState,
  HookEventPayload,
  HookEventResponse,
  HostConfig,
  Ide2RepoCandidate,
  ImportSessionParams,
  MoveSessionParams,
  NotificationPriority,
  NotificationStatusSnapshot,
  PermissionMode,
  RenderedSystemPromptPreview,
  ResolveIde2TargetsParams,
  RespondWorkCleanupParams,
  RestartAgentsForPromptResult,
  SandboxMode,
  SpawnWorkParams,
  SpawnWorkResult,
  Team,
  TeamAddMemberParams,
  TeleportGitMode,
  TeleportSessionParams,
  TeleportSessionResult,
  TriStateToggle,
  UpdateHq2ConfigParams,
  UpdateTeamContextParams,
  UpdateTeamSettingsParams,
  UpdateTeamTemplateParams,
  WorkDoneParams,
  WorkDoneResult,
  WorkListItem,
  WorkListParams,
  WorkSendParams,
  WorkSendResult,
  WorkStopParams,
} from "../shared/protocol.js";
import {
  isSystemPromptMarkdown,
  loadAllTemplates,
  loadAllTemplatesAndPrompts,
  prepareTemplateForEdit,
  resetTemplateOverride,
  validateAgentSystemPromptTemplate,
  type AllTemplatesResult,
  type PluginTemplateEntry,
  type TeamTemplate,
} from "../shared/templates.js";
import type { PointPersonRankingConfig, SavedPaneSlot } from "../shared/workspace.js";
import { Hq2App } from "../tui/App.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../tui/redesign/WorkspaceApp.js";
import { createFileReadStateStore } from "../tui/redesign/read-state.js";
import { WatchAgentView } from "./watch.js";
import { runPageCli } from "./page.js";
import {
  runSlackAgentDmEnableWizard,
  runSlackPersonasSyncWizard,
  runSlackSetupWizard,
} from "./slack-wizard.js";
import { mount } from "../tui/session.js";

export async function runCli(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;

  if (cmd === "preview") {
    assertNotBlockedInAgentSession("preview");
    // Isolated preview launcher (reviews 453, 465, 466): dedicated home, socket, and tmux server;
    // NEVER writes global ~/.codex/hooks.json, ~/.gemini/config/hooks.json, or ~/.agents/skills/hq2!
    const previewHome = process.env.HQ2_PREVIEW_HOME?.trim() || join(homedir(), ".hq2-preview");
    process.env.HQ2_HOME = previewHome;
    process.env.HQ2_SOCKET = join(previewHome, "hq2d.sock");
    process.env.HQ2_TMUX_SOCKET = process.env.HQ2_PREVIEW_TMUX_SOCKET?.trim() || "hq2-preview";
    process.env.HQ2_PREVIEW = "1";
    process.env.HQ2_NO_GLOBAL_HOOKS = "1";
    const useLegacy = rest.includes("--legacy");
    await launchTui({ legacy: useLegacy });
    return;
  }

  if (!cmd || cmd === "--legacy" || cmd === "--redesign") {
    assertNotBlockedInAgentSession("tui");
    const useLegacy =
      cmd === "--legacy" ||
      rest.includes("--legacy") ||
      (cmd !== "--redesign" && process.env.HQ2_UI === "legacy");
    await launchTui({ legacy: useLegacy });
    return;
  }

  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "-v" || cmd === "--version") {
    console.log("hq2 0.1.0");
    return;
  }

  if (cmd === "install-skill") {
    const flags = parseFlags(rest);
    if (flags.has("help") || rest.includes("-h")) {
      console.log(
        [
          "hq2 install-skill — install the built-in hq2 multi-agent coordination skill",
          "",
          "Usage:",
          "  hq2 install-skill                 Install to ~/.agents/skills/hq2/SKILL.md (+ symlink ~/.claude/skills/hq2)",
          "  hq2 install-skill --claude        Install directly to ~/.claude/skills/hq2/SKILL.md",
          "  hq2 install-skill --dir <path>    Install to a custom skill directory",
        ].join("\n"),
      );
      return;
    }
    const res = ensureHq2AgentSkills({
      targetDir: flags.get("dir"),
      claudeDirect: flags.has("claude"),
    });
    console.log(`Installed hq2 agent skill to ${res.primarySkillPath}`);
    for (const linked of res.linkedPaths) {
      console.log(`Linked skill at ${linked}`);
    }
    if (res.skippedHarnessRoots.length > 0) {
      console.log(
        `Skipped harness skill links (directory not present yet): ${res.skippedHarnessRoots.join(", ")} (re-run \`hq2 install-skill\` after installing those CLIs)`,
      );
    }
    for (const plugSkill of res.pluginSkillPaths) {
      console.log(`Installed plugin skill at ${plugSkill}`);
    }
    return;
  }

  if (cmd === "uninstall") {
    await handleUninstall(rest);
    return;
  }

  if (cmd === "daemon") {
    await runDaemonCli(rest);
    return;
  }

  if (cmd === "restart") {
    await handleDaemonRestart(rest);
    return;
  }

  if (cmd === "internal") {
    await handleInternal(rest);
    return;
  }

  if (cmd === "template") {
    await handleTemplate(rest);
    return;
  }

  if (cmd === "prompt" && rest[0] !== "show") {
    await handlePromptOffline(rest);
    return;
  }

  if (cmd === "plugin") {
    await handlePlugin(rest);
    return;
  }

  if (cmd === "config") {
    await handleConfig(rest);
    return;
  }

  if (cmd === "analytics") {
    await handleAnalytics(rest);
    return;
  }

  if (cmd === "activity-log") {
    await handleAnalytics(["activity", ...rest]);
    return;
  }

  if (cmd === "page") {
    await runPageCli(rest);
    return;
  }

  if (cmd === "logs") {
    const flags = parseFlags(rest);
    const maxLines = Number.parseInt(flags.get("lines") ?? "80", 10) || 80;
    const grepPat = flags.get("grep")?.trim().toLowerCase();
    const streamTarget = flags.get("stream")?.trim();

    let targetPath = flags.has("tui") ? getTuiLogPath() : getDaemonLogPath();
    if (streamTarget) {
      const paths = getHq2Paths();
      const streamsDir = join(paths.home, "streams");
      let resolvedId = streamTarget;
      if (!existsSync(join(streamsDir, `${resolvedId}.items.jsonl`))) {
        try {
          const stateRaw = existsSync(paths.statePath)
            ? (JSON.parse(readFileSync(paths.statePath, "utf8")) as { sessions?: AgentSession[] })
            : null;
          const found = stateRaw?.sessions?.find(
            (s) =>
              s.id === streamTarget ||
              s.name === streamTarget ||
              s.boardProfile === streamTarget ||
              s.title === streamTarget,
          );
          if (found) resolvedId = found.id;
        } catch {
          // fall back to literal streamTarget
        }
      }
      targetPath = join(streamsDir, `${resolvedId}.items.jsonl`);
    }

    let lines = readRecentLogLines(targetPath, grepPat ? Math.max(maxLines * 20, 2000) : maxLines);
    if (grepPat) {
      lines = lines.filter((l) => l.toLowerCase().includes(grepPat)).slice(-maxLines);
    }
    console.log(
      `=== ${targetPath} (${lines.length} lines${grepPat ? ` matching "${grepPat}"` : ""}) ===`,
    );
    if (lines.length === 0) {
      console.log("(no matching log entries)");
    } else {
      console.log(lines.join("\n"));
    }
    return;
  }

  const shouldForwardEnv = !process.env.HQ2_SESSION_ID && cmd !== "down";
  const client = new Hq2Client({
    ...(cmd === "doctor" || cmd === "diag" ? { autoStart: false } : {}),
    ...(shouldForwardEnv
      ? {
          onConnected: async (peer, { socketPath }) => {
            await forwardJevEnvToDaemon(peer, process.env, { socketPath });
          },
        }
      : {}),
  });
  try {
    switch (cmd) {
      case "doctor":
      case "diag": {
        const flags = parseFlags(rest);
        let diag: Record<string, unknown>;
        try {
          await client.call("harnesses.refresh").catch((err) => {
            if (/Unknown RPC method/i.test(err instanceof Error ? err.message : String(err))) {
              return;
            }
            throw err;
          });
          diag = await client.call<Record<string, unknown>>("daemon.diag");
        } catch (err) {
          const diagnosis = await diagnoseDoctorConnectFailure(err);
          if (diagnosis) {
            throw new Error(diagnosis);
          }
          throw err;
        }
        if (process.platform === "linux" && diag.linuxLinger === undefined) {
          diag.linuxLinger = await checkLinuxLingerStatus();
        }
        enrichDiagnosticsWithBuildInfo(diag, HQ2_BUILD_ID);
        const doctorEndpoint = resolveDaemonEndpoint();
        const diagHq2Home =
          typeof diag.hq2Home === "string" && diag.hq2Home.trim()
            ? diag.hq2Home.trim()
            : doctorEndpoint.hq2Home;
        const diagSocketPath =
          typeof diag.socketPath === "string" && diag.socketPath.trim()
            ? diag.socketPath.trim()
            : doctorEndpoint.socketPath;
        const supervisorInfo = await inspectEndpointSupervisor({
          hq2Home: diagHq2Home,
          socketPath: diagSocketPath,
        });
        enrichDiagnosticsWithServiceManager(diag, supervisorInfo, {
          socketPid: client.handshake?.pid ?? null,
          hq2Home: diagHq2Home,
        });
        if (flags.has("json")) {
          console.log(JSON.stringify(diag, null, 2));
        } else {
          printDiagnosticsSummary(diag);
        }
        break;
      }

      case "quota": {
        await handleQuota(client, rest);
        break;
      }

      case "notify": {
        await handleNotify(client, rest);
        break;
      }

      case "assistant": {
        await handleAssistant(client, rest);
        break;
      }

      case "artifact": {
        await handleArtifact(client, rest);
        break;
      }

      case "prompt": {
        await handlePromptShow(client, rest.slice(1));
        break;
      }

      case "watch": {
        assertNotBlockedInAgentSession("watch");
        const target = rest.find((a) => !a.startsWith("-"));
        if (!target) {
          throw new Error("Usage: hq2 watch <agent-id-or-name>");
        }
        await client.connect();
        // Loop so taking control from inside a pane never destroys the pane on return (review 454)!
        while (true) {
          let takeControlReq: { session: AgentSession; allowInterrupt?: boolean } | null = null;
          const mounted = await mount(
            createElement(WatchAgentView, {
              client,
              target,
              onTakeControl: (s, opts) => {
                takeControlReq = { session: s, allowInterrupt: opts?.allowInterrupt };
                mounted.unmount();
              },
            }),
          );
          await mounted.waitUntilExit();
          if (!takeControlReq) break;

          const req = takeControlReq as { session: AgentSession; allowInterrupt?: boolean };
          let snap = await client.snapshot();
          if (req.allowInterrupt === false) {
            const cur = snap.sessions.find((x) => x.id === req.session.id);
            if (
              cur?.runtimeMode === "protocol" &&
              (cur.status === "working" || cur.status === "waiting_for_input")
            ) {
              await new Promise<void>((resolveWait) => {
                const unsub = client.onEvent((evt) => {
                  const updated =
                    evt.type === "session.updated" && evt.session.id === req.session.id
                      ? evt.session
                      : evt.type === "snapshot"
                        ? evt.snapshot.sessions.find((x) => x.id === req.session.id)
                        : undefined;
                  if (
                    updated &&
                    (updated.runtimeMode !== "protocol" ||
                      (updated.status !== "working" && updated.status !== "waiting_for_input"))
                  ) {
                    unsub();
                    resolveWait();
                  }
                });
              });
              snap = await client.snapshot();
            }
          }

          const prep = await client.call<{
            session: AgentSession;
            tmuxSession: string;
            host: string;
          }>("session.prepareAttach", {
            target: req.session.id,
            // Never force an interrupt unless the user explicitly chose "Interrupt & attach" (review 480 #2)
            allowInterrupt: req.allowInterrupt === true,
          });
          snap = await client.snapshot();

          // Never nest `tmux attach-session` inside a tmux pane (review 454)!
          if (
            process.env.TMUX &&
            (prep.session.host === "local" || prep.session.host === snap.hostAlias)
          ) {
            const tmux = new TmuxController();
            spawnSync(tmux.tmuxBin, ["-L", tmux.socketName, "switch-client", "-t", prep.tmuxSession], {
              stdio: "inherit",
            });
          } else {
            // Remote host or outside tmux: reuse runInteractiveAttach cleanly with TMUX unset
            const prevTmux = process.env.TMUX;
            delete process.env.TMUX;
            try {
              await runInteractiveAttach(snap, prep.session);
            } finally {
              if (prevTmux !== undefined) process.env.TMUX = prevTmux;
            }
          }
        }
        break;
      }

      case "bug-report": {
        await handleAssistant(client, ["bug-report", ...rest]);
        break;
      }

      case "ls":
      case "list": {
        const snap = await client.snapshot();
        if (rest.includes("--json")) {
          console.log(JSON.stringify(snap, null, 2));
        } else {
          printSnapshotTable(snap);
        }
        break;
      }

      case "whoami": {
        const flags = parseFlags(rest);
        const snap = await client.snapshot();
        const callerId = resolveCallerSessionId(snap);
        const self = callerId ? snap.sessions.find((s) => s.id === callerId) : undefined;
        if (!self) {
          console.log(
            "Not running inside an hq2-managed agent session (no matching $HQ2_SESSION_ID). Run `hq2 peers` to inspect the org chart.",
          );
          break;
        }
        const team = self.teamId ? snap.teams.find((t) => t.id === self.teamId) : undefined;
        const info = {
          id: self.id,
          name: self.name,
          title: self.title ?? null,
          handle: team ? `${team.name}/${self.name}` : (self.title || self.name),
          boardProfile: self.boardProfile ? `@${self.boardProfile}` : null,
          team: team?.name ?? null,
          boardChannel: team ? `#${team.boardChannel}` : null,
          harness: self.harness,
          host: self.host,
          runtimeMode: self.runtimeMode ?? "interactive",
          status: self.status,
          branch: self.branch ?? null,
          cwd: self.cwd,
        };
        if (flags.has("json")) {
          console.log(JSON.stringify(info, null, 2));
        } else {
          console.log(`HANDLE:   ${info.handle}`);
          console.log(`PROFILE:  ${info.boardProfile ?? "-"}`);
          console.log(`ID:       ${info.id}`);
          console.log(`TEAM:     ${info.team ? `${info.team} (${info.boardChannel})` : "standalone"}`);
          console.log(`HARNESS:  ${info.harness} (${info.runtimeMode})`);
          console.log(`HOST:     ${info.host}`);
          console.log(`BRANCH:   ${info.branch ?? "-"}`);
          console.log(`CWD:      ${info.cwd}`);
          console.log(`STATUS:   ${info.status}`);
        }
        break;
      }

      case "peers":
      case "org": {
        const flags = parseFlags(rest);
        const snap = await client.snapshot();
        const callerId = resolveCallerSessionId(snap);
        printOrgChart(snap, callerId, flags.has("json"));
        break;
      }

      case "send": {
        const flags = parseFlags(rest);
        const target = flags.positionals[0];
        const message = flags.positionals.slice(1).join(" ").trim();
        const threadId = flags.get("thread")?.trim();
        if (flags.has("thread") && !threadId) {
          throw new Error('Usage: hq2 send <target> "<message>" [--thread <threadId>]');
        }
        if (!target || !message) {
          throw new Error('Usage: hq2 send <target> "<message>" [--thread <threadId>]');
        }
        const snap = await client.snapshot();
        const senderSessionId = resolveCallerSessionId(snap);
        const res = await client.call<AgentSendResult>("agent.send", {
          senderSessionId,
          target,
          message,
          ...(threadId ? { threadId } : {}),
          mirrorToBoard: !flags.has("no-board"),
        } satisfies AgentSendParams);
        if (res.chatterBlocked) {
          console.log(
            `Blocked by hq2 anti-loop chatter circuit breaker for ${res.recipientLabel}. Wait before sending more messages.`,
          );
          process.exitCode = 2;
          break;
        }
        const profileTag = res.recipientProfile ? ` (@${res.recipientProfile})` : "";
        const deliveryState = res.queued ? "queued (recipient busy)" : "delivered";
        const boardTag = res.boardThreadId ? ` · thread:${res.boardThreadId}` : "";
        console.log(`Sent to ${res.recipientLabel}${profileTag} [${deliveryState}${boardTag}]`);
        break;
      }

      case "broadcast": {
        const flags = parseFlags(rest);
        const message = flags.positionals.join(" ").trim();
        if (!message) {
          throw new Error('Usage: hq2 broadcast "<message>" [--team <team>] [--channel <ch>]');
        }
        const snap = await client.snapshot();
        const senderSessionId = resolveCallerSessionId(snap);
        const res = await client.call<AgentBroadcastResult>("agent.broadcast", {
          senderSessionId,
          teamId: flags.get("team"),
          channel: flags.get("channel"),
          message,
        } satisfies AgentBroadcastParams);
        if (res.chatterBlocked) {
          console.log(`Blocked by hq2 anti-loop chatter circuit breaker on #${res.channel}.`);
          process.exitCode = 2;
          break;
        }
        console.log(
          `Broadcast to #${res.channel}: ${res.deliveredIds.length} delivered, ${res.queuedIds.length} queued${res.boardThreadId ? ` (board:${res.boardThreadId})` : ""}.`,
        );
        break;
      }

      case "peek": {
        const flags = parseFlags(rest);
        const target = flags.positionals[0];
        if (!target) {
          throw new Error("Usage: hq2 peek <target> [--lines 40]");
        }
        const lines = Number.parseInt(flags.get("lines") ?? "40", 10) || 40;
        const snap = await client.snapshot();
        const hasAgentEnv = Boolean(
          process.env.HQ2_SESSION_ID?.trim() || process.env.HQ2_BOARD_PROFILE?.trim(),
        );
        const callerId = resolveCallerSessionId(snap);
        if (hasAgentEnv && !callerId) {
          throw new Error(
            `Unable to resolve calling agent session from environment ($HQ2_SESSION_ID=${process.env.HQ2_SESSION_ID ?? ""}).`,
          );
        }
        const caller = callerId ? snap.sessions.find((s) => s.id === callerId) : undefined;
        const resolved =
          findSessionTarget(snap.sessions, snap.teams, target, { caller, includeTitles: true }) ??
          snap.sessions.find(
            (s) =>
              s.kind === "work" &&
              (s.work?.workId === target || s.id === target || s.name === target),
          );
        if (!resolved) {
          throw new Error(`Peer "${target}" not found. Run \`hq2 peers\` to see active sessions.`);
        }
        const raw = await client.call<string>("session.capture", {
          target: resolved.id,
          lines,
          ...(callerId ? { callerSessionId: callerId } : {}),
        });
        const stripped = stripAnsiCodes(raw).trimEnd();
        const team = resolved.teamId ? snap.teams.find((t) => t.id === resolved.teamId) : undefined;
        const headerLabel = team
          ? `${team.name}/${resolved.name}`
          : (resolved.title || resolved.name);
        console.log(
          `=== ${headerLabel} (${resolved.harness} · ${resolved.status}) ===`,
        );
        console.log(stripped || "(no output yet)");
        break;
      }

      case "decision": {
        const flags = parseFlags(rest);
        const question = flags.positionals.join(" ").trim();
        if (!question) {
          throw new Error('Usage: hq2 decision "<question>" [--context "..."] [--team <team>]');
        }
        const snap = await client.snapshot();
        const senderSessionId = resolveCallerSessionId(snap);
        const res = await client.call<AgentDecisionResult>("agent.decision", {
          senderSessionId,
          question,
          context: flags.get("context"),
          teamName: flags.get("team"),
        } satisfies AgentDecisionParams);
        console.log(
          `Posted open decision to #${res.channel}${res.threadId ? ` (thread ${res.threadId})` : ""}.`,
        );
        break;
      }

      case "new": {
        assertNotBlockedInAgentSession("new");
        const flags = parseFlags(rest);
        const prompt = flags.positionals.join(" ").trim() || undefined;
        const session = await client.call<AgentSession>("session.create", {
          name: flags.get("name"),
          harness: (flags.get("harness") ?? "claude") as HarnessId,
          host: flags.get("host") ?? "local",
          cwd: resolve(flags.get("cwd") ?? process.cwd()),
          prompt,
          settings: {
            model: flags.get("model"),
            effort: flags.get("effort") as EffortLevel | undefined,
            permissions: flags.get("permissions") as PermissionMode | undefined,
            sandbox: flags.get("sandbox") as SandboxMode | undefined,
          },
        } satisfies CreateSessionParams);
        console.log(
          `Started ${session.name} (${session.harness} on ${session.host}) — attach with: hq2 attach ${session.name}`,
        );
        break;
      }

      case "import": {
        assertNotBlockedInAgentSession("import");
        const flags = parseFlags(rest);
        const sessionId = flags.positionals[0];
        if (!sessionId) {
          const candidates = await client.call<ExternalSessionCandidate[]>("import.discover", {
            host: flags.get("host"),
            harness: flags.get("harness"),
          });
          if (flags.has("json")) {
            console.log(JSON.stringify(candidates, null, 2));
          } else if (candidates.length === 0) {
            console.log("No unmanaged external sessions found.");
          } else {
            for (const c of candidates) {
              const live = c.isLiveElsewhere ? " [live→fork]" : "";
              console.log(
                `${c.harness.padEnd(7)} ${c.host.padEnd(8)} ${c.sessionId}  ${c.cwd}  ${c.title ?? ""}${live}`,
              );
            }
          }
          break;
        }
        const harness = (flags.get("harness") ?? "claude") as HarnessId;
        const imported = await client.call<AgentSession>("import.session", {
          harness,
          host: flags.get("host") ?? "local",
          sessionId,
          cwd: resolve(flags.get("cwd") ?? process.cwd()),
          name: flags.get("name"),
          roleName: flags.get("role"),
          intoTeamId: flags.get("into-team"),
          fork: flags.has("fork"),
          stopBackground: flags.has("stop-bg"),
        } satisfies ImportSessionParams);
        console.log(`Imported ${imported.name} (${imported.harness} · ${imported.id})`);
        break;
      }

      case "team": {
        assertNotBlockedInAgentSession("team");
        await handleTeam(client, rest);
        break;
      }

      case "attach-native-prompt":
      case "attach": {
        const nativePromptOnly = cmd === "attach-native-prompt";
        assertNotBlockedInAgentSession("attach");
        const flags = parseFlags(rest);
        const target = flags.positionals[0];
        if (!target) throw new Error("Usage: hq2 attach <agent-or-team/agent> [--wait | --force]");
        let snap = await client.snapshot();
        const session = findSessionTarget(snap.sessions, snap.teams, target);
        if (!session) throw new Error(`Session "${target}" not found.`);

        const isBusyStream =
          session.runtimeMode === "protocol" &&
          (session.status === "working" || session.status === "waiting_for_input");
        if (flags.has("wait") && isBusyStream) {
          console.log(
            `Waiting for "${session.title || session.name}" to finish its current turn before attaching...`,
          );
          await new Promise<void>((resolveWait) => {
            const unsub = client.onEvent((evt) => {
              const updated =
                evt.type === "session.updated" && evt.session.id === session.id
                  ? evt.session
                  : evt.type === "snapshot"
                    ? evt.snapshot.sessions.find((s) => s.id === session.id)
                    : undefined;
              if (
                updated &&
                (updated.runtimeMode !== "protocol" ||
                  (updated.status !== "working" && updated.status !== "waiting_for_input"))
              ) {
                unsub();
                resolveWait();
              }
            });
          });
          snap = await client.snapshot();
        }

        const prepared = await client.call<{
          session: AgentSession;
          tmuxSession: string;
          host: string;
        }>(nativePromptOnly ? "session.prepareNativePrompt" : "session.prepareAttach", {
          target: session.id,
          allowInterrupt: flags.has("force"),
        });
        await runInteractiveAttach(snap, prepared.session, nativePromptOnly);
        break;
      }

      case "stop": {
        assertNotBlockedInAgentSession("stop");
        const target = rest[0];
        if (!target) throw new Error("Usage: hq2 stop <session-or-team>");
        const snap = await client.snapshot();
        if (snap.teams.some((t) => t.name === target || t.id === target)) {
          await client.call("team.stop", { target });
          console.log(`Stopped team "${target}".`);
        } else {
          await client.call("session.stop", { target });
          console.log(`Stopped session "${target}".`);
        }
        break;
      }

      case "start": {
        assertNotBlockedInAgentSession("start");
        const target = rest[0];
        if (!target) throw new Error("Usage: hq2 start <session-or-team>");
        const snap = await client.snapshot();
        if (snap.teams.some((t) => t.name === target || t.id === target)) {
          await client.call("team.start", { target });
          console.log(`Resumed team "${target}".`);
        } else {
          await client.call("session.start", { target });
          console.log(`Resumed session "${target}".`);
        }
        break;
      }

      case "rm": {
        assertNotBlockedInAgentSession("rm");
        const flags = parseFlags(rest);
        const target = flags.positionals[0];
        if (!target) throw new Error("Usage: hq2 rm <session-or-team>");
        const snap = await client.snapshot();
        if (snap.teams.some((t) => t.name === target || t.id === target)) {
          await client.call("team.remove", { target });
          console.log(`Removed team "${target}".`);
        } else {
          await client.call("session.remove", { target });
          console.log(`Removed session "${target}".`);
        }
        break;
      }

      case "move":
      case "mv": {
        assertNotBlockedInAgentSession("move");
        const flags = parseFlags(rest);
        const target = flags.positionals[0];
        const teamArg = flags.get("team") ?? flags.get("to") ?? flags.positionals[1];
        const toStandalone = flags.has("standalone") || flags.has("solo") || teamArg === "standalone";
        if (!target || (!toStandalone && !teamArg)) {
          throw new Error(
            "Usage: hq2 move <agent> (--standalone | --team <team>) [--restart | --no-restart]",
          );
        }
        const restart = flags.has("restart")
          ? true
          : flags.has("no-restart")
            ? false
            : undefined;
        const moved = await client.call<AgentSession>("session.move", {
          target,
          intoTeamId: toStandalone ? null : teamArg,
          restart,
        } satisfies MoveSessionParams);
        console.log(
          toStandalone
            ? `Moved ${moved.title || moved.name} to Standalone.`
            : `Moved ${moved.name} into team "${teamArg}".`,
        );
        break;
      }

      case "teleport": {
        if (process.env.HQ2_SESSION_KIND?.trim().toLowerCase() === "work") {
          throw new Error(
            "Refused to run `hq2 teleport` from inside an ephemeral work session. Teleport is reserved for the human operator.",
          );
        }
        assertNotBlockedInAgentSession("teleport");
        await handleTeleport(client, rest);
        break;
      }

      case "host": {
        await handleHost(client, rest);
        break;
      }

      case "spawn":
      case "work": {
        await handleSpawnWork(client, rest);
        break;
      }

      case "board": {
        if (process.env.HQ2_SESSION_KIND?.trim().toLowerCase() === "work") {
          throw new Error(
            "Refused to run `hq2 board` from inside an ephemeral work session. Only persistent agents speak on the Board; report your result in your final response to your owning agent.",
          );
        }
        await handleBoard(client, rest);
        break;
      }

      case "assignment": {
        const sub = (rest[0] ?? "").trim().toLowerCase();
        if (sub !== "reply") {
          throw new Error("Usage: hq2 assignment reply <assignmentId> <message...>");
        }
        const assignmentId = rest[1]?.trim() ?? "";
        const msgParts: string[] = [];
        let deliveryId: string | undefined;
        for (let i = 2; i < rest.length; i++) {
          const arg = rest[i]!;
          if (arg === "--delivery-id") {
            deliveryId = rest[++i]?.trim();
            if (!deliveryId) throw new Error("Missing value for --delivery-id.");
          } else {
            msgParts.push(arg);
          }
        }
        const text = msgParts.join(" ").trim();
        if (!assignmentId || !text) {
          throw new Error("Usage: hq2 assignment reply <assignmentId> <message...>");
        }
        const callerSessionId = process.env.HQ2_SESSION_ID?.trim() ?? "";
        if (!callerSessionId) {
          throw new Error("hq2 assignment reply must be run from an active hq2 agent session (HQ2_SESSION_ID required).");
        }
        const res = await client.call<Record<string, unknown>>("assignment.reply", {
          assignmentId,
          callerSessionId,
          text,
          ...(deliveryId ? { deliveryId } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      case "slack": {
        const callerSessionId =
          process.env.HQ2_SESSION_ID?.trim() ||
          process.env.HQ2_BOARD_PROFILE?.trim() ||
          (process.env.HQ2_SESSION_KIND?.trim()
            ? `kind:${process.env.HQ2_SESSION_KIND.trim().toLowerCase()}`
            : undefined);
        if (callerSessionId && !isReadOnlyApprovalPluginCliArgs(rest)) {
          throw new Error(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
        }
        const sub = (rest[0] ?? "help").trim().toLowerCase();
        const subArgs = rest.slice(1);
        const nonInteractiveSetupFlags = new Set([
          "--user",
          "--bot-token",
          "--app-token",
          "--tokens-stdin",
          "--tokens-file",
          "--delete-tokens-file",
          "--connector",
          "--board-name",
          "--board-scope",
          "--map",
          "--scaffold-dir",
          "--digest",
          "--app-name",
          "--help",
          "-h",
        ]);
        const hasFlagSetupArgs = subArgs.some((a) => nonInteractiveSetupFlags.has(a));
        if (sub === "setup" && !hasFlagSetupArgs) {
          const autoApproveInstall = subArgs.includes("--yes") || subArgs.includes("-y");
          await runSlackSetupWizard({
            client,
            openUrl: openUrlInDefaultBrowser,
            autoApproveInstall,
          });
          break;
        }
        if (sub === "personas" && subArgs[0]?.trim().toLowerCase() === "sync" && process.stdin.isTTY) {
          const agentRef =
            subArgs[1]?.trim() && !subArgs[1].trim().startsWith("-")
              ? subArgs[1].trim()
              : undefined;
          await runSlackPersonasSyncWizard({
            client,
            openUrl: openUrlInDefaultBrowser,
            ...(agentRef ? { agentRef } : {}),
          });
          break;
        }
        if (
          sub === "dm" &&
          subArgs[0]?.trim().toLowerCase() === "enable" &&
          subArgs[1]?.trim() &&
          !subArgs.includes("--app-token") &&
          !subArgs.includes("--help") &&
          !subArgs.includes("-h") &&
          process.stdin.isTTY
        ) {
          await runSlackAgentDmEnableWizard({
            client,
            agentRef: subArgs[1]!.trim(),
            openUrl: openUrlInDefaultBrowser,
          });
          break;
        }
        const forwardedArgs =
          sub === "channels" && subArgs[0]?.trim().toLowerCase() === "scaffold"
            ? rest.filter((a) => a !== "--cloud-sync")
            : rest;
        const res = await client.call<{ exitCode: number; stdout: string; stderr: string }>(
          "plugin.cli",
          {
            subcommand: "slack",
            args: forwardedArgs,
            ...(callerSessionId ? { callerSessionId } : {}),
          },
        );
        if (res.stdout) process.stdout.write(`${res.stdout}${res.stdout.endsWith("\n") ? "" : "\n"}`);
        if (res.stderr) process.stderr.write(`${res.stderr}${res.stderr.endsWith("\n") ? "" : "\n"}`);
        if (res.exitCode !== 0) process.exitCode = res.exitCode;
        break;
      }

      case "x": {
        const [subcommand, ...subArgs] = rest;
        if (!subcommand) throw new Error("Usage: hq2 x <subcommand> [args...]");
        const callerSessionId =
          process.env.HQ2_SESSION_ID?.trim() ||
          process.env.HQ2_BOARD_PROFILE?.trim() ||
          (process.env.HQ2_SESSION_KIND?.trim()
            ? `kind:${process.env.HQ2_SESSION_KIND.trim().toLowerCase()}`
            : undefined);
        if (
          callerSessionId &&
          subcommand.trim().toLowerCase() === "slack" &&
          !isReadOnlyApprovalPluginCliArgs(subArgs)
        ) {
          throw new Error(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
        }
        const res = await client.call<{ exitCode: number; stdout: string; stderr: string }>(
          "plugin.cli",
          {
            subcommand,
            args: subArgs,
            ...(callerSessionId ? { callerSessionId } : {}),
          },
        );
        if (res.stdout) process.stdout.write(`${res.stdout}${res.stdout.endsWith("\n") ? "" : "\n"}`);
        if (res.stderr) process.stderr.write(`${res.stderr}${res.stderr.endsWith("\n") ? "" : "\n"}`);
        if (res.exitCode !== 0) process.exitCode = res.exitCode;
        break;
      }

      case "down": {
        assertNotBlockedInAgentSession("down");
        await client.call("daemon.down");
        console.log("Stopped all local sessions and shut down hq2d.");
        break;
      }

      default:
        throw new Error(`Unknown command "${cmd}". Run \`hq2 --help\` for usage.`);
    }
  } finally {
    client.close();
  }
}

export interface ProvideEnvClientLike {
  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  readonly socketPath?: string;
  getSocketPath?(): string;
}

export interface ForwardJevEnvOptions {
  /** Explicit Unix socket path to verify (defaults to `client.getSocketPath?.() ?? client.socketPath`). */
  socketPath?: string;
  /** Optional already-fetched daemon snapshot to check `supportsProvideEnv` / `mentionSuggestionsHasKey` without an extra RPC. */
  snapshot?: Pick<DaemonSnapshot, "mentionSuggestionsHasKey" | "supportsProvideEnv"> | null;
  /** Injectable `lstatSync` for unit testing socket ownership/mode guards. */
  lstat?: typeof lstatSync;
  /** Injectable `getuid` for unit testing socket UID ownership guards. */
  getuid?: () => number;
}

function isVerifiedUserOnlySocket(
  socketPath: string | undefined,
  opts?: Pick<ForwardJevEnvOptions, "lstat" | "getuid">,
): boolean {
  if (!socketPath || socketPath.trim().length === 0) return false;
  const statFn = opts?.lstat ?? lstatSync;
  try {
    const st = statFn(socketPath);
    // Reject symlinks and non-socket paths (lstat does not follow symlinks).
    if (!st.isSocket()) return false;
    // Reject sockets with any group or world permission bits (strictly 0600 or tighter).
    if ((st.mode & 0o077) !== 0) return false;
    const getuidFn =
      opts?.getuid ?? (typeof process.getuid === "function" ? process.getuid : undefined);
    if (getuidFn && st.uid !== getuidFn()) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts strictly allow-listed, non-blank Jev API key env vars from `env` (default `process.env`)
 * and hands them to `hq2d` in memory over a verified local user-only socket (`daemon.provideEnv`).
 *
 * Security & compatibility guards (fail-closed, best-effort):
 * 1. Makes 0 RPC calls when the caller shell has no allow-listed key.
 * 2. Inspects the resolved socket path via `lstatSync`: requires a real Unix socket (no symlinks),
 *    owned by the current UID, with mode `0600` (zero group/world bits).
 * 3. Checks `snapshot.mentionSuggestionsHasKey === false` first: skips older daemons (`undefined`)
 *    and daemons that already have a key (`true`).
 */
export async function forwardJevEnvToDaemon(
  client: ProvideEnvClientLike,
  env: NodeJS.ProcessEnv = process.env,
  opts?: ForwardJevEnvOptions,
): Promise<boolean> {
  const forwarded = pickForwardedJevEnv(env);
  if (Object.keys(forwarded).length === 0) return false;

  const socketPath = opts?.socketPath ?? client.getSocketPath?.() ?? client.socketPath;
  if (!isVerifiedUserOnlySocket(socketPath, opts)) {
    return false;
  }

  try {
    const snap =
      opts?.snapshot !== undefined
        ? opts.snapshot
        : await client.call<Partial<DaemonSnapshot>>("snapshot", undefined, 2_000);
    // Only send when the peer explicitly advertises `daemon.provideEnv` support AND lacks a key.
    if (snap?.supportsProvideEnv !== true || snap?.mentionSuggestionsHasKey !== false) {
      return false;
    }
    const res = await client.call<{ accepted?: boolean }>(
      "daemon.provideEnv",
      { env: forwarded },
      2_000,
    );
    return res?.accepted === true;
  } catch {
    return false;
  }
}

async function forwardJevEnvToSocket(
  hq2Home: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const forwarded = pickForwardedJevEnv(env);
  if (Object.keys(forwarded).length === 0) return false;
  const paths = getHq2Paths(hq2Home);
  if (!existsSync(paths.socketPath)) return false;
  const client = new Hq2Client({
    hq2Home: paths.home,
    autoStart: false,
    autoReconnect: false,
    connectTimeoutMs: 1_500,
  });
  try {
    await client.connect();
    return await forwardJevEnvToDaemon(client, env);
  } catch {
    return false;
  } finally {
    client.close();
  }
}

async function launchTui(options?: { legacy?: boolean }): Promise<void> {
  const client = new Hq2Client({
    onConnected: async (peer, { socketPath }) => {
      await forwardJevEnvToDaemon(peer, process.env, { socketPath });
    },
  });
  await client.connect();
  const initialSnapshot = await client.snapshot();

  // hq2 viewer (macOS): local review pages open in one native window beside the terminal.
  // Every failure falls back to the browser; the viewer quits with this TUI.
  const tuiHome = getHq2Paths().home;
  const viewerLog = (message: string) => appendLog(getTuiLogPath(tuiHome), "info", "viewer", message);
  const readViewerSurface = () => readOperatorViewerSurface({ hq2Home: tuiHome }).surface;
  const macViewer =
    process.platform === "darwin" ? new MacViewer({ hq2Home: tuiHome, log: viewerLog }) : undefined;
  if (macViewer && readViewerSurface() === "viewer") {
    // Build ahead of the first open (no-op when the binary matches the source hash).
    void macViewer.prepare();
  }
  // ide2 steered an already-open review tab: if that tab is a hidden viewer page (kept because
  // it had unsaved input), bring the window back instead of steering an invisible page.
  const revealViewer = () => {
    if (macViewer && readViewerSurface() === "viewer") void macViewer.reveal();
  };
  const openerNoticeListeners = new Set<(text: string) => void>();
  const openReviewUrl = createReviewUrlOpener({
    viewer: macViewer,
    readSurface: readViewerSurface,
    openInBrowser: openUrlInDefaultBrowser,
    log: viewerLog,
    notify: (text) => {
      for (const listener of openerNoticeListeners) listener(text);
    },
  });

  const backend: WorkspaceRedesignBackend = {
    getSnapshot: () => client.snapshot(),
    subscribe: (listener) => client.onEvent(listener),
    capturePane: (sessionId, lines) =>
      client.call<string>("session.capture", { target: sessionId, lines }),
    getTranscript: (sessionId, maxItems) =>
      client.call<import("../shared/protocol.js").SessionTranscriptSnapshot>(
        "session.getTranscript",
        { target: sessionId, maxItems },
      ),
    getSessionSystemPrompt: (target) =>
      client.call<RenderedSystemPromptPreview>("session.getSystemPrompt", { target }),
    restartSessionsForPrompt: () =>
      client.call<RestartAgentsForPromptResult>("session.restartAllForPrompt", {}),
    sendInput: async (sessionId, input, options) => {
      const res = await client.call<Partial<import("../shared/protocol.js").SendInputResult> | undefined>(
        "session.sendInput",
        {
          target: sessionId,
          input,
          options: {
            ...options,
            source: options?.source ?? { kind: "human" },
          },
        },
      );
      if (res && typeof res.steered === "boolean" && typeof res.queued === "boolean") {
        return {
          delivered: res.delivered ?? !res.queued,
          steered: res.steered,
          queued: res.queued,
        };
      }
      return undefined;
    },
    interruptSession: (sessionId) =>
      client.call<{ interrupted: boolean }>("session.interrupt", { target: sessionId }),
    steerSession: (sessionId, input) =>
      client.call<{ steered: boolean; queued: boolean }>("session.steer", {
        target: sessionId,
        input,
      }),
    respondInteraction: (params) =>
      client.call<import("../shared/protocol.js").RespondInteractionResult>("session.respondInteraction", params),
    setAutoApprove: (sessionId, enabled) =>
      client.call<{ enabled: boolean }>("session.setAutoApprove", { target: sessionId, enabled }),
    manageQueue: (sessionId, action) =>
      client.call<{ popped?: string | null; cleared?: number; remaining: number }>(
        "session.queueManage",
        { target: sessionId, action },
      ),
    createSession: (params) => client.call<AgentSession>("session.create", params),
    createTeam: (params) => client.call("team.create", params),
    updateTeamContext: (target, context) =>
      client.call<Team>("team.updateContext", { target, context } satisfies UpdateTeamContextParams),
    updateTeamTemplate: (target, templateName) =>
      client.call<Team>("team.updateTemplate", {
        target,
        templateName,
      } satisfies UpdateTeamTemplateParams),
    updateTeamSettings: (params) =>
      client.call<Team>("team.updateSettings", params),
    teleportSession: (params) =>
      client.call<TeleportSessionResult>("session.teleport", params, 180_000),
    respondWorkCleanup: (params) =>
      client.call<{ ok: boolean; removed: boolean; workId?: string; reason?: string }>(
        "work.respondCleanup",
        params,
      ),
    updateConfig: (params) => client.call<DaemonSnapshot>("config.update", params),
    suggestMention: (params) =>
      client.call<import("../shared/protocol.js").MentionSuggestionResult | null>(
        "composer.suggestMention",
        params,
      ),
    refreshHarnesses: () =>
      client.call<import("../shared/protocol.js").HarnessProbeResult[]>("harnesses.refresh"),
    setPluginApprovals: (params) =>
      client.call<import("../shared/protocol.js").PluginApprovalConfig>(
        "config.setPluginApprovals",
        params,
      ),
    setPairedHumans: (params) =>
      client.call<{ actorIds: string[]; handles: string[]; trustedPrincipals: string[] }>(
        "config.setPairedHumans",
        params,
      ),
    setSlackSyncedChannels: (params) =>
      client.call<{ channels: string[] }>("config.setSlackSyncedChannels", params),
    setNotificationsAllowed: (target, allowed) =>
      client.call<{ updatedSessions: Array<{ id: string; label: string }>; allowed: boolean }>(
        "session.setNotificationsAllowed",
        { target, allowed },
      ),
    runPluginCli: (subcommand, args) =>
      client.call<{ exitCode: number; stdout: string; stderr: string }>("plugin.cli", {
        subcommand,
        args,
      }),
    sendAssistantMessage: (text) => client.call<AssistantSendResult>("assistant.send", { text }),
    resetAssistant: () => client.call<AssistantStateSnapshot>("assistant.reset", {}),
    getAssistantTranscript: (maxItems) =>
      client.call<import("../shared/protocol.js").SessionTranscriptSnapshot>(
        "assistant.getTranscript",
        { maxItems },
      ),
    respondAssistantCodeEdit: (decision, reason, requestId) =>
      client.call<AssistantStateSnapshot>("assistant.respondCodeEdit", { decision, reason, requestId }),
    revokeAssistantCodeEdit: () =>
      client.call<AssistantStateSnapshot>("assistant.revokeCodeEdit"),
    respondAssistantBugReport: (decision, requestId) =>
      client.call<{
        snapshot: AssistantStateSnapshot;
        result?: { ok: boolean; method: "gh" | "browser" | "url-only"; url: string; message: string };
      }>("assistant.respondBugReport", { decision, requestId }),
    attachAssistant: async (options) => {
      const prepared = await client.call<{
        session: AgentSession;
        tmuxSession: string;
        host: string;
      }>("assistant.prepareAttach", {
        allowInterrupt: options?.allowInterrupt ?? false,
      });
      const snap = await client.snapshot();
      await runInteractiveAttach(snap, prepared.session);
    },
    respondNotificationAuth: (params) =>
      client.call<{ ok: boolean; sessionId?: string; decision: "allow" | "deny" }>(
        "notify.respondAuth",
        params,
      ),
    clearQuota: (params) =>
      client.call<{
        cleared: boolean;
        host: string;
        harness: HarnessId;
        bucket?: string;
        resumedSessionIds: string[];
      }>("quota.clear", params),
    addTeamMember: (params) => client.call<AgentSession>("team.addMember", params),
    stopSession: async (target) => {
      await client.call("session.stop", { target });
    },
    startSession: async (target) => {
      await client.call("session.start", { target });
    },
    removeSession: async (target) => {
      await client.call("session.remove", { target });
    },
    stopTeam: async (target) => {
      await client.call("team.stop", { target });
    },
    startTeam: async (target) => {
      await client.call("team.start", { target });
    },
    removeTeam: async (target) => {
      await client.call("team.remove", { target });
    },
    moveSession: (params) => client.call<AgentSession>("session.move", params),
    discoverExternalSessions: () => client.call<ExternalSessionCandidate[]>("import.discover"),
    importSession: (params) => client.call<AgentSession>("import.session", params),
    listTemplates: (repoRoot) => client.call<TeamTemplate[]>("templates.list", { repoRoot }),
    listAllTemplates: (repoRoot) =>
      client.call<AllTemplatesResult>("templates.listAll", { repoRoot }),
    prepareTemplateForEdit: (params) =>
      client.call<{ filePath: string; created: boolean }>("templates.prepareEdit", params),
    resetTemplateOverride: (params) =>
      client.call<{ deleted: boolean; filePath: string }>("templates.reset", params),
    openInEditor: async (filePath) => {
      openFileInEditor(filePath);
    },
    editTextInEditor: async (initialText, filenameHint) => {
      return editTextInTempFile(initialText, filenameHint);
    },
    listBoardChannels: () => client.call<string[]>("board.listChannels"),
    listBoardThreads: (channel, opts) =>
      client.call<BoardThreadSummary[]>("board.listThreads", {
        channel,
        ...(opts?.fresh ? { fresh: true } : {}),
        ...(opts?.throwOnError ? { throwOnError: true } : {}),
      }),
    readBoardThread: (threadId, opts) =>
      client.call<BoardThread | null>("board.readThread", {
        threadId,
        ...(opts?.tail ? { tail: opts.tail } : {}),
      }),
    replyBoardThread: async (threadId, text) => {
      return await client.call<BoardMessage | null>("board.reply", { threadId, text });
    },
    postBoardMessage: async (channel, text) => {
      return await client.call<BoardMessage | null>("board.post", { channel, text });
    },
    checkBoardStatus: (includeTeams) =>
      client.call<BoardAuthStatus>("board.status", { includeTeams }),
    configureBoard: (params) => client.call<BoardAuthStatus>("board.configure", params),
    runVercelLogin: async () => {
      spawnSync("vercel", ["login"], { stdio: "inherit" });
    },
    addHost: async (host) => {
      await client.call("host.add", { host });
    },
    removeHost: async (alias) => {
      await client.call("host.remove", { alias });
    },
    togglePlugin: async (id, enabled) => {
      await client.call("plugin.setEnabled", { id, enabled });
    },
    removePlugin: async (id) => {
      await client.call("plugin.remove", { id });
    },
    installPlugin: async (spec) => {
      await client.call("plugin.install", { spec, approvePermissions: true });
    },
    invokePluginRpc: (pluginId, method, params) =>
      client.call("plugin.rpc", { pluginId, method, params }),
    attachSession: async (session, options) => {
      const prepared = await client.call<{
        session: AgentSession;
        tmuxSession: string;
        host: string;
      }>(options?.nativePromptOnly ? "session.prepareNativePrompt" : "session.prepareAttach", {
        target: session.id,
        allowInterrupt: options?.allowInterrupt ?? false,
      });
      const snap = await client.snapshot();
      await runInteractiveAttach(snap, prepared.session, options?.nativePromptOnly);
    },
    resolveIde2Targets: (params) =>
      client.call<Ide2RepoCandidate[]>("ide2.resolveTargets", params),
    openInIde2: async (target) => {
      const targetPath = target.repoRoot || target.cwd;
      if (!targetPath) {
        throw new Error("No workspace directory is associated with this item.");
      }
      if (target.host === "local") {
        const gitInfo = await inspectGitRepo(targetPath);
        if (!gitInfo) {
          throw new Error(`Cannot open ${targetPath} in ide2: not inside a Git repository.`);
        }
      }
      let args: string[];
      if (target.host === "local") {
        args = [targetPath];
      } else {
        const snap = await client.snapshot().catch(() => null);
        const hostEntry = snap?.hosts.find((h) => h.alias === target.host);
        const sshTarget = hostEntry?.target ?? target.host;
        args = ["ssh", `${sshTarget}:${targetPath}`];
      }
      if (target.diff) {
        args.push("--diff");
      }
      await launchIde2Binary(args);
    },
    setLastConversation: async (conversationId) => {
      await client.call("workspace.setLastConversation", { conversationId });
    },
    markActivityRead: async (ids) => {
      await client.call("workspace.markActivityRead", { ids });
    },
    markDecisionSettled: async (threadId) => {
      await client.call("workspace.markDecisionSettled", { threadId });
    },
    setPointPerson: async (conversationId, sessionId) => {
      await client.call("workspace.setPointPerson", { conversationId, sessionId });
    },
    updatePointPersonRanking: (patch) =>
      client.call<PointPersonRankingConfig>("workspace.updatePointPersonRanking", patch),
    removeThreadGuest: async (threadId, profile) => {
      await client.call("workspace.removeThreadGuest", { threadId, profile });
    },
    sendLocalConversationPost: (params) =>
      client.call<{ message: BoardMessage }>("workspace.localPost", params),
    getLocalMessages: (conversationId) =>
      client.call<BoardMessage[]>("workspace.getLocalMessages", { conversationId }),
    createGroup: (params) =>
      client.call<{ id: string; name: string; boardChannel: string }>("group.create", params),
    removeGroup: (groupId) =>
      client.call<{ ok: true; removedId: string }>("group.remove", { groupId }),
    openTeamPanes: (params) =>
      client.call<{ tmuxSession: string; panes: SavedPaneSlot[] }>("panes.open", params),
    saveAndCloseTeamPanes: (params) =>
      client.call<{ savedLayout?: string }>("panes.saveAndClose", params),
    attachTmuxSession: async (tmuxSession) => {
      const tmux = new TmuxController();
      spawnSync("tmux", ["-L", tmux.socketName, "attach-session", "-t", tmuxSession], {
        stdio: "inherit",
      });
    },
    openArtifactUrl: async (ref, revision, opts) => {
      const res = await client.call<{ url: string; ref: string; usedIde2?: boolean; reusedTab?: boolean }>(
        "artifact.openUrl",
        { ref, revision, ...opts },
      );
      if (res.reusedTab) revealViewer();
      return res;
    },
    openIde2Workspace: (params) =>
      client.call<{ ok: boolean; url?: string; error?: string }>("ide2.openWorkspace", params),
    openProposedEdit: async (params) => {
      const res = await client.call<{
        ok: boolean;
        url?: string;
        usedIde2?: boolean;
        reusedTab?: boolean;
        error?: string;
      }>("ide2.openProposedEdit", params);
      if (res.reusedTab) revealViewer();
      return res;
    },
    startLiveWalkthrough: (params) =>
      client.call<{ ok: boolean; url?: string; error?: string }>("ide2.startLiveWalkthrough", params),
    openUrlInBrowser: (url) => openReviewUrl(url),
    listPages: (params) =>
      client.call<
        Array<{
          pageId: string;
          title: string;
          visibility: "thread" | "private";
          seq: number;
          updatedAt: string;
          archived?: boolean;
          openReviewCount?: number;
          stalledAskCount?: number;
          unreadCount?: number;
        }>
      >("page.list", params ?? {}),
    resolveThreadPage: (params) => client.call("page.resolveThread", params),
    createPrivatePage: (params) =>
      client.call<{ pageId: string; title: string }>("page.createPrivate", params),
    mintPageRedeemUrl: (params) =>
      client.call<{ url: string; pageId: string }>("page.mintBrowserRedeemUrl", params),
    onOpenerNotice: (listener) => {
      openerNoticeListeners.add(listener);
      return () => openerNoticeListeners.delete(listener);
    },
  };

  const rootEl = options?.legacy
    ? createElement(Hq2App, { backend, cwd: process.cwd(), initialSnapshot })
    : createElement(WorkspaceApp, {
        backend,
        cwd: process.cwd(),
        initialSnapshot,
        readStateStore: createFileReadStateStore(),
      });
  const mounted = await mount(rootEl);
  try {
    await mounted.waitUntilExit();
  } finally {
    await macViewer?.shutdown();
    client.close();
  }
}

function openUrlInDefaultBrowser(url: string): boolean {
  try {
    const opener =
      process.platform === "darwin"
        ? { cmd: "open", args: [url] }
        : process.platform === "win32"
          ? { cmd: "cmd", args: ["/c", "start", "", url] }
          : { cmd: "xdg-open", args: [url] };
    const child = spawn(opener.cmd, opener.args, {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {
      // opener missing: nothing more we can do from the TUI
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function validateTeamSlotHarnesses(
  slots: CreateTeamParams["slots"],
  snapshot: Pick<DaemonSnapshot, "harnesses" | "hosts" | "hostAlias">,
): void {
  if (!slots || slots.length === 0) return;
  const checked = new Set<string>();
  for (const slot of slots) {
    const slotHost = slot.host?.trim() || "local";
    const dedupeKey = `${slotHost}\0${slot.harness}`;
    if (checked.has(dedupeKey)) continue;
    checked.add(dedupeKey);

    const isLocal = slotHost === "local" || slotHost === snapshot.hostAlias;
    const probes = isLocal
      ? snapshot.harnesses
      : (snapshot.hosts.find((h) => h.alias === slotHost)?.harnesses ?? []);
    if (!probes || probes.length === 0) continue;

    const probe = probes.find((p) => p.id === slot.harness);
    if (probe && probe.available) continue;
    if (!probe && !isLocal) continue;

    const name = probe?.name ?? slot.harness;
    const hint = probe?.installHint ?? getHarnessInstallHint(slot.harness, probe?.binary ?? slot.harness);
    const hostSuffix = isLocal ? "" : ` on ${slotHost}`;
    throw new Error(
      `${name} isn’t installed${hostSuffix} — install with: ${hint} (or pass --allow-missing-cli to create the team anyway)`,
    );
  }
}

export async function handleTeam(client: Hq2Client, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "start" || sub === "create") {
    const flags = parseFlags(rest);
    const name = flags.positionals[0];
    if (!name) {
      throw new Error(
        "Usage: hq2 team create|start <name> [--template <template>] [--agents N] [--allow-missing-cli] [task...]",
      );
    }
    const task = flags.positionals.slice(1).join(" ").trim() || undefined;
    const copyContextFromTeam =
      flags.get("copy-context-from")?.trim() || flags.get("from-team")?.trim() || undefined;
    const contextFile = flags.get("context-file");
    let context = flags.get("context")?.trim() || undefined;
    if (contextFile) {
      context = readFileSync(resolve(contextFile), "utf8").trim() || undefined;
    }
    const presetName = flags.get("preset");

    const rawTemplate = flags.get("template")?.trim();
    let templateName: string | undefined =
      rawTemplate && rawTemplate.toLowerCase() !== "none" ? rawTemplate : undefined;
    let slots: CreateTeamParams["slots"];

    if (presetName) {
      const preset = loadRosterPresets().find((p) => p.name === presetName);
      if (!preset) throw new Error(`Roster preset "${presetName}" not found in ~/.hq2/presets/`);
      templateName = templateName ?? preset.template;
      slots = preset.members.map((m) => ({
        name: m.name,
        harness: m.harness,
        host: m.host,
        settings: {
          model: m.model,
          effort: m.effort,
          permissions: m.permissions,
          sandbox: m.sandbox,
          subagents: m.subagents,
          swarmsAndWorkflows: m.swarmsAndWorkflows,
        },
      }));
    } else {
      const agentsFlag = flags.get("agents");
      const defaultCount = templateName ? 3 : 0;
      const parsedCount =
        agentsFlag !== undefined ? Number.parseInt(agentsFlag, 10) : defaultCount;
      const count = Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : defaultCount;
      const harness = (flags.get("harness") ?? "claude") as HarnessId;
      const host = flags.get("host") ?? "local";
      const roles = templateName
        ? (loadAllTemplates({ repoRoot: process.cwd() }).find((t) => t.name === templateName)
            ?.suggestedRoles ?? [])
        : [];
      slots = Array.from({ length: count }, (_, idx) => ({
        name: roles[idx],
        harness,
        host,
      }));
    }

    const refreshedHarnesses = await client
      .call<DaemonSnapshot["harnesses"]>("harnesses.refresh")
      .catch(() => null);

    if (slots.length > 0 && !flags.has("allow-missing-cli")) {
      let snap = await client.snapshot();
      if (Array.isArray(refreshedHarnesses) && refreshedHarnesses.length > 0) {
        snap = { ...snap, harnesses: refreshedHarnesses };
      }
      validateTeamSlotHarnesses(slots, snap);
    }

    const res = await client.call<{ team: Team; sessions: AgentSession[] }>("team.create", {
      name,
      templateName,
      task,
      context,
      copyContextFromTeam,
      cwd: resolve(flags.get("cwd") ?? process.cwd()),
      slots,
    } satisfies CreateTeamParams);
    const tplLabel = res.team.templateName ? ` (${res.team.templateName})` : "";
    const agentSummary =
      res.sessions.length > 0
        ? `with ${res.sessions.length} agents: ${res.sessions.map((s) => s.name).join(", ")}`
        : "(0 agents — add with `hq2 team add` or `hq2 move`)";
    console.log(
      `Created team "${res.team.name}"${tplLabel} (#${res.team.boardChannel}) ${agentSummary}`,
    );
    return;
  }

  if (sub === "add") {
    const flags = parseFlags(rest);
    const teamId = flags.positionals[0];
    const name = flags.positionals[1];
    if (!teamId) throw new Error("Usage: hq2 team add <team> [name] [--role <role>] [--harness claude] [--host mini]");
    const importId = flags.get("import");
    const role = flags.get("role");
    const added = await client.call<AgentSession>("team.addMember", {
      teamId,
      name,
      role,
      harness: (flags.get("harness") ?? "claude") as HarnessId,
      host: flags.get("host") ?? "local",
      settings: {
        model: flags.get("model"),
        effort: flags.get("effort") as EffortLevel | undefined,
      },
      importSession: importId
        ? { sessionId: importId, fork: flags.has("fork") }
        : undefined,
    } satisfies TeamAddMemberParams);
    const roleTag = added.role ? ` [${added.role}]` : "";
    console.log(`Added teammate "${added.name}"${roleTag} (${added.harness} on ${added.host}) to "${teamId}".`);
    return;
  }

  if (sub === "mode" || sub === "template") {
    const flags = parseFlags(rest);
    const teamTarget = flags.positionals[0];
    const nextModel = flags.positionals[1];
    if (!teamTarget) {
      throw new Error("Usage: hq2 team mode <team> [<model> | none]");
    }
    const snap = await client.snapshot();
    const team = snap.teams.find((t) => t.id === teamTarget || t.name === teamTarget);
    if (!team) throw new Error(`Team "${teamTarget}" not found.`);
    if (!nextModel) {
      console.log(
        `Team "${team.name}" cooperation model: ${team.templateName ?? "none"}`,
      );
      return;
    }
    const updated = await client.call<Team>("team.updateTemplate", {
      target: team.id,
      templateName: nextModel.toLowerCase() === "none" ? null : nextModel,
    } satisfies UpdateTeamTemplateParams);
    console.log(
      `Updated cooperation model for team "${updated.name}": ${updated.templateName ?? "none"}`,
    );
    return;
  }

  if (sub === "settings") {
    const flags = parseFlags(rest);
    const teamTarget = flags.positionals[0];
    if (!teamTarget) {
      throw new Error(
        "Usage: hq2 team settings <team> [--subagents on|off|inherit] [--ephemeral-subagents on|off|inherit] [--max-helpers 1-20|inherit] [--ephemeral-effort low|medium|high|xhigh|max|inherit] [--ephemeral-model <harness>=<model|inherit>]",
      );
    }
    const subagentsRaw = flags.get("subagents")?.trim().toLowerCase();
    const ephemeralRaw = flags.get("ephemeral-subagents")?.trim().toLowerCase();
    const maxHelpersRaw = flags.get("max-helpers")?.trim().toLowerCase();
    const ephemeralEffortRaw = flags.get("ephemeral-effort")?.trim().toLowerCase();
    const ephemeralModelRaws = parseMultiFlagValues(rest, "ephemeral-model");
    const parseToggle = (val: string | undefined, flagName: string): TriStateToggle | undefined => {
      if (val === undefined) return undefined;
      if (val === "on" || val === "off" || val === "inherit") return val;
      if (val === "default") return "inherit";
      throw new Error(`Invalid --${flagName} value "${val}". Expected on, off, or inherit.`);
    };
    const parseEffortSetting = (val: string | undefined): EphemeralEffortSetting | undefined => {
      if (val === undefined) return undefined;
      if (val === "inherit" || val === "default") return "inherit";
      if ((EFFORT_LEVELS as readonly string[]).includes(val)) return val as EffortLevel;
      throw new Error(
        `Invalid --ephemeral-effort value "${val}". Expected one of: ${EFFORT_LEVELS.join(", ")}, inherit.`,
      );
    };
    const parseMaxHelpers = (val: string | undefined): number | null | undefined => {
      if (val === undefined) return undefined;
      if (val === "inherit" || val === "default") return null;
      if (!/^\d+$/.test(val)) {
        throw new Error(
          `Invalid --max-helpers value "${val}". Expected an integer from ${MIN_MAX_HELPERS_PER_AGENT} to ${MAX_MAX_HELPERS_PER_AGENT}, or inherit.`,
        );
      }
      const n = Number.parseInt(val, 10);
      if (n < MIN_MAX_HELPERS_PER_AGENT || n > MAX_MAX_HELPERS_PER_AGENT) {
        throw new Error(
          `Invalid --max-helpers value "${val}". Expected an integer from ${MIN_MAX_HELPERS_PER_AGENT} to ${MAX_MAX_HELPERS_PER_AGENT}, or inherit.`,
        );
      }
      return n;
    };
    const subagents = parseToggle(subagentsRaw, "subagents");
    const ephemeralSubagents = parseToggle(ephemeralRaw, "ephemeral-subagents");
    const ephemeralMaxPerTeam = parseMaxHelpers(maxHelpersRaw);
    const ephemeralEffort = parseEffortSetting(ephemeralEffortRaw);
    if (
      subagents === undefined &&
      ephemeralSubagents === undefined &&
      ephemeralMaxPerTeam === undefined &&
      ephemeralEffort === undefined &&
      ephemeralModelRaws.length === 0
    ) {
      const snap = await client.snapshot();
      const team = snap.teams.find((t) => t.id === teamTarget || t.name === teamTarget);
      if (!team) throw new Error(`Team "${teamTarget}" not found.`);
      const teamSub = team.subagents ?? "inherit";
      const ephSub = team.ephemeralSubagents ?? "inherit";
      const ephMax = team.ephemeralMaxPerTeam ?? team.ephemeralMaxPerAgent;
      const ephEff = team.ephemeralEffort ?? "inherit";
      const ephModels = team.ephemeralModels
        ? Object.entries(team.ephemeralModels)
            .map(([h, m]) => `${h}=${m}`)
            .join(", ")
        : "";
      console.log(`Team "${team.name}" settings:`);
      console.log(`  subagents: ${teamSub}`);
      console.log(`  ephemeral agents may use subagents: ${ephSub === "inherit" ? `default (${teamSub === "off" ? "off" : "on"})` : ephSub}`);
      console.log(`  helpers per team: ${ephMax ?? `default (${DEFAULT_MAX_HELPERS_PER_AGENT})`}`);
      console.log(`  helper default effort: ${ephEff === "inherit" ? "inherit (owner)" : ephEff}`);
      console.log(`  helper default models: ${ephModels || "inherit (owner)"}`);
      return;
    }

    let ephemeralModels: Partial<Record<HarnessId, string | null>> | undefined;
    if (ephemeralModelRaws.length > 0) {
      const snap = await client.snapshot();
      const team = snap.teams.find((t) => t.id === teamTarget || t.name === teamTarget);
      const teamHarnesses = team
        ? Array.from(
            new Set(
              snap.sessions
                .filter((s) => s.teamId === team.id && s.kind !== "work" && s.kind !== "assistant")
                .map((s) => s.harness),
            ),
          )
        : [];
      ephemeralModels = {};
      for (const rawEntry of ephemeralModelRaws) {
        const trimmed = rawEntry.trim();
        if (!trimmed) {
          throw new Error("Invalid --ephemeral-model: value cannot be empty.");
        }
        const eq = trimmed.indexOf("=");
        if (eq > 0) {
          const h = trimmed.slice(0, eq).trim() as HarnessId;
          const m = trimmed.slice(eq + 1).trim();
          if (!h) {
            throw new Error(`Invalid --ephemeral-model "${trimmed}". Expected <harness>=<model|inherit>.`);
          }
          ephemeralModels[h] = !m || m.toLowerCase() === "inherit" || m.toLowerCase() === "default" ? null : m;
        } else if (trimmed.toLowerCase() === "inherit" || trimmed.toLowerCase() === "default") {
          for (const existingHarness of Object.keys(team?.ephemeralModels ?? {}) as HarnessId[]) {
            ephemeralModels[existingHarness] = null;
          }
        } else if (teamHarnesses.length === 1) {
          ephemeralModels[teamHarnesses[0]!] = trimmed;
        } else {
          const hint = teamHarnesses.length > 1 ? ` (team harnesses: ${teamHarnesses.join(", ")})` : "";
          throw new Error(
            `Ambiguous --ephemeral-model "${trimmed}"${hint}. Specify <harness>=<model> (e.g. --ephemeral-model claude=sonnet).`,
          );
        }
      }
    }

    const updated = await client.call<Team>("team.updateSettings", {
      target: teamTarget,
      ...(subagents !== undefined ? { subagents } : {}),
      ...(ephemeralSubagents !== undefined ? { ephemeralSubagents } : {}),
      ...(ephemeralMaxPerTeam !== undefined ? { ephemeralMaxPerTeam } : {}),
      ...(ephemeralEffort !== undefined ? { ephemeralEffort } : {}),
      ...(ephemeralModels !== undefined ? { ephemeralModels } : {}),
    } satisfies UpdateTeamSettingsParams);
    const modelsSummary = updated.ephemeralModels
      ? Object.entries(updated.ephemeralModels)
          .map(([h, m]) => `${h}=${m}`)
          .join(", ")
      : "inherit";
    const effectiveMax = updated.ephemeralMaxPerTeam ?? updated.ephemeralMaxPerAgent;
    console.log(
      `Updated team "${updated.name}" settings: subagents=${updated.subagents ?? "inherit"}, ephemeralSubagents=${updated.ephemeralSubagents ?? "inherit"}, maxHelpers=${effectiveMax ?? `default(${DEFAULT_MAX_HELPERS_PER_AGENT})`}, ephemeralEffort=${updated.ephemeralEffort ?? "inherit"}, ephemeralModels=${modelsSummary}`,
    );
    return;
  }

  if (sub === "context") {
    const flags = parseFlags(rest);
    const teamTarget = flags.positionals[0];
    if (!teamTarget) {
      throw new Error(
        'Usage: hq2 team context <team> ["<text>" | --file <path> | --edit | --clear]',
      );
    }
    const snap = await client.snapshot();
    const team = snap.teams.find((t) => t.id === teamTarget || t.name === teamTarget);
    if (!team) throw new Error(`Team "${teamTarget}" not found.`);

    const inlineText = flags.positionals.slice(1).join(" ").trim();
    const fileFlag = flags.get("file");
    if (flags.has("clear")) {
      await client.call<Team>("team.updateContext", {
        target: team.id,
        context: undefined,
      } satisfies UpdateTeamContextParams);
      console.log(`Cleared shared context for team "${team.name}".`);
      return;
    }
    if (flags.has("edit")) {
      const edited = editTextInTempFile(team.context ?? "", `team-${team.name}-context`);
      if (edited === null) {
        console.log("Canceled.");
        return;
      }
      const updated = await client.call<Team>("team.updateContext", {
        target: team.id,
        context: edited || undefined,
      } satisfies UpdateTeamContextParams);
      console.log(
        updated.context
          ? `Updated shared context for team "${team.name}".`
          : `Cleared shared context for team "${team.name}".`,
      );
      return;
    }
    if (fileFlag || inlineText) {
      const nextContext = fileFlag
        ? readFileSync(resolve(fileFlag), "utf8").trim()
        : inlineText;
      await client.call<Team>("team.updateContext", {
        target: team.id,
        context: nextContext || undefined,
      } satisfies UpdateTeamContextParams);
      console.log(`Updated shared context for team "${team.name}".`);
      return;
    }

    if (team.context) {
      console.log(team.context);
    } else {
      console.log(
        `Team "${team.name}" has no shared context yet. Set with: hq2 team context ${team.name} --edit`,
      );
    }
    return;
  }

  throw new Error(
    "Usage: hq2 team create|start <name> ... | hq2 team add <team> ... | hq2 team mode <team> <model|none> | hq2 team settings <team> ... | hq2 team context <team> ...",
  );
}

async function handleSpawnWork(client: Hq2Client, args: string[]): Promise<void> {
  if (process.env.HQ2_SESSION_KIND?.trim().toLowerCase() === "work") {
    throw new Error("Ephemeral work sessions cannot run `hq2 spawn`.");
  }

  const [sub, ...rest] = args;
  const snap = await client.snapshot();
  const hasAgentEnv = Boolean(
    process.env.HQ2_SESSION_ID?.trim() || process.env.HQ2_BOARD_PROFILE?.trim(),
  );
  const callerSessionId = resolveCallerSessionId(snap);
  if (hasAgentEnv && !callerSessionId) {
    throw new Error(
      `Unable to resolve calling agent session from environment ($HQ2_SESSION_ID=${process.env.HQ2_SESSION_ID ?? ""}).`,
    );
  }

  if (sub === "list" || sub === "ls") {
    const flags = parseFlags(rest);
    const items = await client.call<WorkListItem[]>("work.list", {
      ...(callerSessionId ? { callerSessionId } : {}),
      includeDone: flags.has("all"),
    } satisfies WorkListParams);
    if (flags.has("json")) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    if (items.length === 0) {
      console.log("No active ephemeral works.");
      return;
    }
    for (const item of items) {
      const modelEffortParts = [item.model, item.effort].filter(Boolean);
      const modelEffortTag = modelEffortParts.length > 0 ? ` · ${modelEffortParts.join(" · ")}` : "";
      const passTag =
        item.activeRequesterName && item.activeRequesterName !== item.ownerName
          ? ` · pass ${item.activePassSeq ?? 1} by ${item.activeRequesterName}`
          : "";
      const threadTag = item.threadId ? ` · thread ${item.threadId}` : "";
      const helperThreadTag = item.helperThreadId ? ` · helper-thread ${item.helperThreadId}` : "";
      const blocked = item.cleanupBlockedReason ? ` · held: ${item.cleanupBlockedReason}` : "";
      console.log(
        `${item.workId}  [${item.state}]  "${item.title}"  (started by ${item.ownerName}${passTag}${modelEffortTag} · ${item.branch} · ${item.worktreePath}${threadTag}${helperThreadTag}${blocked})`,
      );
    }
    return;
  }

  if (sub === "send") {
    const flags = parseFlags(rest);
    const workId = flags.positionals[0];
    const message = flags.positionals.slice(1).join(" ").trim();
    if (!workId || !message) {
      throw new Error('Usage: hq2 spawn send <id> "<more>"');
    }
    const res = await client.call<WorkSendResult>("work.send", {
      ...(callerSessionId ? { callerSessionId } : { operatorOverride: true }),
      workId,
      message,
    } satisfies WorkSendParams);
    console.log(
      `Sent follow-up to work ${res.workId} [${res.queued ? "queued" : res.state}] (${res.branch} · ${res.worktreePath})`,
    );
    return;
  }

  if (sub === "done") {
    const flags = parseFlags(rest);
    const workId = flags.positionals[0];
    if (!workId) {
      throw new Error("Usage: hq2 spawn done <id>");
    }
    const res = await client.call<WorkDoneResult>("work.done", {
      ...(callerSessionId ? { callerSessionId } : { operatorOverride: true }),
      workId,
    } satisfies WorkDoneParams);
    if (res.removedWorktree) {
      console.log(`Closed work ${res.workId} and removed clean, merged worktree ${res.worktreePath}.`);
    } else {
      console.log(
        `Closed work ${res.workId}; kept worktree ${res.worktreePath} (${res.reason ?? "needs review"}) and asked the user in Activity.`,
      );
    }
    return;
  }

  if (sub === "stop") {
    const flags = parseFlags(rest);
    const workId = flags.positionals[0];
    if (!workId) {
      throw new Error("Usage: hq2 spawn stop <id>");
    }
    const res = await client.call<WorkListItem>("work.stop", {
      ...(callerSessionId ? { callerSessionId } : { operatorOverride: true }),
      workId,
    } satisfies WorkStopParams);
    console.log(`Stopped work ${res.workId} [${res.state}] (${res.worktreePath}).`);
    return;
  }

  // Default: `hq2 spawn "<brief>" [--title "..."] [--model <m>] [--effort low|medium|high|xhigh|max]`
  const flags = parseFlags(args);
  const brief = flags.positionals.join(" ").trim();
  if (!brief) {
    throw new Error(
      'Usage: hq2 spawn "<brief>" [--title "..."] [--model <m>] [--effort low|medium|high|xhigh|max] | hq2 spawn send <id> "<more>" | hq2 spawn done <id> | hq2 spawn list | hq2 spawn stop <id>',
    );
  }
  const title = flags.get("title")?.trim() || undefined;
  const model = flags.get("model")?.trim() || undefined;
  const effortRaw = flags.get("effort")?.trim().toLowerCase();
  if (flags.has("model") && !model) {
    throw new Error("Invalid --model: model name cannot be empty.");
  }
  if (flags.has("effort") && !effortRaw) {
    throw new Error(`Invalid --effort: expected one of ${EFFORT_LEVELS.join(", ")}.`);
  }
  let effort: EffortLevel | undefined;
  if (effortRaw !== undefined) {
    if (!(EFFORT_LEVELS as readonly string[]).includes(effortRaw)) {
      throw new Error(
        `Invalid --effort value "${effortRaw}". Expected one of: ${EFFORT_LEVELS.join(", ")}.`,
      );
    }
    effort = effortRaw as EffortLevel;
  }
  const res = await client.call<SpawnWorkResult>("work.start", {
    callerSessionId,
    brief,
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  } satisfies SpawnWorkParams);
  if (flags.has("json")) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const metaParts: string[] = [];
  if (res.model) metaParts.push(`model: ${res.model}`);
  if (res.effort) metaParts.push(`effort: ${res.effort}`);
  metaParts.push(res.subagentsAllowed ? "subagents: on" : "subagents: off");
  if (res.threadId) metaParts.push(`thread ${res.threadId}`);
  if (res.helperThreadId) metaParts.push(`helper-thread ${res.helperThreadId}`);
  console.log(
    `Spawned work ${res.workId} ("${res.title}") · branch ${res.branch} · ${res.worktreePath} (${metaParts.join(" · ")})`,
  );
  console.log("Result will be delivered back to you when this pass finishes.");
}

async function handleHost(client: Hq2Client, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "add") {
    const flags = parseFlags(rest);
    const [alias, target] = flags.positionals;
    if (!alias || !target) {
      throw new Error("Usage: hq2 host add <alias> <user@host> [--ssh-opt ...]");
    }
    const sshOpt = flags.get("ssh-opt");
    const host: HostConfig = {
      alias,
      target,
      sshOptions: sshOpt ? sshOpt.split(/\s+/).filter(Boolean) : undefined,
      addedAt: new Date().toISOString(),
    };
    const state = await client.call("host.add", {
      host,
      skipBootstrap: flags.has("skip-bootstrap"),
    });
    console.log(`Added host "${alias}" (${target}):`, state);
    return;
  }
  if (sub === "ls" || sub === "list" || !sub) {
    const snap = await client.snapshot();
    for (const h of snap.hosts) {
      const avail = h.harnesses
        .filter((p) => p.available)
        .map((p) => p.id)
        .join(", ");
      console.log(
        `${h.alias.padEnd(12)} ${h.target.padEnd(24)} ${h.status.padEnd(11)} ${h.rttMs !== undefined ? `${h.rttMs}ms` : "-"}  [${avail}]`,
      );
    }
    return;
  }
  if (sub === "doctor") {
    const alias = rest[0];
    if (!alias) throw new Error("Usage: hq2 host doctor <alias>");
    const report = await client.call("host.doctor", { alias });
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (sub === "rm" || sub === "remove") {
    const alias = rest[0];
    if (!alias) throw new Error("Usage: hq2 host rm <alias>");
    await client.call("host.remove", { alias });
    console.log(`Removed host "${alias}".`);
    return;
  }
  throw new Error("Usage: hq2 host add | ls | doctor | rm");
}

/**
 * Local-only `hq2 board read <channel>`: mirrors the daemon's `board post` error when Vercel Board is
 * not configured and no local team or group matches `<channel>`. Returns `null` when the channel
 * resolves locally, when Board is configured, or for explicit `team:` / `group:` / `standalone:` refs.
 */
export function formatMissingLocalBoardChannelError(
  snap: Pick<DaemonSnapshot, "teams" | "workspace" | "boardConfigured" | "boardStatus">,
  channelArg: string,
): string | null {
  if (snap.boardConfigured || snap.boardStatus) return null;
  const cleaned = channelArg.trim().replace(/^#/, "");
  if (!cleaned) return null;
  if (/^(?:standalone|group|team):/i.test(cleaned)) return null;
  const norm = cleaned;
  const hqNorm = norm.startsWith("hq/") ? norm : `hq/${norm}`;
  const lower = norm.toLowerCase();
  const normCh = (ch: string) => ch.trim().replace(/^#/, "");
  const workspace = snap.workspace;
  const removed = new Set(
    (workspace?.removedGroupChannels ?? []).map((ch) => ch.trim().toLowerCase().replace(/^#/, "")),
  );
  const groups = (workspace?.groups ?? []).filter(
    (g) => !removed.has(normCh(g.boardChannel).toLowerCase()),
  );
  const teams = snap.teams ?? [];
  const matches = (entry: { id: string; name: string; boardChannel: string }) => {
    const ch = normCh(entry.boardChannel);
    return ch === norm || ch === hqNorm || entry.name.toLowerCase() === lower || entry.id === cleaned;
  };
  if (teams.some(matches) || groups.some(matches)) return null;
  const available = [
    ...teams.map((t) => `#${normCh(t.boardChannel)}`),
    ...groups.map((g) => `#${normCh(g.boardChannel)}`),
  ];
  const hint =
    available.length > 0
      ? `Available local channels: ${[...new Set(available)].sort().join(", ")}.`
      : "Create a team with `hq2 team start <name>` or connect Vercel Board with `hq2 board setup`.";
  return `No local team or group matches channel "${channelArg}" (Vercel Board is not configured). ${hint}`;
}

export async function handleBoard(client: Hq2Client, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "status") {
    const status = await client.call<BoardAuthStatus>("board.status", { includeTeams: true });
    if (rest.includes("--json")) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(`State:        ${status.state}`);
    console.log(`Vercel CLI:   ${status.vercelCliAvailable ? "installed" : "missing"}`);
    if (status.vercelUser) console.log(`Vercel User:  ${status.vercelUser}`);
    if (status.scope) console.log(`Team Scope:   ${status.scope}`);
    if (status.boardName) console.log(`Board Name:   ${status.boardName}`);
    if (status.boardUrl) console.log(`Board URL:    ${status.boardUrl}`);
    if (status.availableTeams.length > 0) {
      console.log(`Teams:        ${status.availableTeams.map((t) => t.slug).join(", ")}`);
    }
    if (status.error) console.log(`Detail:       ${status.error}`);
    return;
  }

  if (sub === "login") {
    const res = spawnSync("vercel", ["login"], { stdio: "inherit" });
    if (res.status !== 0) {
      throw new Error("vercel login did not complete.");
    }
    const status = await client.call<BoardAuthStatus>("board.status", { includeTeams: true });
    console.log(
      `Vercel auth status: ${status.state}${status.vercelUser ? ` (${status.vercelUser})` : ""}`,
    );
    return;
  }

  if (sub === "setup" || sub === "connect") {
    const flags = parseFlags(rest);
    const url = flags.get("url");

    let status = await client.call<BoardAuthStatus>("board.status", { includeTeams: true });
    if (!url && status.state === "missing_cli") {
      throw new Error("Vercel CLI is not installed. Install with: npm i -g vercel");
    }
    if (!url && status.state === "unauthenticated") {
      console.log("Not logged in to Vercel — launching `vercel login`...");
      const loginRes = spawnSync("vercel", ["login"], { stdio: "inherit" });
      if (loginRes.status !== 0) {
        throw new Error("vercel login cancelled or failed.");
      }
      status = await client.call<BoardAuthStatus>("board.status", { includeTeams: true });
    }

    const scope = flags.get("scope") ?? status.scope ?? status.availableTeams[0]?.slug;
    const name = flags.get("name")?.trim() || undefined;
    const saveTarget = flags.has("repo") ? "repo" : "global";

    const configured = await client.call<BoardAuthStatus>("board.configure", {
      scope,
      name,
      url,
      ensure: flags.has("ensure"),
      saveTarget,
      repoRoot: process.cwd(),
    } satisfies ConfigureBoardParams);

    const displayLabel = configured.boardName
      ? `${configured.scope ? `${configured.scope}/` : ""}${configured.boardName}`
      : configured.scope
        ? `${configured.scope} (default)`
        : configured.boardUrl ?? "ok";
    console.log(
      `Connected Vercel Board (${displayLabel}) — saved to ${saveTarget === "repo" ? ".hq2/config.json" : "~/.hq2/config.json"}.`,
    );
    return;
  }

  if (sub === "channels" || sub === "ls") {
    const channels = await client.call<string[]>("board.listChannels");
    if (rest.includes("--json")) {
      console.log(JSON.stringify(channels, null, 2));
      return;
    }
    if (channels.length === 0) {
      console.log("No Board channels found.");
      return;
    }
    for (const ch of channels) {
      console.log(`#${ch.replace(/^#/, "")}`);
    }
    return;
  }

  if (sub === "read") {
    const flags = parseFlags(rest);
    const target = flags.positionals[0]?.trim();
    const isThreadId = Boolean(target && /^(?:msg_|thr_|local_)/i.test(target));

    if (isThreadId && target) {
      const allFlag = flags.has("all");
      const afterFlag = flags.get("after")?.trim() || undefined;
      const tailRaw = flags.get("tail") ?? flags.get("limit");
      let tail: number | undefined;
      if (tailRaw !== undefined) {
        const parsed = Number(tailRaw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error("--tail must be a positive integer.");
        }
        tail = Math.floor(parsed);
      } else if (!allFlag && !afterFlag) {
        tail = 20;
      }

      const rawThread = await client.call<BoardThread | null>("board.readThread", {
        threadId: target,
        tail,
        after: afterFlag,
      });
      // Client-side slice safeguard in case the running hq2d predates server-side --tail/--after support
      let thread = rawThread;
      if (thread && (tail !== undefined || afterFlag)) {
        let replies = thread.replies;
        let truncated = Boolean(thread.truncated);
        const totalBefore = thread.totalReplies ?? replies.length;
        if (afterFlag && !thread.truncated) {
          const idx = replies.findIndex((m) => m.id === afterFlag);
          if (idx >= 0) {
            replies = replies.slice(idx + 1);
            truncated = true;
          } else {
            const afterSeqMatch = /_(\d+)$/.exec(afterFlag) ?? /^(\d+)$/.exec(afterFlag);
            if (afterSeqMatch?.[1]) {
              const afterSeq = Number(afterSeqMatch[1]);
              const filtered = replies.filter((m) => {
                const mSeq = /_(\d+)$/.exec(m.id);
                return mSeq?.[1] ? Number(mSeq[1]) > afterSeq : true;
              });
              if (filtered.length < replies.length) truncated = true;
              replies = filtered;
            }
          }
        }
        if (tail !== undefined && replies.length > tail) {
          replies = replies.slice(-tail);
          truncated = true;
        }
        if (replies !== thread.replies) {
          thread = { ...thread, replies, totalReplies: totalBefore, truncated };
        }
      }
      if (flags.has("json")) {
        console.log(JSON.stringify(thread, null, 2));
        return;
      }
      if (!thread) {
        throw new Error(`Thread "${target}" not found.`);
      }
      const authorOf = (m: BoardMessage) =>
        m.by?.profile ? `@${m.by.profile}` : m.by?.handle ?? m.by?.name ?? "human";
      const ch = thread.root.channel.startsWith("#")
        ? thread.root.channel
        : `#${thread.root.channel}`;
      console.log(`Thread ${thread.root.id} (${ch})`);
      console.log(`[${authorOf(thread.root)} · ${thread.root.id} · ${thread.root.createdAt}]`);
      console.log(thread.root.text.trim());
      if (thread.truncated && thread.totalReplies !== undefined) {
        const omitted = Math.max(0, thread.totalReplies - thread.replies.length);
        if (omitted > 0) {
          console.log(
            `\n... (${omitted} earlier ${omitted === 1 ? "reply" : "replies"} omitted; pass --tail N or --all to read more)`,
          );
        }
      }
      for (const reply of thread.replies) {
        console.log(`\n[${authorOf(reply)} · ${reply.id} · ${reply.createdAt}]`);
        console.log(reply.text.trim());
      }
      return;
    }

    const channel = target ? target.replace(/^#/, "") : undefined;
    const threads = await client.call<BoardThreadSummary[]>("board.listThreads", { channel });
    const limitRaw = flags.get("tail") ?? flags.get("limit");
    const limit =
      limitRaw !== undefined && Number.isFinite(Number(limitRaw)) && Number(limitRaw) > 0
        ? Math.floor(Number(limitRaw))
        : 25;
    const shown = threads.slice(0, limit);
    if (shown.length === 0 && channel) {
      const snap = await client.snapshot().catch(() => undefined);
      const missingLocalChannelError = snap
        ? formatMissingLocalBoardChannelError(snap, channel)
        : null;
      if (missingLocalChannelError) {
        throw new Error(missingLocalChannelError);
      }
    }
    if (flags.has("json")) {
      console.log(JSON.stringify(shown, null, 2));
      return;
    }
    if (shown.length === 0) {
      console.log(channel ? `No threads in #${channel}.` : "No Board threads found.");
      return;
    }
    for (const t of shown) {
      const ch = t.channel.startsWith("#") ? t.channel : `#${t.channel}`;
      console.log(
        `${t.id}  ${ch}  (${t.replyCount} ${t.replyCount === 1 ? "reply" : "replies"})  ${t.authorLabel}  ${t.updatedAt}`,
      );
      console.log(`  ${t.title}`);
    }
    return;
  }

  const fallbackVercelBoardWrite = (
    kind: "post" | "reply",
    params: {
      channel?: string;
      threadId?: string;
      text: string;
      asProfile: string;
      labels?: Record<string, string>;
      after?: string;
      snap?: DaemonSnapshot;
    },
  ): BoardMessage | null => {
    const cfgBoard = loadHq2Config({ repoRoot: process.cwd() }).board;
    const boardUrl =
      params.snap?.boardAuth?.boardUrl ?? cfgBoard?.url ?? process.env.BOARD_URL;
    const scope = params.snap?.boardAuth?.scope ?? cfgBoard?.scope;
    const name = params.snap?.boardAuth?.boardName ?? cfgBoard?.name;
    const vcArgs =
      kind === "post"
        ? ["board", "post", params.channel!, params.text, "--as", params.asProfile, "--json"]
        : ["board", "reply", params.threadId!, params.text, "--as", params.asProfile, "--json"];
    if (params.after) vcArgs.push("--after", params.after);
    if (params.labels) {
      for (const [k, v] of Object.entries(params.labels)) {
        vcArgs.push("--label", `${k}=${v}`);
      }
    }
    const env: Record<string, string | undefined> = {
      ...process.env,
      VERCEL_TELEMETRY_DISABLED: "1",
    };
    if (boardUrl) {
      env.BOARD_URL = boardUrl;
    } else {
      if (scope) vcArgs.push("--scope", scope);
      if (name) vcArgs.push("--name", name);
    }
    const res = spawnSync("vercel", vcArgs, { encoding: "utf8", env });
    if (res.status !== 0) {
      const targetDesc =
        boardUrl || (scope && name ? `${scope}/${name}` : scope || name || "Vercel Board");
      const rawErr =
        res.stderr?.trim() ||
        res.stdout?.trim() ||
        res.error?.message?.trim() ||
        `vercel board ${kind} exited with code ${res.status ?? "unknown"} (check Vercel authentication with \`vercel login\` or verify BOARD_URL)`;
      throw new Error(`Board is configured (${targetDesc}) but the ${kind} failed: ${rawErr}`);
    }
    return parseBoardMessagesJson(res.stdout ?? "")[0] ?? null;
  };

  if (sub === "post") {
    const flags = parseFlags(rest);
    const channel = flags.positionals[0]?.trim().replace(/^#/, "");
    if (!channel) {
      throw new Error(
        'Usage: hq2 board post <channel> "<message>" [--as <profile>] [--file <path>] [--edit] [--label k=v]',
      );
    }
    const fileFlag = flags.get("file");
    let text = "";
    if (flags.has("edit")) {
      const edited = editTextInTempFile(
        flags.positionals.slice(1).join(" ").trim(),
        `board-post-${channel.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
      );
      if (edited === null) {
        console.log("Canceled.");
        return;
      }
      text = edited.trim();
    } else if (fileFlag) {
      text =
        fileFlag === "-"
          ? (await readAllStdin()).trim()
          : readFileSync(resolve(fileFlag), "utf8").trim();
    } else {
      text = flags.positionals.slice(1).join(" ").trim();
      if (text === "-" || (!text && !process.stdin.isTTY)) {
        text = (await readAllStdin()).trim();
      }
    }
    if (!text) {
      throw new Error("Message text is required (pass inline, --file <path>, stdin, or --edit).");
    }
    const labels: Record<string, string> = {};
    const labelArg = flags.get("label");
    if (labelArg) {
      for (const pair of labelArg.split(",")) {
        const eq = pair.indexOf("=");
        if (eq > 0) {
          labels[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
        }
      }
    }
    const snap = await client.snapshot().catch(() => undefined);
    const identity = resolveBoardWriteIdentity(snap, flags.get("as"));
    const formatBoardWriteError = (kind: "post" | "reply", err: unknown): Error => {
      const msg = err instanceof Error ? err.message.trim() : String(err ?? "").trim();
      if (msg) {
        return err instanceof Error ? err : new Error(msg);
      }
      const cfgBoard = loadHq2Config({ repoRoot: process.cwd() }).board;
      const targetDesc =
        snap?.boardAuth?.boardUrl ??
        cfgBoard?.url ??
        process.env.BOARD_URL ??
        (snap?.boardAuth?.boardName || cfgBoard?.name) ??
        "Vercel Board";
      return new Error(
        `Board is configured (${targetDesc}) but the ${kind} failed with no error details (check Vercel authentication with \`vercel login\` or verify BOARD_URL).`,
      );
    };
    let msg: BoardMessage | null;
    if (identity.asProfile) {
      try {
        msg = await client.call<BoardMessage | null>("board.postAs", {
          channel,
          text,
          labels: Object.keys(labels).length > 0 ? labels : undefined,
          asProfile: identity.asProfile,
          callerSessionId: identity.callerSessionId,
        });
      } catch (err) {
        if (
          snap?.boardConfigured !== false &&
          /Unknown RPC method/i.test(err instanceof Error ? err.message : String(err))
        ) {
          // Running hq2d predates `board.postAs` — fall back to `vercel board post --as`
          // so attributed agent posts NEVER silently post under the human's Vercel account!
          msg = fallbackVercelBoardWrite("post", {
            channel,
            text,
            asProfile: identity.asProfile,
            labels: Object.keys(labels).length > 0 ? labels : undefined,
            snap,
          });
        } else {
          throw formatBoardWriteError("post", err);
        }
      }
    } else {
      try {
        msg = await client.call<BoardMessage | null>("board.post", {
          channel,
          text,
          labels: Object.keys(labels).length > 0 ? labels : undefined,
        });
      } catch (err) {
        throw formatBoardWriteError("post", err);
      }
    }
    if (flags.has("json")) {
      console.log(JSON.stringify(msg, null, 2));
      return;
    }
    const postedChannel = (msg?.channel ?? channel).replace(/^#/, "");
    console.log(
      `Posted to #${postedChannel}${identity.asProfile ? ` as @${identity.asProfile}` : ""}${msg?.id ? ` (${msg.id})` : ""}.`,
    );
    const postSuppressionWarn = formatBoardWakeSuppressionWarning(msg, snap?.sessions);
    if (postSuppressionWarn) {
      console.log(postSuppressionWarn);
    }
    return;
  }

  if (sub === "reply") {
    const flags = parseFlags(rest);
    const threadId = flags.positionals[0]?.trim();
    if (!threadId) {
      throw new Error(
        'Usage: hq2 board reply <thread-id> "<message>" [--as <profile>] [--after <msg-id>] [--file <path>] [--edit]',
      );
    }
    const fileFlag = flags.get("file");
    let text = "";
    if (flags.has("edit")) {
      const edited = editTextInTempFile(
        flags.positionals.slice(1).join(" ").trim(),
        `board-reply-${threadId.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
      );
      if (edited === null) {
        console.log("Canceled.");
        return;
      }
      text = edited.trim();
    } else if (fileFlag) {
      text =
        fileFlag === "-"
          ? (await readAllStdin()).trim()
          : readFileSync(resolve(fileFlag), "utf8").trim();
    } else {
      text = flags.positionals.slice(1).join(" ").trim();
      if (text === "-" || (!text && !process.stdin.isTTY)) {
        text = (await readAllStdin()).trim();
      }
    }
    if (!text) {
      throw new Error("Reply text is required (pass inline, --file <path>, stdin, or --edit).");
    }
    const after = flags.get("after")?.trim() || undefined;
    const snap = await client.snapshot().catch(() => undefined);
    const identity = resolveBoardWriteIdentity(snap, flags.get("as"));
    const formatReplyError = (err: unknown): Error => {
      const msg = err instanceof Error ? err.message.trim() : String(err ?? "").trim();
      if (msg) {
        return err instanceof Error ? err : new Error(msg);
      }
      const cfgBoard = loadHq2Config({ repoRoot: process.cwd() }).board;
      const targetDesc =
        snap?.boardAuth?.boardUrl ??
        cfgBoard?.url ??
        process.env.BOARD_URL ??
        (snap?.boardAuth?.boardName || cfgBoard?.name) ??
        "Vercel Board";
      return new Error(
        `Board is configured (${targetDesc}) but the reply failed with no error details (check Vercel authentication with \`vercel login\` or verify BOARD_URL).`,
      );
    };
    let msg: BoardMessage | null;
    if (identity.asProfile) {
      try {
        msg = await client.call<BoardMessage | null>("board.replyAs", {
          threadId,
          text,
          asProfile: identity.asProfile,
          callerSessionId: identity.callerSessionId,
          after,
        });
      } catch (err) {
        if (/Unknown RPC method/i.test(err instanceof Error ? err.message : String(err))) {
          // Running hq2d predates `board.replyAs` — fall back to `vercel board reply --as`
          // so attributed agent replies NEVER silently post under the human's Vercel account!
          msg = fallbackVercelBoardWrite("reply", {
            threadId,
            text,
            asProfile: identity.asProfile,
            after,
            snap,
          });
        } else {
          throw formatReplyError(err);
        }
      }
    } else {
      try {
        msg = await client.call<BoardMessage | null>("board.reply", {
          threadId,
          text,
          after,
        });
      } catch (err) {
        throw formatReplyError(err);
      }
    }
    if (flags.has("json")) {
      console.log(JSON.stringify(msg, null, 2));
      return;
    }
    console.log(
      `Replied to ${threadId}${msg?.channel ? ` in #${msg.channel}` : ""}${identity.asProfile ? ` as @${identity.asProfile}` : ""}${msg?.id ? ` (${msg.id})` : ""}.`,
    );
    const replySuppressionWarn = formatBoardWakeSuppressionWarning(msg, snap?.sessions);
    if (replySuppressionWarn) {
      console.log(replySuppressionWarn);
    }
    return;
  }

  throw new Error(
    'Usage: hq2 board status | login | setup | channels | read <thread-id|channel> [--tail N] [--after <id>] [--all] | post <channel> "<msg>" | reply <thread-id> "<msg>"',
  );
}

export function formatBoardWakeSuppressionWarning(
  msg: BoardMessage | null | undefined,
  sessions: readonly AgentSession[] | undefined,
): string | null {
  const suppressedIds = msg?.hq2Delivery?.suppressedSessionIds;
  if (!suppressedIds || suppressedIds.length === 0) return null;
  const reason = msg?.hq2Delivery?.suppressedReason ?? "chatter_limit";
  const targets = suppressedIds.map((id) => {
    const s = sessions?.find((sess) => sess.id === id);
    return s?.boardProfile ? `@${s.boardProfile}` : (s?.name ?? id);
  });
  return `Warning: wakeup for ${targets.join(", ")} is held until the chatter window clears (${reason}).`;
}

function collectInstalledPluginTemplateEntries(): {
  pluginTemplateFiles: PluginTemplateEntry[];
  pluginSystemTemplateFiles: PluginTemplateEntry[];
} {
  const lock = loadPluginLockfile();
  const pluginTemplateFiles: PluginTemplateEntry[] = [];
  const pluginSystemTemplateFiles: PluginTemplateEntry[] = [];
  for (const entry of Object.values(lock.plugins).sort((a, b) => a.id.localeCompare(b.id))) {
    if (!entry.enabled) continue;
    try {
      const manifest = readPluginManifest(entry.installDir);
      const seenSys = new Set<string>();
      for (const rel of manifest.templates ?? []) {
        const full = resolve(entry.installDir, rel);
        if (!existsSync(full)) continue;
        try {
          if (isSystemPromptMarkdown(readFileSync(full, "utf8"))) {
            if (!seenSys.has(full)) {
              seenSys.add(full);
              pluginSystemTemplateFiles.push({ pluginId: manifest.id, filePath: full });
            }
            continue;
          }
        } catch {
          // ignore
        }
        pluginTemplateFiles.push({ pluginId: manifest.id, filePath: full });
      }
      for (const rel of manifest.systemTemplates ?? []) {
        const full = resolve(entry.installDir, rel);
        if (!existsSync(full) || seenSys.has(full)) continue;
        seenSys.add(full);
        pluginSystemTemplateFiles.push({ pluginId: manifest.id, filePath: full });
      }
    } catch {
      // ignore malformed plugin
    }
  }
  return { pluginTemplateFiles, pluginSystemTemplateFiles };
}

function openFileInEditor(filePath: string): void {
  const editorCmd = (process.env.VISUAL || process.env.EDITOR || "vi").trim();
  const tokens = editorCmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? ["vi"];
  const bin = tokens[0]!.replace(/^["']|["']$/g, "");
  const args = tokens.slice(1).map((t) => t.replace(/^["']|["']$/g, ""));
  const res = spawnSync(bin, [...args, filePath], { stdio: "inherit" });
  if (res.error) {
    throw new Error(`Failed to launch editor "${editorCmd}": ${res.error.message}`);
  }
}

function editTextInTempFile(initialText: string, filenameHint: string): string | null {
  const safeHint = filenameHint.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 48) || "context";
  const tmpPath = join(tmpdir(), `hq2-${safeHint}-${Date.now()}.md`);
  const guide =
    "<!-- Shared context for all members of this team (not saved as a reusable template). Lines starting with <!-- are stripped. -->\n";
  const initialContent = initialText.trim() ? `${initialText.trim()}\n` : `${guide}\n`;
  writeFileSync(tmpPath, initialContent, "utf8");
  try {
    openFileInEditor(tmpPath);
    if (!existsSync(tmpPath)) return null;
    const raw = readFileSync(tmpPath, "utf8");
    const cleaned = raw
      .split("\n")
      .filter((line) => !line.trim().startsWith("<!--"))
      .join("\n")
      .trim();
    return cleaned;
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

async function handleTemplate(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const flags = parseFlags(rest);
  const name = flags.positionals[0];
  const repoRoot = findWorkspaceRoot(process.cwd()) ?? undefined;
  const { pluginTemplateFiles, pluginSystemTemplateFiles } = collectInstalledPluginTemplateEntries();

  if (!sub || sub === "ls" || sub === "list") {
    const all = loadAllTemplatesAndPrompts({
      repoRoot,
      pluginTemplateFiles,
      pluginSystemTemplateFiles,
    });
    console.log("TEAM TEMPLATES");
    for (const t of all.team) {
      const src = t.source === "plugin" && t.pluginId ? `plugin:${t.pluginId}` : t.source;
      console.log(
        `  ${t.name.padEnd(23)} ${src.padEnd(16)} task:${t.taskRequirement.padEnd(9)} ${t.description}`,
      );
    }
    console.log("\nSYSTEM PROMPTS");
    for (const s of all.system) {
      const src = s.source === "plugin" && s.pluginId ? `plugin:${s.pluginId}` : s.source;
      console.log(`  ${s.name.padEnd(23)} ${src.padEnd(16)} ${s.description}`);
    }
    return;
  }

  if (sub === "init") {
    if (!name) throw new Error("Usage: hq2 template init <name> [--system] [--user]");
    const kind = flags.has("system") ? "system" : "team";
    const scope = flags.has("user") || !repoRoot ? "user" : "repo";
    const prepared = prepareTemplateForEdit({
      kind,
      name,
      scope,
      repoRoot,
      pluginTemplateFiles,
      pluginSystemTemplateFiles,
    });
    console.log(`${prepared.created ? "Created" : "Exists"} ${kind} template: ${prepared.filePath}`);
    if (flags.has("edit")) {
      openFileInEditor(prepared.filePath);
    }
    return;
  }

  if (sub === "edit") {
    if (!name) throw new Error("Usage: hq2 template edit <name> [--system] [--repo]");
    const all = loadAllTemplatesAndPrompts({
      repoRoot,
      pluginTemplateFiles,
      pluginSystemTemplateFiles,
    });
    const lower = name.trim().toLowerCase();
    const kind: "team" | "system" = flags.has("system")
      ? "system"
      : all.system.some((s) => s.name === lower) && !all.team.some((t) => t.name === lower)
        ? "system"
        : "team";
    const scope = flags.has("repo") ? "repo" : "user";
    const prepared = prepareTemplateForEdit({
      kind,
      name: lower,
      scope,
      repoRoot,
      pluginTemplateFiles,
      pluginSystemTemplateFiles,
    });
    openFileInEditor(prepared.filePath);
    if (kind === "system" && lower === "agent-system-prompt" && existsSync(prepared.filePath)) {
      const validation = validateAgentSystemPromptTemplate(readFileSync(prepared.filePath, "utf8"));
      if (!validation.valid) {
        console.error(
          `Warning: agent-system-prompt is missing required routing element(s): ${validation.missing.join(", ")}. hq2d will auto-append a mandatory routing safeguard at launch until restored.`,
        );
      }
    }
    console.log(`Edited ${scope} ${kind} template: ${prepared.filePath}`);
    return;
  }

  if (sub === "reset") {
    if (!name) throw new Error("Usage: hq2 template reset <name> [--system] [--repo]");
    const all = loadAllTemplatesAndPrompts({
      repoRoot,
      pluginTemplateFiles,
      pluginSystemTemplateFiles,
    });
    const lower = name.trim().toLowerCase();
    const kind: "team" | "system" = flags.has("system")
      ? "system"
      : all.system.some((s) => s.name === lower) && !all.team.some((t) => t.name === lower)
        ? "system"
        : "team";
    const scope = flags.has("repo") ? "repo" : "user";
    const res = resetTemplateOverride({ kind, name: lower, scope, repoRoot });
    console.log(
      res.deleted
        ? `Reset ${scope} override: deleted ${res.filePath}`
        : `No ${scope} override existed at ${res.filePath}`,
    );
    return;
  }

  throw new Error("Usage: hq2 template ls | edit <name> [--system] [--repo] | init <name> [--system] [--user] | reset <name> [--system] [--repo]");
}

export function formatSystemPromptPreview(preview: RenderedSystemPromptPreview): string {
  const metaParts: string[] = [preview.harness, preview.kind];
  if (preview.teamName) metaParts.push(`team ${preview.teamName}`);
  if (preview.role) metaParts.push(`role ${preview.role}`);
  const lines: string[] = [
    `Agent: ${preview.sessionName} (${metaParts.join(" · ")})`,
    `Template: ${preview.kind === "assistant" ? "assistant" : "agent-system-prompt"} (${preview.templateSource}${preview.templatePath ? ` · ${preview.templatePath}` : ""})`,
    `Note: ${preview.appliesNote}`,
  ];
  if (preview.routingSafeguardApplied) {
    lines.push(
      "WARNING: Routing safeguard was auto-appended because the active template omitted required Board routing rules.",
    );
  }
  for (const section of preview.sections) {
    const src = section.filePath ? `${section.source} · ${section.filePath}` : section.source;
    lines.push("", `=== ${section.label} (${src}) ===`, section.content);
  }
  return lines.join("\n");
}

async function handlePromptOffline(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const flags = parseFlags(rest);
  if (!sub || sub === "help" || flags.has("help") || args.includes("-h")) {
    console.log(
      [
        "hq2 prompt — inspect or edit the unified Agent System Prompt",
        "",
        "Usage:",
        "  hq2 prompt show <agent> [--raw | --json]   Show the exact rendered system prompt for an agent",
        "  hq2 prompt edit [--user | --repo]          Edit agent-system-prompt.md in $EDITOR (operator only)",
        "  hq2 prompt reset [--user | --repo]         Reset override back to default (operator only)",
      ].join("\n"),
    );
    return;
  }

  const repoRoot = findWorkspaceRoot(process.cwd()) ?? undefined;
  const { pluginTemplateFiles, pluginSystemTemplateFiles } = collectInstalledPluginTemplateEntries();

  if (sub === "edit") {
    assertNotBlockedInAgentSession("prompt edit");
    const scope = flags.has("repo") ? "repo" : "user";
    const prepared = prepareTemplateForEdit({
      kind: "system",
      name: "agent-system-prompt",
      scope,
      repoRoot,
      pluginTemplateFiles,
      pluginSystemTemplateFiles,
    });
    openFileInEditor(prepared.filePath);
    if (existsSync(prepared.filePath)) {
      const validation = validateAgentSystemPromptTemplate(readFileSync(prepared.filePath, "utf8"));
      if (!validation.valid) {
        console.error(
          `Warning: agent-system-prompt is missing required routing element(s): ${validation.missing.join(", ")}.`,
        );
        console.error(
          "hq2d will automatically append a mandatory routing safeguard at launch until these are restored.",
        );
      } else if (validation.warnings.length > 0) {
        for (const w of validation.warnings) {
          console.error(`Note: ${w}`);
        }
      }
    }
    console.log(`Edited ${scope} agent system prompt: ${prepared.filePath}`);
    console.log("Takes effect at each agent's next launch.");
    return;
  }

  if (sub === "reset") {
    assertNotBlockedInAgentSession("prompt reset");
    const scope = flags.has("repo") ? "repo" : "user";
    const res = resetTemplateOverride({
      kind: "system",
      name: "agent-system-prompt",
      scope,
      repoRoot,
    });
    console.log(
      res.deleted
        ? `Reset ${scope} agent system prompt override: deleted ${res.filePath}`
        : `No ${scope} agent system prompt override existed at ${res.filePath}`,
    );
    return;
  }

  throw new Error(
    "Usage: hq2 prompt show <agent> [--raw | --json] | edit [--user | --repo] | reset [--user | --repo]",
  );
}

async function handlePromptShow(client: Hq2Client, args: string[]): Promise<void> {
  const flags = parseFlags(args);
  const target = flags.positionals[0];
  if (!target) {
    throw new Error("Usage: hq2 prompt show <agent> [--raw | --json]");
  }
  const preview = await client.call<RenderedSystemPromptPreview>("session.getSystemPrompt", {
    target,
  });
  if (flags.has("json")) {
    console.log(JSON.stringify(preview, null, 2));
    return;
  }
  if (flags.has("raw")) {
    console.log(preview.fullText);
    return;
  }
  console.log(formatSystemPromptPreview(preview));
}

async function handlePlugin(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "list" || sub === "ls") {
    const lock = loadPluginLockfile();
    const entries = Object.values(lock.plugins);
    if (entries.length === 0) {
      console.log("No plugins installed.");
      return;
    }
    for (const e of entries) {
      const rev = e.commitSha ? e.commitSha.slice(0, 7) : e.linked ? "linked" : "local";
      console.log(
        `${e.id.padEnd(20)} ${(e.enabled ? "enabled" : "disabled").padEnd(9)} ${rev.padEnd(9)} ${e.source}`,
      );
    }
    return;
  }

  if (sub === "init") {
    const flags = parseFlags(rest);
    const dir = flags.positionals[0] ?? "./my-hq2-plugin";
    const id = flags.get("id") ?? resolve(dir).split("/").pop() ?? "my-plugin";
    const created = scaffoldPluginStarter(dir, id);
    console.log(`Scaffolded plugin "${id}" at ${created}`);
    console.log(`Link for live hot-reload: hq2 plugin install ${dir} --link`);
    return;
  }

  if (sub === "install") {
    assertNotBlockedInAgentSession("plugin install");
    const flags = parseFlags(rest);
    const spec = flags.positionals[0];
    if (!spec) throw new Error("Usage: hq2 plugin install <owner/repo|./path> [--link] [--yes]");
    const res = await installPlugin(spec, {
      link: flags.has("link"),
      approvePermissions: flags.has("yes") || flags.has("y"),
    });
    // Notify running daemon if present
    await notifyDaemonPluginReload();
    console.log(
      `Installed plugin "${res.manifest.id}" v${res.manifest.version}${res.entry.commitSha ? ` @ ${res.entry.commitSha.slice(0, 12)}` : res.entry.linked ? " (linked)" : ""}`,
    );
    return;
  }

  if (sub === "update") {
    assertNotBlockedInAgentSession("plugin update");
    const flags = parseFlags(rest);
    const results = await updatePlugin(flags.positionals[0], {
      approvePermissions: flags.has("yes") || flags.has("y"),
    });
    await notifyDaemonPluginReload();
    for (const r of results) {
      console.log(`Updated "${r.manifest.id}" v${r.manifest.version}`);
    }
    return;
  }

  if (sub === "disable" || sub === "enable") {
    assertNotBlockedInAgentSession(`plugin ${sub}`);
    const id = rest[0];
    if (!id) throw new Error(`Usage: hq2 plugin ${sub} <id>`);
    setPluginEnabled(id, sub === "enable");
    await notifyDaemonPluginReload();
    console.log(`${sub === "enable" ? "Enabled" : "Disabled"} plugin "${id}".`);
    return;
  }

  if (sub === "remove" || sub === "rm") {
    assertNotBlockedInAgentSession("plugin remove");
    const id = rest[0];
    if (!id) throw new Error("Usage: hq2 plugin remove <id>");
    removePlugin(id);
    await notifyDaemonPluginReload();
    console.log(`Removed plugin "${id}".`);
    return;
  }

  throw new Error("Usage: hq2 plugin install | init | list | update | disable | enable | remove");
}

async function notifyDaemonPluginReload(): Promise<void> {
  // Never overwrite global ~/.agents/skills/hq2 when running in preview or non-default HQ2_HOME (review 476 #1)
  const isDefaultHome = resolve(getHq2Paths().home) === resolve(join(homedir(), ".hq2"));
  const allowGlobalSkills =
    isDefaultHome && process.env.HQ2_PREVIEW !== "1" && process.env.HQ2_NO_GLOBAL_HOOKS !== "1";
  if (allowGlobalSkills) {
    try {
      ensureHq2AgentSkills();
    } catch {
      // ignore
    }
  }
  const client = new Hq2Client({ autoStart: false });
  try {
    await client.connect();
    await client.call("plugin.list");
  } catch {
    // Daemon not running yet
  } finally {
    client.close();
  }
}

async function handleInternal(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "hook-event") {
    const flags = parseFlags(rest);
    const harness = flags.get("harness") ?? "claude";
    const hq2SessionId = flags.get("session-id") ?? process.env.HQ2_SESSION_ID;
    const emitAgyAck = () => {
      if (harness === "agy") process.stdout.write("{}\n");
    };
    if (!hq2SessionId) {
      emitAgyAck();
      return;
    }
    const event = (flags.get("event") ?? "PreToolUse") as HookEventPayload["event"];
    const stdinText = await readAllStdin();
    const payload = parseRawHookStdin({ hq2SessionId, harness, event, stdinText });

    const client = new Hq2Client({ autoStart: false });
    let emittedCustomOutput = false;
    try {
      const res = await client.call<HookEventResponse>("hook.event", payload, 3_000);
      if (res?.decision === "deny") {
        const denyReason = res.reason ?? "Blocked by hq2 policy.";
        if (harness === "agy") {
          process.stdout.write(`${JSON.stringify({ decision: "deny", reason: denyReason })}\n`);
        } else {
          process.stdout.write(
            `${JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: denyReason,
              },
            })}\n`,
          );
        }
        emittedCustomOutput = true;
      }
    } catch {
      // Never block or fail a harness hook if daemon is momentarily unavailable
    } finally {
      client.close();
      if (!emittedCustomOutput) emitAgyAck();
    }
    return;
  }

  if (sub === "next-waiting") {
    const client = new Hq2Client({ autoStart: false });
    try {
      await client.call("session.nextWaiting", undefined, 3_000);
    } catch {
      // ignore
    } finally {
      client.close();
    }
    return;
  }

  if (sub === "install-boot") {
    assertNotBlockedInAgentSession("internal install-boot");
    if (isPreviewHq2Home()) {
      throw new Error(
        "Refused to modify the live background service from Preview mode (HQ2_PREVIEW=1 or non-default HQ2_HOME). Leave Preview to update the live service.",
      );
    }
    const flags = parseFlags(rest);
    const binDir = process.env.HQ2_BIN_DIR?.trim() || join(getEffectiveHomeDir(), ".local", "bin");
    const installedBin = join(binDir, "hq2");
    const hq2Bin = existsSync(installedBin) ? installedBin : resolve(process.argv[1] ?? installedBin);
    const res = await installBootPersistence({
      hq2Bin,
      buildId: HQ2_BUILD_ID !== "dev" ? HQ2_BUILD_ID : undefined,
      forceRestart: flags.has("force-restart") || process.env.HQ2_FORCE_RESTART === "1",
      ...(flags.has("changed") ? { changed: true } : {}),
      dryRun: flags.has("dry-run"),
    });
    if (res.activated && !flags.has("dry-run")) {
      await forwardJevEnvToSocket(getHq2Paths().home);
    }
    console.log(res.message);
    if (res.unmanagedDaemonWarning) {
      console.warn(`Warning: ${res.unmanagedDaemonWarning}`);
    }
    if (res.readinessWarning) {
      console.warn(`Warning: ${res.readinessWarning}`);
    }
    if (res.lingerWarning) {
      console.warn(`Warning: ${res.lingerWarning}`);
    }
    return;
  }

  throw new Error(`Unknown internal command "${sub ?? ""}"`);
}

async function runInteractiveAttach(snap: DaemonSnapshot, session: AgentSession, nativePromptOnly = false): Promise<void> {
  if (session.host === "local" || session.host === snap.hostAlias) {
    const tmux = new TmuxController();
    const target = nativePromptOnly ? `=${session.tmuxSession}` : session.tmuxSession;
    const attached = spawnSync(tmux.tmuxBin, tmux.buildAttachArgs(target), { stdio: "inherit" });
    if (nativePromptOnly && attached.status !== 0) {
      throw attached.error ?? new Error("Could not open the existing native terminal.");
    }
    return;
  }

  const hostEntry = snap.hosts.find((h) => h.alias === session.host);
  const target = hostEntry?.target ?? session.host;
  const sshArgs = buildSshAttachArgs(
    { alias: session.host, target, addedAt: "" },
    session.id,
    { previewMode: Boolean(snap.previewMode || process.env.HQ2_PREVIEW === "1"), nativePromptOnly },
  );
  const attached = spawnSync("ssh", sshArgs, { stdio: "inherit" });
  if (nativePromptOnly && attached.status !== 0) {
    throw attached.error ?? new Error("Could not open the remote native terminal.");
  }
}

const ALWAYS_BLOCKED_IN_ANY_SESSION = new Set([
  "tui",
  "attach",
  "down",
  "uninstall",
  "teleport",
  "analytics on",
  "analytics off",
  "analytics clear",
  "config ide2-bin",
  "config viewer-surface",
  "config pair-human",
  "config slack-channels",
  "config plugin-approvals",
  "internal install-boot",
  "prompt edit",
  "prompt reset",
]);

function assertNotBlockedInAgentSession(commandLabel: string): void {
  const agentSessionId =
    process.env.HQ2_SESSION_ID?.trim() || process.env.HQ2_BOARD_PROFILE?.trim();
  const sessionKind = process.env.HQ2_SESSION_KIND?.trim().toLowerCase();
  const isAssistant = sessionKind === "assistant";
  const isWork = sessionKind === "work";
  if (!agentSessionId && !isAssistant && !isWork) return;
  if (isAssistant && !ALWAYS_BLOCKED_IN_ANY_SESSION.has(commandLabel)) {
    return;
  }
  throw new Error(
    isAssistant
      ? `Refused to run \`hq2 ${commandLabel}\` from inside the hq2 Assistant session.`
      : `Refused to run \`hq2 ${commandLabel}\` from inside an agent session ($HQ2_SESSION_ID=${agentSessionId || sessionKind}). Lifecycle & host configuration commands are reserved for the human operator.`,
  );
}

export function resolveBoardWriteIdentity(
  snap: DaemonSnapshot | undefined,
  explicitAs?: string,
  env: Record<string, string | undefined> = process.env,
): { asProfile?: string; callerSessionId?: string; isAgentSession: boolean } {
  const callerSessionId = snap ? resolveCallerSessionId(snap, env) : env.HQ2_SESSION_ID?.trim() || undefined;
  const callerSession =
    snap && callerSessionId
      ? snap.sessions.find((s) => s.id === callerSessionId) ??
        (snap.assistant?.session?.id === callerSessionId ? snap.assistant.session : undefined)
      : undefined;

  const envProfile = (env.HQ2_BOARD_PROFILE ?? env.BOARD_PROFILE)?.trim().replace(/^@/, "") || undefined;
  const isAssistant = env.HQ2_SESSION_KIND?.trim().toLowerCase() === "assistant";
  const isAgentSession = Boolean(
    env.HQ2_SESSION_ID?.trim() || envProfile || isAssistant || callerSession,
  );

  if (explicitAs !== undefined) {
    const clean = explicitAs.trim().replace(/^@/, "");
    if (!clean || clean.toLowerCase() === "human") {
      if (isAgentSession) {
        throw new Error(
          "Refused to post/reply on Vercel Board without an agent profile from inside an agent session.",
        );
      }
      return { asProfile: undefined, isAgentSession: false };
    }
    return { asProfile: clean, callerSessionId, isAgentSession };
  }

  if (!isAgentSession) {
    return { asProfile: undefined, isAgentSession: false };
  }

  const sessionProfile =
    callerSession?.boardProfile?.trim().replace(/^@/, "") ||
    (callerSession?.kind === "assistant" || isAssistant ? "hq2-assistant" : callerSession?.name?.trim());
  const resolved = envProfile ?? sessionProfile;
  if (!resolved) {
    throw new Error(
      "Refused to post/reply on Vercel Board from inside an agent session because no agent profile could be resolved (pass --as <profile>).",
    );
  }
  return { asProfile: resolved, callerSessionId, isAgentSession: true };
}

export function resolveCallerSessionId(snap: DaemonSnapshot, env = process.env): string | undefined {
  const explicitId = env.HQ2_SESSION_ID?.trim();
  if (explicitId) {
    const matched = snap.sessions.find((s) => s.id === explicitId);
    if (matched) return matched.id;
  }

  const profileEnv = (env.HQ2_BOARD_PROFILE ?? env.BOARD_PROFILE)?.trim().replace(/^@/, "");
  if (profileEnv) {
    const matched = snap.sessions.find(
      (s) => s.boardProfile?.toLowerCase() === profileEnv.toLowerCase(),
    );
    if (matched) return matched.id;
  }

  // Fallback for interactive tmux subshells that scrubbed HQ2_SESSION_ID
  if (env.TMUX) {
    try {
      const tmux = new TmuxController();
      const res = spawnSync(
        tmux.tmuxBin,
        ["-L", tmux.socketName, "display-message", "-p", "#S"],
        { encoding: "utf8" },
      );
      const tmuxName = res.stdout?.trim();
      if (tmuxName) {
        const matched = snap.sessions.find((s) => s.tmuxSession === tmuxName);
        if (matched) return matched.id;
      }
    } catch {
      // ignore
    }
  }

  return undefined;
}

export function formatOrgChart(
  snap: DaemonSnapshot,
  callerId?: string,
): { text: string; json: Record<string, unknown> } {
  const self = callerId ? snap.sessions.find((s) => s.id === callerId) : undefined;
  const selfTeam = self?.teamId ? snap.teams.find((t) => t.id === self.teamId) : undefined;

  const teamsData = snap.teams.map((team) => {
    const members = snap.sessions.filter((s) => s.teamId === team.id && s.kind !== "work");
    return {
      id: team.id,
      name: team.name,
      templateName: team.templateName ?? null,
      boardChannel: `#${team.boardChannel}`,
      task: team.task ?? null,
      cwd: team.repoRoot ?? team.cwd ?? null,
      members: members.map((m) => ({
        id: m.id,
        name: m.name,
        role: m.role ?? null,
        title: m.title ?? null,
        handle: `${team.name}/${m.name}`,
        boardProfile: m.boardProfile ? `@${m.boardProfile}` : null,
        harness: m.harness,
        model: m.model ?? m.settings.model ?? null,
        host: m.host,
        status: m.status,
        branch: m.branch ?? null,
        cwd: m.cwd,
        isSelf: m.id === callerId,
      })),
    };
  });

  const standaloneSessions = snap.sessions
    .filter((s) => !s.teamId && s.kind !== "work")
    .map((s) => ({
      id: s.id,
      name: s.name,
      title: s.title ?? null,
      label: s.title?.trim() || s.name,
      boardProfile: s.boardProfile ? `@${s.boardProfile}` : null,
      harness: s.harness,
      model: s.model ?? s.settings.model ?? null,
      host: s.host,
      status: s.status,
      branch: s.branch ?? null,
      cwd: s.cwd,
      isSelf: s.id === callerId,
    }));

  const json = {
    self: self
      ? {
          id: self.id,
          handle: selfTeam ? `${selfTeam.name}/${self.name}` : (self.title || self.name),
          boardProfile: self.boardProfile ? `@${self.boardProfile}` : null,
          team: selfTeam?.name ?? null,
          boardChannel: selfTeam ? `#${selfTeam.boardChannel}` : null,
        }
      : null,
    teams: teamsData,
    standalone: standaloneSessions,
  };

  const lines: string[] = [];
  if (self) {
    const handle = selfTeam ? `${selfTeam.name}/${self.name}` : (self.title || self.name);
    const prof = self.boardProfile ? `@${self.boardProfile}` : "-";
    const scope = selfTeam ? `team:${selfTeam.name} (#${selfTeam.boardChannel})` : "standalone";
    lines.push(`SELF: ${handle} (${prof} · ${scope})`);
    lines.push("");
  }

  if (snap.teams.length === 0 && standaloneSessions.length === 0) {
    lines.push("No active hq2 teams or sessions.");
    return { text: lines.join("\n"), json };
  }

  if (teamsData.length > 0) {
    lines.push("TEAMS");
    for (const t of teamsData) {
      const goalSnippet = t.task
        ? ` — Goal: ${t.task.replace(/\s+/g, " ").slice(0, 72)}`
        : "";
      const modeTag = t.templateName ? ` [${t.templateName}]` : "";
      lines.push(`  ${t.name} (${t.boardChannel})${goalSnippet}${modeTag}`);
      if (t.members.length === 0) {
        lines.push("    (no members)");
      } else {
        for (const m of t.members) {
          const roleSuffix = m.role ? ` [${m.role}]` : "";
          const nameCol = `${m.name}${roleSuffix}${m.isSelf ? " (you)" : ""}`.padEnd(20);
          const profCol = (m.boardProfile ?? "-").padEnd(26);
          const qState = resolveEffectiveQuotaForSession(snap.harnessQuotas, {
            host: m.host,
            harness: m.harness as HarnessId,
            model: m.model ?? undefined,
          });
          const statusCol = formatInlineQuotaStatus(m.status, qState);
          const meta = `${m.harness.padEnd(7)} · ${m.host.padEnd(6)} · ${statusCol}${m.branch ? ` · ${m.branch}` : ""}`;
          lines.push(`    ${nameCol} ${profCol} ${meta}`);
        }
      }
    }
    if (standaloneSessions.length > 0) lines.push("");
  }

  if (standaloneSessions.length > 0) {
    lines.push("STANDALONE");
    for (const s of standaloneSessions) {
      const rawTitle = `${s.label}${s.isSelf ? " (you)" : ""}`;
      const titleCol = (rawTitle.length > 34 ? `${rawTitle.slice(0, 33)}…` : rawTitle).padEnd(35);
      const profCol = (s.boardProfile ?? "-").padEnd(34);
      const qState = resolveEffectiveQuotaForSession(snap.harnessQuotas, {
        host: s.host,
        harness: s.harness as HarnessId,
        model: s.model ?? undefined,
      });
      const statusCol = formatInlineQuotaStatus(s.status, qState);
      const meta = `${s.harness.padEnd(7)} · ${s.host.padEnd(6)} · ${statusCol.padEnd(10)} · ${s.cwd}`;
      lines.push(`  ${titleCol} ${profCol} ${meta}`);
    }
  }

  return { text: lines.join("\n"), json };
}

function printOrgChart(snap: DaemonSnapshot, callerId: string | undefined, asJson: boolean): void {
  const { text, json } = formatOrgChart(snap, callerId);
  if (asJson) {
    console.log(JSON.stringify(json, null, 2));
  } else {
    console.log(text);
  }
}

function stripAnsiCodes(input: string): string {
  // Strip CSI escape sequences so agents inspecting `hq2 peek` receive clean plain text
  return input.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
}

function printSnapshotTable(snap: DaemonSnapshot): void {
  const teamsById = new Map(snap.teams.map((t) => [t.id, t]));
  if (snap.sessions.length === 0) {
    console.log("No hq2 sessions. Run `hq2` to open the cockpit or `hq2 new` to launch one.");
    return;
  }
  console.log("SESSION                        PROFILE                       HARNESS  HOST     STATUS             BRANCH");
  for (const s of snap.sessions) {
    const team = s.teamId ? teamsById.get(s.teamId) : undefined;
    const rawLabel = team ? `${team.name}/${s.name}` : (s.title || s.name);
    const label = rawLabel.length > 29 ? `${rawLabel.slice(0, 28)}…` : rawLabel;
    const rawProf = s.boardProfile ? `@${s.boardProfile}` : "-";
    const prof = rawProf.length > 29 ? `${rawProf.slice(0, 28)}…` : rawProf;
    const qState = resolveEffectiveQuotaForSession(snap.harnessQuotas, s);
    const statusText = formatInlineQuotaStatus(s.status, qState);
    console.log(
      `${label.padEnd(30)} ${prof.padEnd(30)} ${s.harness.padEnd(8)} ${s.host.padEnd(8)} ${statusText.padEnd(18)} ${s.branch ?? "-"}`,
    );
  }
}

function formatInlineQuotaStatus(status: string, qState?: HarnessQuotaState): string {
  const bucketTag = qState?.bucket ? `${qState.bucket} ` : "";
  if (status === "quota_limited") {
    const cd = formatQuotaCountdown(qState?.resetsAt);
    return cd !== "unknown" ? `quota (${bucketTag}${cd})` : "quota_limited";
  }
  if (qState?.state === "warning" && qState.utilizationPct !== undefined) {
    return `${status} (⚠ ${bucketTag}${qState.utilizationPct}%)`;
  }
  return status;
}

async function handleQuota(client: Hq2Client, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "status" || sub === "ls" || sub === "list" || sub.startsWith("--")) {
    const flags = parseFlags(sub && !sub.startsWith("--") ? rest : args);
    const status = await client.call<{
      enabled: boolean;
      harnesses: Record<string, HarnessQuotaState>;
      deferred: Record<string, DeferredQuotaContext>;
    }>("quota.status");
    if (flags.has("json")) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(`QUOTA MANAGEMENT: ${status.enabled ? "enabled" : "disabled"}`);
    const entries = Object.values(status.harnesses);
    if (entries.length === 0) {
      console.log("All harnesses healthy (no active quota warnings or exhaustions).");
      return;
    }
    console.log("");
    console.log("HARNESS          BUCKET     HOST       STATE        UTIL   RESETS             RETRIES");
    for (const q of entries.sort((a, b) =>
      `${a.host}:${a.harness}:${a.bucket ?? ""}`.localeCompare(`${b.host}:${b.harness}:${b.bucket ?? ""}`),
    )) {
      const bucketLabel = q.bucket ?? "general";
      const util = q.utilizationPct !== undefined ? `${q.utilizationPct}%` : "-";
      const resetStr = q.resetsAt
        ? `${formatQuotaCountdown(q.resetsAt)} (${formatQuotaResetClock(q.resetsAt)})`
        : "-";
      console.log(
        `${q.harness.padEnd(16)} ${bucketLabel.padEnd(10)} ${q.host.padEnd(10)} ${q.state.padEnd(12)} ${util.padEnd(6)} ${resetStr.padEnd(18)} ${String(q.retryCount ?? 0)}`,
      );
      if (q.rawMessage) {
        console.log(`  detail: ${q.rawMessage.replace(/\s+/g, " ").slice(0, 120)}`);
      }
    }
    const deferredEntries = Object.values(status.deferred);
    if (deferredEntries.length > 0) {
      console.log("");
      console.log(`DEFERRED SESSIONS (${deferredEntries.length})`);
      for (const d of deferredEntries) {
        const handoff = d.handoffThreadId
          ? ` · handoff:${d.handoffThreadId}${d.handoffChannel ? ` (#${d.handoffChannel})` : ""}`
          : "";
        console.log(
          `  ${d.sessionId.slice(0, 8)} (${formatQuotaHarnessLabel(d.harness, d.bucket)})${handoff}`,
        );
      }
    }
    return;
  }

  if (sub === "clear" || sub === "reset") {
    const flags = parseFlags(rest);
    const rawTarget = flags.positionals[0]?.trim();
    if (!rawTarget) {
      throw new Error(
        "Usage: hq2 quota clear <harness[:bucket]> [--bucket <name>] [--host <alias>] [--no-resume]",
      );
    }
    const [parsedHarness, inlineBucket] = rawTarget.split(":", 2);
    const harness = parsedHarness?.trim() as HarnessId;
    const bucket = flags.get("bucket")?.trim() || inlineBucket?.trim() || undefined;
    const res = await client.call<{
      cleared: boolean;
      host: string;
      harness: HarnessId;
      bucket?: string;
      resumedSessionIds: string[];
    }>("quota.clear", {
      harness,
      ...(bucket ? { bucket } : {}),
      host: flags.get("host"),
      resume: !flags.has("no-resume"),
    });
    if (flags.has("json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const label = `${res.host}:${formatQuotaHarnessLabel(res.harness, res.bucket)}`;
    console.log(
      res.cleared
        ? `Cleared quota state for ${label}${res.resumedSessionIds.length > 0 ? ` (resuming ${res.resumedSessionIds.length} session(s))` : ""}.`
        : `No active quota limit for ${label}.`,
    );
    return;
  }

  throw new Error(
    "Usage: hq2 quota [status [--json] | clear <harness[:bucket]> [--bucket <name>] [--host <alias>] [--no-resume]]",
  );
}

async function handleNotify(client: Hq2Client, args: string[]): Promise<void> {
  const [sub, ...rest] = args;

  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    console.log(
      [
        "hq2 notify — Send push notifications to the human (ntfy + optional macOS banner)",
        "",
        "Agent & operator usage:",
        '  hq2 notify request [--reason "..."]          Pre-authorize this agent once in the TUI before sending later alerts',
        '  hq2 notify "<message>" [--title "..."] [--priority low|normal|high|urgent]',
        "",
        "Operator management commands:",
        "  hq2 notify setup [--topic <t>] [--server <url>] [--token <tok>] [--no-macos] [--max-per-hour N]",
        "  hq2 notify status [--json]",
        "  hq2 notify allow <agent-or-team>",
        "  hq2 notify revoke <agent-or-team>",
        '  hq2 notify test ["<message>"] [--priority low|normal|high|urgent]',
      ].join("\n"),
    );
    return;
  }

  if (sub === "request") {
    const flags = parseFlags(rest);
    const reason = flags.get("reason")?.trim() || flags.positionals.join(" ").trim() || undefined;
    const snap = await client.snapshot();
    const senderSessionId = resolveCallerSessionId(snap);
    const res = await client.call<AgentNotifyRequestResult>(
      "agent.notifyRequest",
      {
        senderSessionId,
        reason,
      } satisfies AgentNotifyRequestParams,
      10 * 60_000 + 5_000,
    );
    if (flags.has("json")) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.authorized) process.exitCode = 2;
      return;
    }
    console.log(res.message);
    if (!res.authorized) {
      process.exitCode = 2;
    }
    return;
  }

  if (sub === "setup") {
    assertNotBlockedInAgentSession("notify setup");
    const flags = parseFlags(rest);
    const maxRaw = flags.get("max-per-hour");
    const maxPerHour = maxRaw ? Number.parseInt(maxRaw, 10) : undefined;
    const snap = await client.call<NotificationStatusSnapshot>("notify.setup", {
      topic: flags.get("topic") ?? flags.positionals[0],
      server: flags.get("server"),
      token: flags.get("token"),
      macosBanner: flags.has("no-macos") ? false : flags.has("macos") ? true : undefined,
      maxPerHour: Number.isFinite(maxPerHour) ? maxPerHour : undefined,
    });
    if (flags.has("json")) {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    const topicUrl = `${snap.server}/${snap.topic}`;
    console.log("Configured hq2 user notifications (ntfy).");
    console.log(`  server:       ${snap.server}`);
    console.log(`  topic:        ${snap.topic}`);
    console.log(`  subscribe:    ${topicUrl}`);
    console.log(`  macOS banner: ${snap.macosBanner ? "enabled" : "disabled"}`);
    console.log(`  rate limit:   ${snap.maxPerHour}/hour per agent`);
    console.log("");
    console.log("Next steps (iPhone & Mac):");
    console.log("  1. Install the free 'ntfy' app on your iPhone (App Store).");
    console.log(`  2. Tap '+' -> Subscribe to topic: ${snap.topic}`);
    console.log("  3. Run `hq2 notify test` to verify push delivery on iPhone + Mac.");
    console.log("  4. Pre-authorize agents with `hq2 notify allow <agent-or-team>` (or approve once in TUI on first attempt).");
    return;
  }

  if (sub === "status") {
    assertNotBlockedInAgentSession("notify status");
    const flags = parseFlags(rest);
    const status = await client.call<NotificationStatusSnapshot>("notify.status");
    if (flags.has("json")) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(`NOTIFICATIONS: ${status.configured ? "configured (ntfy)" : "unconfigured — run `hq2 notify setup`"}`);
    if (status.configured) {
      console.log(`  server:       ${status.server}`);
      console.log(`  topic:        ${status.topic}`);
      console.log(`  token:        ${status.hasToken ? "configured" : "none"}`);
      console.log(`  macOS banner: ${status.macosBanner ? "enabled" : "disabled"}`);
      console.log(`  rate limit:   ${status.maxPerHour}/hour per agent`);
    }
    console.log(
      `  authorized:   ${
        status.authorizedSessions.length > 0
          ? status.authorizedSessions.map((s) => s.label).join(", ")
          : "(none — run `hq2 notify allow <agent-or-team>` or approve once in TUI)"
      }`,
    );
    if (status.pendingRequests.length > 0) {
      console.log(`  pending auth: ${status.pendingRequests.map((r) => r.agentLabel).join(", ")}`);
    }
    if (status.recent.length > 0) {
      console.log("");
      console.log(`RECENT NOTIFICATIONS (${status.recent.length})`);
      for (const n of status.recent.slice(0, 10)) {
        console.log(`  ${n.sentAt}  [${n.priority}] ${n.title}: ${n.message.slice(0, 80)}`);
      }
    }
    return;
  }

  if (sub === "allow" || sub === "revoke") {
    assertNotBlockedInAgentSession(`notify ${sub}`);
    const flags = parseFlags(rest);
    const target = flags.positionals[0]?.trim();
    if (!target) {
      throw new Error(`Usage: hq2 notify ${sub} <agent-or-team>`);
    }
    const res = await client.call<{
      updatedSessions: Array<{ id: string; label: string }>;
      allowed: boolean;
    }>(sub === "allow" ? "notify.allow" : "notify.revoke", { target });
    if (flags.has("json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const labels = res.updatedSessions.map((s) => s.label).join(", ");
    console.log(
      res.allowed
        ? `Authorized user notifications for: ${labels}`
        : `Revoked user notifications for: ${labels}`,
    );
    return;
  }

  if (sub === "test") {
    assertNotBlockedInAgentSession("notify test");
    const flags = parseFlags(rest);
    const message = flags.positionals.join(" ").trim() || undefined;
    const res = await client.call<AgentNotifyResult>("notify.test", {
      message,
      title: flags.get("title"),
      priority: flags.get("priority") as NotificationPriority | undefined,
    });
    if (flags.has("json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `Test notification sent via ${res.provider ?? "ntfy"}${res.macosDelivered ? " + macOS banner" : ""}.`,
    );
    return;
  }

  // Default: send a notification (`hq2 notify "<message>" [--title "..."] [--priority ...]`)
  const flags = parseFlags(args);
  const message = flags.positionals.join(" ").trim();
  if (!message) {
    throw new Error('Usage: hq2 notify "<message>" [--title "..."] [--priority low|normal|high|urgent]');
  }
  const snap = await client.snapshot();
  const senderSessionId = resolveCallerSessionId(snap);
  const res = await client.call<AgentNotifyResult>(
    "agent.notify",
    {
      senderSessionId,
      message,
      title: flags.get("title"),
      priority: flags.get("priority") as NotificationPriority | undefined,
    } satisfies AgentNotifyParams,
    10 * 60_000 + 5_000,
  );
  if (flags.has("json")) {
    console.log(JSON.stringify(res, null, 2));
    if (!res.sent) process.exitCode = 2;
    return;
  }
  if (!res.sent) {
    console.log(res.error ?? "Notification was not sent.");
    process.exitCode = 2;
    return;
  }
  const extra = [
    res.provider ?? "ntfy",
    res.macosDelivered ? "macOS banner" : null,
    res.authorizedNow ? "authorized for future alerts" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  console.log(`Notification sent (${extra}).`);
}

async function launchIde2Binary(args: string[]): Promise<void> {
  const localBin = join(homedir(), ".local", "bin");
  const currentPath = process.env.PATH ?? "";
  const pathEnv = currentPath.split(":").includes(localBin)
    ? currentPath
    : `${localBin}:${currentPath}`;

  await new Promise<void>((resolveLaunch, rejectLaunch) => {
    let settled = false;
    let stderr = "";
    const child = spawn("ide2", args, {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, PATH: pathEnv },
    });

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr?.removeAllListeners();
      child.stderr?.destroy();
      child.unref();
      if (err) rejectLaunch(err);
      else resolveLaunch();
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      const msg =
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "Could not find `ide2` on PATH (checked ~/.local/bin)."
          : `Failed to launch ide2: ${err.message}`;
      finish(new Error(msg));
    });
    child.once("exit", (code) => {
      if (code && code !== 0) {
        finish(new Error(stderr.trim() || `ide2 exited with code ${code}`));
      } else {
        finish();
      }
    });
    // ide2 CLI spawns Electron detached and exits 0 quickly; don't block if it stays alive
    const timer = setTimeout(() => finish(), 2_000);
  });
}

function parseFlags(args: string[]) {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        values.set(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          values.set(key, next);
          i += 1;
        } else {
          bools.add(key);
        }
      }
    } else if (a === "-y") {
      bools.add("y");
    } else {
      positionals.push(a);
    }
  }

  return {
    positionals,
    get: (k: string) => values.get(k),
    has: (k: string) => bools.has(k) || values.has(k),
  };
}

function parseMultiFlagValues(args: string[], flagName: string): string[] {
  const out: string[] = [];
  const prefix = `--${flagName}=`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith(prefix)) {
      out.push(a.slice(prefix.length));
    } else if (a === `--${flagName}`) {
      const next = args[i + 1];
      if (next !== undefined) {
        out.push(next);
        i += 1;
      }
    }
  }
  return out;
}

async function handleArtifact(client: Hq2Client, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    console.log(
      [
        "hq2 artifact — publish, read, annotate, and list versioned work artifacts",
        "",
        "Usage:",
        '  hq2 artifact publish  --title "..." --summary "..." [--file <path>]... [--link <url>]... [--text "..."] [--diff <base>..<head>] [--walkthrough <steps.json>] [--to <conv>] [--thread <threadId>] [--revise A17@1]',
        "  hq2 artifact read     <A17|A17@1> [--json]",
        '  hq2 artifact annotate <A17@1> "comment..." [--part <name>] [--quote "exact words"] [--occurrence N]',
        "  hq2 artifact list     [--to <conv>] [--json]",
      ].join("\n"),
    );
    return;
  }

  const snap = await client.snapshot();
  const callerSessionId = resolveCallerSessionId(snap);
  const resolveConvTarget = (raw?: string): { conversationId: string; channel: string } | undefined => {
    const clean = raw?.trim();
    if (!clean) return undefined;
    if (clean.startsWith("team:") || clean.startsWith("group:") || clean.startsWith("standalone:")) {
      return { conversationId: clean, channel: clean };
    }
    const lower = clean.toLowerCase().replace(/^#/, "");
    const team = snap.teams.find(
      (t) =>
        t.id === clean ||
        t.name.toLowerCase() === lower ||
        t.boardChannel.toLowerCase().replace(/^#/, "") === lower,
    );
    if (team) return { conversationId: `team:${team.id}`, channel: team.boardChannel };
    const group = snap.workspace?.groups.find(
      (g) => g.id === clean || g.name.toLowerCase() === lower,
    );
    if (group) return { conversationId: `group:${group.id}`, channel: group.boardChannel };
    const solo = findSessionTarget(snap.sessions.filter(s => !s.teamId && s.kind !== "assistant" && s.kind !== "work"), snap.teams, clean);
    if (solo) return { conversationId: `standalone:${solo.id}`, channel: `standalone:${solo.id}` };
    const validTeams = snap.teams.map((t) => `#${t.name}`);
    const validGroups = (snap.workspace?.groups ?? []).map((g) => g.name);
    const validSolos = snap.sessions
      .filter((s) => !s.teamId && s.kind !== "assistant" && s.kind !== "work")
      .map((s) => s.name);
    const allValid = [...validTeams, ...validGroups, ...validSolos];
    throw new Error(
      `Unknown destination "${raw}". Valid conversations: ${allValid.length > 0 ? allValid.join(", ") : "(none)"}`,
    );
  };

  if (sub === "publish") {
    const flags = parseFlags(rest);
    const files = parseMultiFlagValues(rest, "file");
    const linkUrls = parseMultiFlagValues(rest, "link");
    const textValues = parseMultiFlagValues(rest, "text");
    const diffRange = flags.get("diff");
    const repoPath = flags.get("repo");
    const walkthroughPath = flags.get("walkthrough");
    let walkthroughStops:
      | Array<{
          target?: string;
          title: string;
          body: string;
          startLine?: number;
          endLine?: number;
          side?: "old" | "new";
        }>
      | undefined;
    if (walkthroughPath) {
      const absWalkthrough = resolve(process.cwd(), walkthroughPath);
      if (!existsSync(absWalkthrough)) {
        throw new Error(`Walkthrough file not found: ${walkthroughPath}`);
      }
      const parsedStops = JSON.parse(readFileSync(absWalkthrough, "utf8")) as unknown;
      const arr = Array.isArray(parsedStops)
        ? parsedStops
        : parsedStops &&
            typeof parsedStops === "object" &&
            Array.isArray((parsedStops as { stops?: unknown }).stops)
          ? (parsedStops as { stops: unknown[] }).stops
          : null;
      if (!arr) {
        throw new Error(
          `Invalid --walkthrough JSON in ${walkthroughPath}: expected an array of { target, title, body } stops.`,
        );
      }
      walkthroughStops = arr.map((item, idx) => {
        if (!item || typeof item !== "object") {
          throw new Error(`Invalid walkthrough stop at index ${idx}.`);
        }
        const obj = item as Record<string, unknown>;
        return {
          ...(typeof obj.target === "string" ? { target: obj.target } : {}),
          title: typeof obj.title === "string" ? obj.title : `Stop ${idx + 1}`,
          body: typeof obj.body === "string" ? obj.body : "",
          ...(typeof obj.startLine === "number" ? { startLine: obj.startLine } : {}),
          ...(typeof obj.endLine === "number" ? { endLine: obj.endLine } : {}),
          ...(obj.side === "old" || obj.side === "new" ? { side: obj.side } : {}),
        };
      });
    }
    const toResolved = resolveConvTarget(flags.get("to"));
    const threadId = flags.get("thread")?.trim() || undefined;
    const res = await client.call<{
      artifact: import("../shared/artifacts.js").ArtifactRecord;
      revision: import("../shared/artifacts.js").ArtifactRevision;
      deduplicated: boolean;
      url: string;
    }>("artifact.publish", {
      title: flags.get("title"),
      summary: flags.get("summary") ?? "",
      revise: flags.get("revise"),
      ...(threadId ? { threadId } : {}),
      files,
      texts: textValues.map((content, idx) => ({
        name: textValues.length === 1 ? "note.md" : `note-${idx + 1}.md`,
        content,
      })),
      links: linkUrls.map((url) => ({ url })),
      ...(diffRange ? { diffRange } : {}),
      ...(repoPath ? { repoPath } : {}),
      ...(walkthroughStops ? { walkthroughStops } : {}),
      idempotencyKey: flags.get("idempotency-key"),
      conversationId: toResolved?.conversationId ?? "",
      channel: toResolved?.channel ?? "",
      callerSessionId,
      cwd: process.cwd(),
    });
    if (flags.has("json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`${res.revision.ref} · ${res.artifact.title}`);
    if (res.url) {
      console.log(
        `Viewer (active while hq2d runs; reopen anytime via \`hq2 artifact open ${res.revision.ref}\`): ${res.url}`,
      );
    }
    return;
  }

  if (sub === "open") {
    const flags = parseFlags(rest);
    const ref = flags.positionals[0];
    if (!ref) throw new Error("Usage: hq2 artifact open <A17|A17@1>");
    const parts = ref.split("@");
    const rev = parts[1] ? Number.parseInt(parts[1], 10) : undefined;
    const res = await client.call<{ url: string; ref: string }>("artifact.openUrl", {
      ref: parts[0],
      revision: Number.isFinite(rev) ? rev : undefined,
    });
    console.log(res.url);
    return;
  }

  if (sub === "list" || sub === "ls") {
    const flags = parseFlags(rest);
    const toResolved = resolveConvTarget(flags.get("to"));
    let conversationId = toResolved?.conversationId;
    if (!conversationId && callerSessionId) {
      const me = snap.sessions.find((s) => s.id === callerSessionId);
      if (me) {
        conversationId = me.teamId ? `team:${me.teamId}` : `standalone:${me.id}`;
      }
    }
    const items = await client.call<import("../shared/artifacts.js").ArtifactSummary[]>(
      "artifact.list",
      { conversationId },
    );
    if (flags.has("json")) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    if (items.length === 0) {
      console.log("No artifacts published in this conversation yet.");
      return;
    }
    for (const a of items) {
      const parts = a.parts.map((p) => p.name).join(" · ");
      console.log(
        `${a.latestRevisionRef.padEnd(7)} ${a.title}  (${a.author} · ${a.annotationCount} notes)${parts ? `\n        ${parts}` : ""}`,
      );
    }
    return;
  }

  if (sub === "read") {
    const flags = parseFlags(rest);
    const ref = flags.positionals[0];
    if (!ref) throw new Error("Usage: hq2 artifact read <A17|A17@1>");
    const res = await client.call<import("../daemon/artifacts.js").ReadArtifactResult>(
      "artifact.read",
      { ref },
    );
    if (flags.has("json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`${res.openedRef} · ${res.artifact.title} (by ${res.revision.author})`);
    console.log(`Summary: ${res.revision.summary}`);
    console.log(`Parts: ${res.revision.parts.map((p) => p.name).join(" · ") || "none"}`);
    for (const p of res.revision.parts) {
      console.log("");
      console.log(`--- ${p.name} (${p.kind}) ---`);
      if (p.kind === "link") {
        console.log(`${p.url}${p.pinnedRef ? ` (${p.pinnedRef})` : ""}`);
      } else if (res.partContents[p.name] !== undefined) {
        console.log(res.partContents[p.name]);
      } else {
        console.log(`(binary/file part · ${p.sizeBytes ?? 0} bytes)`);
      }
    }
    if (res.annotations.length > 0 || res.earlierAnnotations.length > 0) {
      console.log("");
      console.log("Annotations:");
      for (const ann of [...res.annotations, ...res.earlierAnnotations]) {
        const loc = ann.anchor.quote
          ? ` on "${ann.anchor.quote}"${ann.anchor.part ? ` in ${ann.anchor.part}` : ""}`
          : ann.anchor.part
            ? ` on ${ann.anchor.part}`
            : "";
        console.log(`- [${ann.revisionRef}] ${ann.author}${loc}: ${ann.text}`);
      }
    }
    return;
  }

  if (sub === "annotate") {
    const flags = parseFlags(rest);
    const revRef = flags.positionals[0];
    const commentText = flags.positionals.slice(1).join(" ").trim() || (await readAllStdin()).trim();
    if (!revRef || !commentText) {
      throw new Error(
        'Usage: hq2 artifact annotate <A17@1> "comment..." [--part <file>] [--quote "exact words"] [--occurrence N]',
      );
    }
    const occRaw = flags.get("occurrence");
    const occurrence = occRaw ? Number.parseInt(occRaw, 10) : undefined;
    const res = await client.call<
      | import("../daemon/artifacts.js").AnnotateArtifactResult
      | import("../daemon/artifacts.js").AmbiguousQuoteResult
    >("artifact.annotate", {
      revisionRef: revRef,
      text: commentText,
      part: flags.get("part"),
      quote: flags.get("quote"),
      occurrence: Number.isFinite(occurrence) ? occurrence : undefined,
      idempotencyKey: flags.get("idempotency-key"),
      callerSessionId,
    });
    if (!res.ok) {
      console.error(
        `Quote matches ${res.candidates.length} places in ${res.part}. Re-run with --occurrence N:`,
      );
      for (const c of res.candidates) {
        console.error(`  ${c.occurrence}) line ${c.line}: "${c.snippet}"`);
      }
      process.exitCode = 2;
      return;
    }
    if (flags.has("json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Annotated ${res.annotation.revisionRef} (${res.annotation.id}).`);
    return;
  }

  throw new Error(`Unknown artifact subcommand "${sub}". Use publish, read, annotate, or list.`);
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handleAssistant(client: Hq2Client, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "status") {
    const flags = parseFlags(sub ? rest : args);
    const snap = await client.snapshot();
    const assistant = snap.assistant;
    if (flags.has("json")) {
      console.log(JSON.stringify(assistant ?? null, null, 2));
      return;
    }
    const cfg = assistant?.config ?? {};
    console.log(`HARNESS:      ${cfg.harness ?? "(unconfigured — run \`hq2 assistant set-harness <harness>\` or open [S] Settings)"}`);
    console.log(`ENABLED:      ${cfg.enabled === false ? "no" : cfg.harness ? "yes" : "no"}`);
    console.log(`MODEL:        ${cfg.model ?? assistant?.session?.model ?? "default"}`);
    console.log(`CODE EDITS:   policy=${cfg.codeEditPolicy ?? "ask"} · grant=${assistant?.codeEditGrant ? assistant.codeEditGrant.scope : "locked"}`);
    console.log(`SOURCE REPO:  ${assistant?.sourceRepoPath ?? "(not detected)"}`);
    console.log(`SESSION:      ${assistant?.session ? `${assistant.session.id} (${assistant.session.status})` : "(idle — starts on first message)"}`);
    return;
  }

  if (sub === "set-harness" || sub === "config") {
    const flags = parseFlags(rest);
    const harnessArg = flags.positionals[0] ?? flags.get("harness");
    const model = flags.get("model");
    const effort = flags.get("effort") as EffortLevel | undefined;
    const policy = flags.get("policy") as AssistantCodeEditPolicy | undefined;
    const sourceRepoPath = flags.get("source");
    if (!harnessArg && !model && !effort && !policy && !sourceRepoPath) {
      throw new Error(
        "Usage: hq2 assistant set-harness <harness|none> [--model <m>] [--effort <e>] [--policy ask|read-only] [--source <path>]",
      );
    }
    const assistantPatch: NonNullable<UpdateHq2ConfigParams["assistant"]> = {};
    if (harnessArg) {
      if (harnessArg.toLowerCase() === "none" || harnessArg.toLowerCase() === "off") {
        assistantPatch.enabled = false;
        assistantPatch.harness = "" as HarnessId;
      } else {
        assistantPatch.enabled = true;
        assistantPatch.harness = harnessArg as HarnessId;
      }
    }
    if (model !== undefined) assistantPatch.model = model;
    if (effort !== undefined) assistantPatch.effort = effort;
    if (policy !== undefined) assistantPatch.codeEditPolicy = policy;
    if (sourceRepoPath !== undefined) assistantPatch.sourceRepoPath = resolve(sourceRepoPath);

    const updated = await client.call<DaemonSnapshot>("config.update", {
      assistant: assistantPatch,
    } satisfies UpdateHq2ConfigParams);
    const nextCfg = updated.assistant?.config;
    console.log(
      `Updated hq2 Assistant config: harness=${nextCfg?.harness ?? "none"}, policy=${nextCfg?.codeEditPolicy ?? "ask"}.`,
    );
    return;
  }

  if (sub === "send") {
    const message = rest.join(" ").trim();
    if (!message) throw new Error('Usage: hq2 assistant send "<message>"');
    const session = await client.call<AgentSession>("assistant.send", { text: message });
    console.log(`Sent message to hq2 Assistant (${session.harness} · ${session.id}).`);
    return;
  }

  if (sub === "reset") {
    await client.call("assistant.reset", {});
    console.log("Reset hq2 Assistant conversation.");
    return;
  }

  if (sub === "request-code-edit") {
    const flags = parseFlags(rest);
    const reason =
      flags.get("reason")?.trim() || flags.positionals.join(" ").trim() || "Modify hq2 source code";
    const res = await client.call<{
      approved: boolean;
      scope?: "once" | "session";
      message: string;
    }>("assistant.requestCodeEdit", { reason }, 10 * 60_000 + 5_000);
    console.log(res.message);
    if (!res.approved) {
      process.exitCode = 2;
    }
    return;
  }

  if (sub === "reload-daemon") {
    const res = await client.call<{ ok: boolean; message: string }>("assistant.reloadDaemon");
    console.log(res.message);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === "bug-report") {
    const flags = parseFlags(rest);
    const title = flags.get("title")?.trim() || flags.positionals[0]?.trim();
    const summary = flags.get("summary")?.trim() || flags.positionals.slice(1).join(" ").trim();
    const filePath = flags.get("file")?.trim();
    if (!title && !filePath) {
      throw new Error(
        'Usage: hq2 assistant bug-report --title "<title>" --summary "<summary>" [--steps "..."] [--expected "..."] [--actual "..."] [--code "file:line"] [--logs "..."] [--draft-only] [--repo owner/repo]',
      );
    }
    const labelsRaw = flags.get("labels");
    const labels = labelsRaw
      ? labelsRaw.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    const payload = {
      title: title ?? "Bug report",
      summary: summary || title || "",
      stepsToReproduce: flags.get("steps"),
      expectedBehavior: flags.get("expected"),
      actualBehavior: flags.get("actual"),
      codePointer: flags.get("code"),
      logExcerpt: flags.get("logs"),
      includeRecentErrors: !flags.has("no-logs"),
      labels,
      repo: flags.get("repo"),
      filePath,
    };

    if (flags.has("draft-only")) {
      const draft = await client.call<{
        repo: string;
        title: string;
        body: string;
        filePath: string;
      }>("assistant.draftBugReport", payload);
      console.log(`Saved redacted bug report draft to: ${draft.filePath}`);
      console.log(`Target repo: https://github.com/${draft.repo}/issues`);
      console.log(`Title: ${draft.title}`);
      return;
    }

    const res = await client.call<{
      submitted: boolean;
      method?: "gh" | "browser" | "url-only";
      url?: string;
      filePath: string;
      message: string;
    }>("assistant.submitBugReport", payload, 10 * 60_000 + 5_000);
    console.log(res.message);
    if (res.url) {
      console.log(`URL: ${res.url}`);
    }
    if (!res.submitted) {
      process.exitCode = 2;
    }
    return;
  }

  throw new Error(
    "Usage: hq2 assistant status | set-harness <harness|none> | send \"<msg>\" | reset | request-code-edit --reason \"...\" | reload-daemon | bug-report --title \"...\" --summary \"...\"",
  );
}

async function waitForDaemonReadyPid(hq2Home: string, timeoutMs = 10_000): Promise<number | null> {
  const { socket } = await connectOrStartDaemonSocket({
    hq2Home,
    autoStart: true,
    allowStartInsideSession: false,
    connectTimeoutMs: timeoutMs,
  });
  try {
    socket.destroy();
  } catch {
    // ignore
  }
  const paths = getHq2Paths(hq2Home);
  return inspectExistingDaemonPid(paths.pidPath).pid;
}

export interface WaitForSupervisedDaemonOptions {
  hq2Home: string;
  previousPid: number | null;
  timeoutMs?: number;
  pollIntervalMs?: number;
  probeSocket?: (
    socketPath: string,
    timeoutMs?: number,
  ) => Promise<{ healthy: boolean; pid: number | null; sandboxBlocked: boolean }>;
  readPid?: (pidPath: string) => { pid: number | null; alive: boolean; sandboxBlocked: boolean };
  isPidHq2Daemon?: (pid: number) => boolean;
}

/**
 * Polls the supervised daemon's Unix socket until healthy without EVER passing `autoStart: true`
 * (preventing a race against launchd / systemd that would spawn an unmanaged duplicate `hq2d`).
 * When `previousPid` was running before restart, strictly requires a verified replacement PID
 * distinct from `previousPid` (never reporting timeout/unchanged PID as a successful restart).
 */
export async function waitForSupervisedDaemonReady(
  options: WaitForSupervisedDaemonOptions,
): Promise<number | null> {
  const paths = getHq2Paths(options.hq2Home);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollIntervalMs = options.pollIntervalMs ?? 100;
  const probeSocket = options.probeSocket ?? probeHealthyDaemonSocket;
  const readPid = options.readPid ?? inspectExistingDaemonPid;
  const checkIsHq2Daemon = options.isPidHq2Daemon ?? isPidHq2Daemon;

  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const probe = await probeSocket(paths.socketPath, Math.min(500, remaining));
    if (probe.healthy) {
      if (!options.previousPid) {
        return probe.pid ?? readPid(paths.pidPath).pid;
      }
      if (probe.pid !== null) {
        if (probe.pid !== options.previousPid) {
          return probe.pid;
        }
      } else {
        const pidInfo = readPid(paths.pidPath);
        if (
          pidInfo.alive &&
          pidInfo.pid !== null &&
          pidInfo.pid !== options.previousPid &&
          checkIsHq2Daemon(pidInfo.pid)
        ) {
          return pidInfo.pid;
        }
      }
    }
    const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
  }

  throw new Error(
    options.previousPid
      ? `Timed out after ${timeoutMs}ms waiting for supervised hq2d to replace pid ${options.previousPid} on ${paths.socketPath}.`
      : `Timed out after ${timeoutMs}ms waiting for supervised hq2d to become ready on ${paths.socketPath}.`,
  );
}

export interface DaemonRestartDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  hq2Home?: string;
  getuid?: () => number | null;
  exists?: (p: string) => boolean;
  readFile?: (p: string) => string;
  runCmd?: (
    cmd: string,
    args: string[],
  ) => { status: number | null; stdout?: string; stderr?: string };
  probeSocket?: WaitForSupervisedDaemonOptions["probeSocket"];
  readPid?: WaitForSupervisedDaemonOptions["readPid"];
  isPidHq2Daemon?: (pid: number) => boolean;
  classifyPid?: (pid: number) => PidDaemonClassification;
  inspectRunningDaemon?: () =>
    | RunningDaemonUpgradeInfo
    | null
    | Promise<RunningDaemonUpgradeInfo | null>;
  inspectSupervisor?: () => Promise<EndpointSupervisorInspection>;
  signalPid?: (pid: number, signal: NodeJS.Signals) => void;
  isPidAlive?: (pid: number) => boolean;
  waitForUnmanagedReady?: (hq2Home: string, timeoutMs?: number) => Promise<number | null>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Max time (ms) to wait for incumbent hq2d exit on unmanaged restart (default 5000ms). */
  unmanagedExitTimeoutMs?: number;
  /** Optional caller environment override for in-memory Jev key handoff (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

export async function handleDaemonRestart(
  args: string[],
  deps?: DaemonRestartDeps,
): Promise<void> {
  const flags = parseFlags(args);
  const forceRestart = flags.has("force-restart") || flags.has("force");
  if (flags.has("help") || args.includes("-h")) {
    console.log(
      [
        "hq2 restart — safely restart hq2d while preserving running tmux sessions",
        "",
        "Usage:",
        "  hq2 restart [--force-restart]",
        "",
        "Behavior:",
        "  - Uses launchd (macOS) or systemd --user (Linux) when boot persistence is installed.",
        "  - Hands over a verified unmanaged hq2d back to launchd/systemd (preserving busy-agent safety unless --force-restart).",
        "  - Otherwise sends SIGTERM to hq2d (preserving tmux -L hq2 sessions) and starts a fresh hq2d.",
        "  - Operator-only (blocked inside agent sessions).",
      ].join("\n"),
    );
    return;
  }

  if (process.env.HQ2_SESSION_KIND?.trim().toLowerCase() === "work") {
    throw new Error(
      "Refused to run `hq2 restart` from inside an ephemeral work session. Restart is reserved for the human operator.",
    );
  }
  assertNotBlockedInAgentSession("restart");

  const endpoint = resolveDaemonEndpoint({ hq2Home: deps?.hq2Home });
  const paths = getHq2Paths(endpoint.hq2Home);
  const socketPath = endpoint.socketPath;
  const platform = deps?.platform ?? process.platform;
  const userHome = deps?.homeDir ?? getEffectiveHomeDir();
  const checkExists = deps?.exists ?? existsSync;
  const readContent = deps?.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const runCmd =
    deps?.runCmd ??
    ((cmd: string, cmdArgs: string[]) => spawnSync(cmd, cmdArgs, { encoding: "utf8" }));
  const readPid = deps?.readPid ?? inspectExistingDaemonPid;
  const checkIsHq2Daemon = deps?.isPidHq2Daemon ?? isPidHq2Daemon;
  const classifyPid: (pid: number) => PidDaemonClassification =
    deps?.classifyPid ??
    (deps?.isPidHq2Daemon
      ? (pid) => (deps.isPidHq2Daemon!(pid) ? "hq2d" : "not_hq2d")
      : (pid) => classifyPidAsHq2Daemon(pid, { platform }));
  const probeSocket = deps?.probeSocket ?? probeHealthyDaemonSocket;
  const waitUnmanaged = deps?.waitForUnmanagedReady ?? waitForDaemonReadyPid;
  const timeoutMs = deps?.timeoutMs ?? 10_000;
  const pollIntervalMs = deps?.pollIntervalMs ?? 100;
  const unmanagedExitTimeoutMs = deps?.unmanagedExitTimeoutMs ?? 5_000;
  const callerEnv = deps?.env ?? process.env;

  const previousPidInfo = readPid(paths.pidPath);
  const previousPid = previousPidInfo.pid;
  const pendingUpgrade = readPendingUpgradeNotice(paths.home);

  const serviceFileMatchesEndpoint = (
    manager: "launchd" | "systemd",
    serviceFilePath: string,
  ): boolean => {
    if (process.env.HQ2_PREVIEW === "1") return false;
    if (!checkExists(serviceFilePath)) return false;
    let content = "";
    try {
      content = readContent(serviceFilePath);
    } catch {
      // Mocked `exists` without a real file on disk: falls back to `$userHome/.hq2`
      content = "";
    }
    const serviceEndpoint = resolveServiceFileEndpoint({
      manager,
      content,
      homeDir: userHome,
    });
    return (
      sameFilesystemEndpointPath(paths.home, serviceEndpoint.hq2Home) &&
      sameFilesystemEndpointPath(socketPath, serviceEndpoint.socketPath)
    );
  };

  const execViaRunCmd: SupervisorExecFile = async (file, cmdArgs) => {
    const res = runCmd(file, cmdArgs);
    if (res.status !== 0) {
      const err = new Error(
        (res.stderr || res.stdout || `${file} exited with status ${res.status ?? "unknown"}`).trim(),
      ) as Error & { status?: number | null; stdout?: string; stderr?: string };
      err.status = res.status;
      err.stdout = res.stdout ?? "";
      err.stderr = res.stderr ?? "";
      throw err;
    }
    return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  };

  /**
   * Batch H N1a + A105@2 #3: shared busy/unverified guard run BEFORE restarting ANY live hq2d
   * (managed launchd `kickstart -k` / `bootout+bootstrap`, systemd `restart`, unmanaged PID-mismatch
   * handover and unmanaged direct SIGTERM). `--force-restart` / `--force` bypasses it. When an
   * incumbent PID was observed (`expectedIncumbentPid != null`), diagnostics MUST come back alive
   * for that exact incumbent PID — failing closed on socket loss (`ECONNREFUSED`) or a mismatched
   * PID with 0 service commands and 0 signals. Cold starts with no incumbent skip this guard.
   */
  const assertSafeToRestartLiveDaemon = async (
    expectedIncumbentPid?: number | null,
  ): Promise<void> => {
    if (forceRestart) return;
    const runningInfo = deps?.inspectRunningDaemon
      ? await deps.inspectRunningDaemon()
      : await inspectRunningDaemonForUpgrade({ hq2Home: paths.home });
    if (!runningInfo || runningInfo.inspectionFailed) {
      throw new Error(UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE);
    }
    if (expectedIncumbentPid != null) {
      if (!runningInfo.alive || runningInfo.pid !== expectedIncumbentPid) {
        throw new Error(UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE);
      }
    }
    if (runningInfo.alive && runningInfo.workingSessionsCount > 0) {
      throw new Error(formatWorkingAgentsSkipRestartMessage(runningInfo.workingSessionsCount));
    }
  };

  const runVerifiedHandover = async (opts: {
    manager: "launchd" | "systemd";
    serviceFilePath: string;
    incumbentPid: number;
    sandboxBlocked: boolean;
    uid?: number | null;
    startManagedService: () => void;
  }): Promise<void> => {
    if (opts.sandboxBlocked) {
      throw new Error(
        `Refusing to hand over live unsandboxed hq2d (pid ${opts.incumbentPid}) from inside a sandbox.`,
      );
    }
    const kind = classifyPid(opts.incumbentPid);
    if (kind === "unknown") {
      throw new Error(
        `Refusing to signal unverified pid ${opts.incumbentPid} from ${paths.pidPath} (process inspection failed); hq2d.pid preserved.`,
      );
    }
    if (kind === "not_hq2d" || kind === "dead") {
      const socketCheck = await probeSocket(socketPath, 400);
      if (socketCheck.healthy && socketCheck.pid === opts.incumbentPid) {
        throw new Error(
          `Refusing to signal pid ${opts.incumbentPid} (classified as ${kind}, not hq2d).`,
        );
      }
      try {
        if (existsSync(paths.pidPath)) unlinkSync(paths.pidPath);
      } catch {
        // ignore
      }
    } else {
      await assertSafeToRestartLiveDaemon(opts.incumbentPid);
      const term = await terminateVerifiedIncumbentDaemon({
        pid: opts.incumbentPid,
        classifyPid,
        signalPid: deps?.signalPid,
        isPidAlive: deps?.isPidAlive,
        timeoutMs: unmanagedExitTimeoutMs,
        pollIntervalMs: Math.min(25, pollIntervalMs),
      });
      if (!term.ok) {
        throw new Error(term.error);
      }
    }

    opts.startManagedService();

    const inspectSup =
      deps?.inspectSupervisor ??
      (() =>
        inspectEndpointSupervisor({
          hq2Home: paths.home,
          socketPath,
          platform,
          homeDir: userHome,
          uid: opts.uid,
          execFile: execViaRunCmd,
          exists: checkExists,
          readFile: readContent,
        }));

    const verified = await verifySupervisedHandover({
      hq2Home: paths.home,
      previousPid: opts.incumbentPid,
      probeSocket,
      inspectSupervisor: inspectSup,
      timeoutMs,
      pollIntervalMs,
    });
    if (!verified.ok) {
      throw new Error(verified.error);
    }
    clearPendingUpgradeNotice(paths.home);
    writeBootOwnershipMarker(paths.home, {
      mode: "managed",
      manager: opts.manager,
      serviceFilePath: opts.serviceFilePath,
      confirmedAt: new Date().toISOString(),
    });
    await forwardJevEnvToSocket(paths.home, callerEnv);
    console.log(
      `Handed over hq2d to ${opts.manager} (pid ${verified.pid}; tmux sessions preserved).`,
    );
  };

  if (platform === "darwin") {
    const plistPath = join(userHome, "Library", "LaunchAgents", "dev.expect2.hq2d.plist");
    const uid = deps?.getuid
      ? deps.getuid()
      : typeof process.getuid === "function"
        ? process.getuid()
        : null;
    const supervisor = deps?.inspectSupervisor
      ? await deps.inspectSupervisor()
      : await inspectEndpointSupervisor({
          hq2Home: paths.home,
          socketPath,
          platform: "darwin",
          homeDir: userHome,
          uid,
          execFile: execViaRunCmd,
          exists: checkExists,
          readFile: readContent,
        });

    if (supervisor.kind === "manager_query_failed") {
      // A104@2 #1a: Indeterminate launchd query failure/timeout MUST fail closed immediately
      // (0 signals, 0 bootout/bootstrap/kickstart calls), even when pendingUpgrade.serviceConfigChanged is set.
      throw new Error(
        `Cannot restart launchd-managed hq2d (${supervisor.serviceFilePath}): could not check launchd service ownership (${supervisor.error}); left incumbent untouched — retry \`hq2 restart\` once launchd is responsive.`,
      );
    }

    if (supervisor.kind === "managed" && uid !== null) {
      const domainTarget = `gui/${uid}`;
      const target = `gui/${uid}/dev.expect2.hq2d`;

      const bootstrapLaunchd = () => {
        const bootstrap = runCmd("launchctl", ["bootstrap", domainTarget, plistPath]);
        if (bootstrap.status !== 0) {
          const load = runCmd("launchctl", ["load", "-w", plistPath]);
          if (load.status !== 0) {
            const primaryErr = `bootstrap failed: ${(bootstrap.stderr || bootstrap.stdout || "").trim() || `exit ${bootstrap.status}`}`;
            const fallbackErr =
              (load.stderr || load.stdout || "").trim() || `exit ${load.status}`;
            throw new Error(
              `launchctl bootstrap failed (${primaryErr}; fallback load failed: ${fallbackErr})`,
            );
          }
        }
      };

      const reloadLaunchd = () => {
        const bootout = runCmd("launchctl", ["bootout", domainTarget, plistPath]);
        const bootstrap =
          bootout.status === 0
            ? runCmd("launchctl", ["bootstrap", domainTarget, plistPath])
            : null;
        if (bootout.status !== 0 || !bootstrap || bootstrap.status !== 0) {
          runCmd("launchctl", ["unload", plistPath]);
          const load = runCmd("launchctl", ["load", "-w", plistPath]);
          if (load.status !== 0) {
            const primaryErr =
              bootout.status !== 0
                ? `bootout failed: ${(bootout.stderr || bootout.stdout || "").trim() || `exit ${bootout.status}`}`
                : `bootstrap failed: ${(bootstrap?.stderr || bootstrap?.stdout || "").trim() || `exit ${bootstrap?.status}`}`;
            const fallbackErr =
              (load.stderr || load.stdout || "").trim() || `exit ${load.status}`;
            throw new Error(
              `launchctl reload failed (${primaryErr}; fallback load failed: ${fallbackErr})`,
            );
          }
        }
      };

      if (supervisor.loaded) {
        // Check whether an unmanaged hq2d is answering while launchd explicitly reports inactive or a different PID
        // (`state === "loaded" && pid === null` occurs only on minimal unit-test mocks returning empty stdout).
        const hasExplicitLaunchdState =
          Boolean(deps?.inspectSupervisor) ||
          supervisor.pid !== null ||
          supervisor.state !== "loaded";
        let managedIncumbentPid: number | null = supervisor.active ? supervisor.pid : null;
        if (hasExplicitLaunchdState) {
          const hasExistingDaemon =
            existsSync(socketPath) ||
            previousPidInfo.alive ||
            previousPidInfo.sandboxBlocked ||
            Boolean(deps?.inspectSupervisor);
          const liveProbe = hasExistingDaemon ? await probeSocket(socketPath, 500) : null;
          const livePid = liveProbe?.healthy ? (liveProbe.pid ?? previousPid) : null;
          if (livePid !== null) {
            managedIncumbentPid = livePid;
          }
          if (
            livePid !== null &&
            (!supervisor.active || supervisor.pid === null || supervisor.pid !== livePid)
          ) {
            await runVerifiedHandover({
              manager: "launchd",
              serviceFilePath: plistPath,
              incumbentPid: livePid,
              sandboxBlocked: Boolean(liveProbe?.sandboxBlocked || previousPidInfo.sandboxBlocked),
              uid,
              startManagedService: () => {
                if (pendingUpgrade?.serviceConfigChanged) {
                  reloadLaunchd();
                } else {
                  const kick = runCmd("launchctl", ["kickstart", target]);
                  if (kick.status !== 0) {
                    reloadLaunchd();
                  }
                }
              },
            });
            return;
          }
        }
        if (
          managedIncumbentPid === null &&
          previousPidInfo.alive &&
          previousPid !== null &&
          classifyPid(previousPid) === "hq2d"
        ) {
          managedIncumbentPid = previousPid;
        }

        // Batch H N1a + A105@2 #3: never kill a busy (or unverifiable) launchd-managed hq2d.
        // Preserve cold-start when no incumbent exists (not active, no live socket, no live PID).
        if (managedIncumbentPid !== null || !hasExplicitLaunchdState) {
          await assertSafeToRestartLiveDaemon(managedIncumbentPid);
        }
        if (pendingUpgrade?.serviceConfigChanged) {
          reloadLaunchd();
        } else {
          const kick = runCmd("launchctl", ["kickstart", "-k", target]);
          if (kick.status !== 0) {
            throw new Error(
              `launchctl kickstart failed: ${(kick.stderr || kick.stdout || "").trim() || `exit ${kick.status}`}`,
            );
          }
        }
        const newPid = await waitForSupervisedDaemonReady({
          hq2Home: paths.home,
          previousPid,
          timeoutMs,
          pollIntervalMs,
          probeSocket,
          readPid,
          isPidHq2Daemon: checkIsHq2Daemon,
        });
        clearPendingUpgradeNotice(paths.home);
        await forwardJevEnvToSocket(paths.home, callerEnv);
        console.log(
          `Restarted hq2d via launchd (${newPid ? `pid ${newPid}` : "ready"}; tmux sessions preserved).`,
        );
        return;
      }

      // Definite service-not-found (`!supervisor.loaded`, e.g. launchctl exit 113): bootstrap recovery
      const hasExistingDaemon =
        existsSync(socketPath) ||
        previousPidInfo.alive ||
        previousPidInfo.sandboxBlocked ||
        Boolean(deps?.inspectSupervisor);
      const liveProbe = hasExistingDaemon ? await probeSocket(socketPath, 500) : null;
      const incumbentPid = liveProbe?.healthy
        ? (liveProbe.pid ?? previousPid)
        : previousPidInfo.alive || previousPidInfo.sandboxBlocked
          ? previousPid
          : null;
      if (incumbentPid !== null) {
        await runVerifiedHandover({
          manager: "launchd",
          serviceFilePath: plistPath,
          incumbentPid,
          sandboxBlocked: Boolean(liveProbe?.sandboxBlocked || previousPidInfo.sandboxBlocked),
          uid,
          startManagedService: bootstrapLaunchd,
        });
        return;
      }

      bootstrapLaunchd();
      const newPid = await waitForSupervisedDaemonReady({
        hq2Home: paths.home,
        previousPid,
        timeoutMs,
        pollIntervalMs,
        probeSocket,
        readPid,
        isPidHq2Daemon: checkIsHq2Daemon,
      });
      clearPendingUpgradeNotice(paths.home);
      await forwardJevEnvToSocket(paths.home, callerEnv);
      console.log(
        `Restarted hq2d via launchd (${newPid ? `pid ${newPid}` : "ready"}; tmux sessions preserved).`,
      );
      return;
    }
  } else if (platform === "linux") {
    const unitPath = join(userHome, ".config", "systemd", "user", "hq2d.service");
    const supervisor = deps?.inspectSupervisor
      ? await deps.inspectSupervisor()
      : await inspectEndpointSupervisor({
          hq2Home: paths.home,
          socketPath,
          platform: "linux",
          homeDir: userHome,
          execFile: execViaRunCmd,
          exists: checkExists,
          readFile: readContent,
        });

    if (supervisor.kind === "manager_query_failed") {
      throw new Error(
        `Cannot restart systemd-managed hq2d (${supervisor.serviceFilePath}): could not check systemd service ownership (${supervisor.error}); left incumbent untouched — retry \`hq2 restart\` once systemd is responsive.`,
      );
    }

    if (supervisor.kind === "managed") {
      let serviceActive = supervisor.active;
      let serviceEnabled = supervisor.enabled;
      let servicePid: number | null = supervisor.pid;
      let usedLegacyStatusFallback = false;

      // Compatibility for minimal unit-test mocks that return empty stdout for `systemctl show`
      if (supervisor.state === "unknown" && !supervisor.loaded && !supervisor.enabled) {
        usedLegacyStatusFallback = true;
        const activeCheck = runCmd("systemctl", ["--user", "is-active", "hq2d.service"]);
        const activeOutput = `${activeCheck.stdout ?? ""}\n${activeCheck.stderr ?? ""}`;
        if (
          activeCheck.status !== 0 &&
          /failed to connect to bus|system has not been booted|no medium found|transport endpoint/i.test(
            activeOutput,
          )
        ) {
          throw new Error(
            `Cannot restart systemd-managed hq2d (${unitPath}): could not check systemd service ownership (${activeOutput.trim()}); left incumbent untouched — retry \`hq2 restart\` once systemd is responsive.`,
          );
        }
        serviceActive = activeCheck.status === 0;
        if (!serviceActive) {
          const enabledCheck = runCmd("systemctl", ["--user", "is-enabled", "hq2d.service"]);
          serviceEnabled = enabledCheck.status === 0;
        }
      }

      if (serviceActive || serviceEnabled) {
        const startOrRestartSystemd = (verb: "start" | "restart") => {
          if (pendingUpgrade?.serviceConfigChanged) {
            const reload = runCmd("systemctl", ["--user", "daemon-reload"]);
            if (reload.status !== 0) {
              throw new Error(
                `systemctl daemon-reload failed: ${(reload.stderr || reload.stdout || "").trim() || `exit ${reload.status}`}`,
              );
            }
          }
          const res = runCmd("systemctl", ["--user", verb, "hq2d.service"]);
          if (res.status !== 0) {
            throw new Error(
              `systemctl ${verb} failed: ${(res.stderr || res.stdout || "").trim() || `exit ${res.status}`}`,
            );
          }
        };

        // A104@1 #2: Compare supervisor MainPID against live socket handshake PID BEFORE choosing
        // unit restart vs. verified handover (detects BOTH inactive unit AND active unit with different MainPID!).
        const hasExistingDaemon =
          existsSync(socketPath) ||
          previousPidInfo.alive ||
          previousPidInfo.sandboxBlocked ||
          Boolean(deps?.inspectSupervisor);
        let unmanagedIncumbentPid: number | null = null;
        let managedIncumbentPid: number | null = serviceActive ? servicePid : null;
        let incumbentSandboxBlocked = previousPidInfo.sandboxBlocked;
        if (hasExistingDaemon) {
          const liveProbe = await probeSocket(socketPath, 500);
          incumbentSandboxBlocked = Boolean(liveProbe?.sandboxBlocked || previousPidInfo.sandboxBlocked);
          const candidatePid = liveProbe?.healthy
            ? (liveProbe.pid ?? previousPid)
            : previousPidInfo.alive || previousPidInfo.sandboxBlocked
              ? previousPid
              : null;
          const pidDisagreesWithManager =
            !serviceActive ||
            (servicePid !== null && candidatePid !== servicePid) ||
            (serviceActive && !usedLegacyStatusFallback && supervisor.loaded && servicePid === null);
          if (candidatePid !== null && pidDisagreesWithManager) {
            unmanagedIncumbentPid = candidatePid;
          } else if (candidatePid !== null) {
            managedIncumbentPid = candidatePid;
          }
        }

        if (unmanagedIncumbentPid !== null) {
          await runVerifiedHandover({
            manager: "systemd",
            serviceFilePath: unitPath,
            incumbentPid: unmanagedIncumbentPid,
            sandboxBlocked: incumbentSandboxBlocked,
            startManagedService: () => startOrRestartSystemd(serviceActive ? "restart" : "start"),
          });
          return;
        }

        // Batch H N1a + A105@2 #3: never restart a busy (or unverifiable) systemd-managed hq2d.
        // Preserve cold-start when no incumbent exists (unit inactive, no live socket, no live PID).
        if (managedIncumbentPid !== null || serviceActive) {
          await assertSafeToRestartLiveDaemon(managedIncumbentPid);
        }
        startOrRestartSystemd("restart");
        const newPid = await waitForSupervisedDaemonReady({
          hq2Home: paths.home,
          previousPid,
          timeoutMs,
          pollIntervalMs,
          probeSocket,
          readPid,
          isPidHq2Daemon: checkIsHq2Daemon,
        });
        if (newPid !== null && !usedLegacyStatusFallback) {
          try {
            const postSup = deps?.inspectSupervisor
              ? await deps.inspectSupervisor()
              : await inspectEndpointSupervisor({
                  hq2Home: paths.home,
                  socketPath,
                  platform: "linux",
                  homeDir: userHome,
                  execFile: execViaRunCmd,
                  exists: checkExists,
                  readFile: readContent,
                });
            if (postSup.kind === "managed" && postSup.active && postSup.pid === newPid) {
              backfillManagedBootMarkerIfNeeded({
                hq2Home: paths.home,
                manager: "systemd",
                serviceFilePath: unitPath,
              });
            }
          } catch {
            // best-effort marker backfill
          }
        }
        clearPendingUpgradeNotice(paths.home);
        await forwardJevEnvToSocket(paths.home, callerEnv);
        console.log(
          `Restarted hq2d via systemd (${newPid ? `pid ${newPid}` : "ready"}; tmux sessions preserved).`,
        );
        return;
      }
    }
  }

  const existing = readPid(paths.pidPath);
  if (existing.pid && (existing.alive || existing.sandboxBlocked)) {
    const kind = classifyPid(existing.pid);
    if (kind === "not_hq2d" || kind === "dead") {
      // Stale PID recycled by an unrelated process: unlink stale PID file, NEVER signal it!
      try {
        if (existsSync(paths.pidPath)) unlinkSync(paths.pidPath);
      } catch {
        // ignore
      }
    } else if (kind === "unknown") {
      // Conservative failed-ps handling: NEVER unlink hq2d.pid and NEVER signal an unverified PID!
      throw new Error(
        `Refusing to signal unverified pid ${existing.pid} from ${paths.pidPath} (process inspection via ps failed); hq2d.pid preserved.`,
      );
    } else if (existing.sandboxBlocked) {
      throw new Error(
        `Refusing to restart live unsandboxed hq2d (pid ${existing.pid}) from inside a sandbox.`,
      );
    } else if (existing.alive) {
      // Batch H N1a + A105@2 #3: never SIGTERM a busy (or unverifiable) unmanaged hq2d.
      await assertSafeToRestartLiveDaemon(existing.pid);
      const sendSignal =
        deps?.signalPid ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
      const pidStillAlive = deps?.isPidAlive;
      let exited = false;
      try {
        sendSignal(existing.pid, "SIGTERM");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ESRCH") {
          exited = true;
        } else {
          throw new Error(
            `Unable to signal incumbent hq2d (pid ${existing.pid}: ${code ?? "error"}); incumbent remains in control.`,
          );
        }
      }
      if (!exited) {
        const deadline = Date.now() + unmanagedExitTimeoutMs;
        while (true) {
          if (pidStillAlive) {
            if (!pidStillAlive(existing.pid)) {
              exited = true;
              break;
            }
          } else {
            try {
              process.kill(existing.pid, 0);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === "ESRCH") {
                exited = true;
              }
              break;
            }
          }
          if (Date.now() >= deadline) {
            break;
          }
          await new Promise((r) =>
            setTimeout(r, Math.min(25, Math.max(1, deadline - Date.now()))),
          );
        }
      }
      if (!exited) {
        throw new Error(
          `Incumbent hq2d (pid ${existing.pid}) did not exit within ${unmanagedExitTimeoutMs}ms; incumbent remains in control.`,
        );
      }
    }
  }

  const newPid = await waitUnmanaged(paths.home, timeoutMs);
  await forwardJevEnvToSocket(paths.home, callerEnv);
  console.log(
    `Restarted hq2d (${newPid ? `pid ${newPid}` : "ready"}; tmux sessions preserved).`,
  );
}

export async function diagnoseDoctorConnectFailure(
  err: unknown,
  options?: Parameters<typeof formatDaemonConnectFailureDiagnosis>[1] & {
    uid?: number | null;
    execFile?: SupervisorExecFile;
  },
): Promise<string | null> {
  const { uid, execFile, ...rest } = options ?? {};
  let macPreLoginUid = rest.macPreLoginUid;
  if (macPreLoginUid === undefined && formatDaemonConnectFailureDiagnosis(err, rest) !== null) {
    macPreLoginUid = await detectMacPreLoginGuiDomain({
      platform: rest.platform,
      ...(uid !== undefined ? { uid } : {}),
      ...(execFile ? { execFile } : {}),
    });
  }
  return formatDaemonConnectFailureDiagnosis(err, { ...rest, macPreLoginUid });
}

export function formatDaemonConnectFailureDiagnosis(
  err: unknown,
  options?: {
    hq2Home?: string;
    inspectPid?: typeof inspectExistingDaemonPid;
    classifyPid?: (pid: number) => PidDaemonClassification;
    platform?: NodeJS.Platform;
    /** macOS: uid whose launchd GUI domain is absent (nobody logged in yet); swaps restart hints for a login hint. */
    macPreLoginUid?: number | null;
  },
): string | null {
  const errMsg = err instanceof Error ? err.message : String(err);
  const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
  const isSocketConnectError =
    errCode === "ECONNREFUSED" ||
    errCode === "ENOENT" ||
    /ECONNREFUSED|ENOENT|Failed to connect|could not connect|socket/i.test(errMsg);
  if (!isSocketConnectError) return null;

  const paths = getHq2Paths(options?.hq2Home);
  const inspectPid = options?.inspectPid ?? inspectExistingDaemonPid;
  const pidInfo = inspectPid(paths.pidPath);
  const preLoginUid =
    typeof options?.macPreLoginUid === "number" ? options.macPreLoginUid : null;
  if (preLoginUid !== null && !pidInfo.sandboxBlocked) {
    const preLoginKind =
      pidInfo.pid !== null && pidInfo.alive
        ? (options?.classifyPid ?? ((pid: number) => classifyPidAsHq2Daemon(pid)))(pidInfo.pid)
        : "dead";
    if (preLoginKind === "dead" || preLoginKind === "not_hq2d") {
      const staleNote = existsSync(paths.pidPath) ? ` (stale ${paths.pidPath} can be removed)` : "";
      return `hq2d is not running at ${paths.socketPath}: ${formatMacPreLoginHint(preLoginUid)}${staleNote}.`;
    }
  }
  if (pidInfo.pid === null && !existsSync(paths.pidPath)) {
    return `hq2d is not running at ${paths.socketPath}. Run hq2 or hq2 restart to start it.`;
  }

  if (pidInfo.sandboxBlocked) {
    const pidLabel = pidInfo.pid ? ` (pid ${pidInfo.pid})` : "";
    return `Unable to connect to hq2d${pidLabel} at ${paths.socketPath}: access blocked by command sandbox. Re-run outside the sandbox.`;
  }

  if (pidInfo.pid === null) {
    return `Could not connect to hq2d at ${paths.socketPath}: ${paths.pidPath} exists but contains no valid PID. Remove ${paths.pidPath} and run \`hq2 restart\` (or \`hq2 daemon\`).`;
  }

  if (!pidInfo.alive) {
    return `Could not connect to hq2d at ${paths.socketPath}: ${paths.pidPath} references a dead process (pid ${pidInfo.pid}). Remove stale ${paths.pidPath} and run \`hq2 restart\` (or \`hq2 daemon\`).`;
  }

  const classify = options?.classifyPid ?? ((pid: number) => classifyPidAsHq2Daemon(pid));
  const kind = classify(pidInfo.pid);
  if (kind === "not_hq2d") {
    return `Could not connect to hq2d at ${paths.socketPath}: ${paths.pidPath} contains a stale/recycled PID (${pidInfo.pid}) belonging to another process (not hq2d). Remove ${paths.pidPath} and run \`hq2 restart\` (or \`hq2 daemon\`).`;
  }
  if (kind === "unknown") {
    const platform = options?.platform ?? process.platform;
    const inspectHint =
      platform === "linux"
        ? "unable to inspect via /proc/<pid>/cmdline or ps — is /proc mounted or procps/ps installed?"
        : "unable to inspect process via ps";
    return `Could not connect to hq2d at ${paths.socketPath}: ${paths.pidPath} contains an unverified live PID (${pidInfo.pid}; ${inspectHint}). Verify whether pid ${pidInfo.pid} is hq2d; if it is stale, remove ${paths.pidPath} and run \`hq2 restart\`.`;
  }
  if (kind === "dead") {
    return `Could not connect to hq2d at ${paths.socketPath}: ${paths.pidPath} references a dead process (pid ${pidInfo.pid}). Remove stale ${paths.pidPath} and run \`hq2 restart\`.`;
  }
  return `Could not connect to hq2d at ${paths.socketPath}, although pid ${pidInfo.pid} in ${paths.pidPath} appears to be hq2d. It may still be starting up or unresponsive — check ${paths.logPath} or run \`hq2 restart\`.`;
}

export function enrichDiagnosticsWithBuildInfo(
  diag: Record<string, unknown>,
  cliBuildId: string = HQ2_BUILD_ID,
): Record<string, unknown> {
  const daemonBuildId =
    typeof diag.daemonBuildId === "string" && diag.daemonBuildId.trim().length > 0
      ? diag.daemonBuildId.trim()
      : null;
  diag.daemonBuildId = daemonBuildId;
  diag.cliBuildId = cliBuildId;
  diag.buildMismatch = Boolean(cliBuildId !== "dev" && daemonBuildId !== cliBuildId);
  return diag;
}

export function enrichDiagnosticsWithServiceManager(
  diag: Record<string, unknown>,
  supervisor: EndpointSupervisorInspection,
  options?: { socketPid?: number | null; hq2Home?: string },
): Record<string, unknown> {
  const socketPid =
    typeof options?.socketPid === "number" && Number.isFinite(options.socketPid)
      ? options.socketPid
      : typeof diag.daemonPid === "number" && Number.isFinite(diag.daemonPid)
        ? diag.daemonPid
        : null;

  if (supervisor.kind === "managed") {
    const stateLabel = supervisor.subState
      ? `${supervisor.state} (${supervisor.subState})`
      : supervisor.state;
    const mismatch =
      socketPid !== null &&
      (!supervisor.active || supervisor.pid === null || supervisor.pid !== socketPid);
    diag.serviceManager = supervisor.manager;
    diag.serviceManagerService = supervisor.serviceId;
    diag.serviceManagerFilePath = supervisor.serviceFilePath;
    diag.serviceManagerState = stateLabel;
    diag.serviceManagerPid = supervisor.pid;
    diag.serviceManagerMismatch = mismatch;
    if (
      !mismatch &&
      supervisor.active &&
      supervisor.pid !== null &&
      socketPid !== null &&
      supervisor.pid === socketPid &&
      options?.hq2Home
    ) {
      backfillManagedBootMarkerIfNeeded({
        hq2Home: options.hq2Home,
        manager: supervisor.manager,
        serviceFilePath: supervisor.serviceFilePath,
      });
    }
    return diag;
  }

  if (supervisor.kind === "manager_query_failed") {
    const isStaleOnDemandUnit =
      supervisor.manager === "systemd" &&
      supervisor.unitEnabledOnDisk !== true &&
      (supervisor.bootMarker?.mode === "on_demand" ||
        (supervisor.bootMarker?.mode !== "managed" &&
          (supervisor.systemdBooted === false ||
            (supervisor.errorCode === "ENOENT" && supervisor.systemdBooted !== true))));
    diag.serviceManager = supervisor.manager;
    diag.serviceManagerService = supervisor.serviceId;
    diag.serviceManagerFilePath = supervisor.serviceFilePath;
    diag.serviceManagerState = isStaleOnDemandUnit ? "stale_unit" : "query_failed";
    diag.serviceManagerPid = null;
    diag.serviceManagerError = supervisor.error;
    diag.serviceManagerMismatch = !isStaleOnDemandUnit;
    if (isStaleOnDemandUnit) {
      diag.serviceManagerStaleUnitWarning = `Unactivated ${supervisor.manager} unit file found at ${supervisor.serviceFilePath}, but ${supervisor.manager} is unavailable (${supervisor.error}); remove the stale unit file or run \`hq2 uninstall\`.`;
    }
    return diag;
  }

  diag.serviceManager = null;
  diag.serviceManagerState = supervisor.reason === "on_demand" ? "on_demand" : "unmanaged";
  diag.serviceManagerPid = null;
  diag.serviceManagerMismatch = false;
  return diag;
}

export function printDiagnosticsSummary(diag: Record<string, unknown>): void {
  const logs = (diag.logs ?? {}) as Record<string, string>;
  const board = (diag.board ?? {}) as { configured?: boolean; target?: string };
  const harnesses = (diag.harnesses ?? []) as Array<{ id: string; available: boolean; version?: string | null }>;
  const sessions = (diag.sessionsSummary ?? []) as Array<{
    name: string;
    harness: string;
    status: string;
    runtimeMode: string;
  }>;
  const linuxLinger = diag.linuxLinger as
    | { username?: string; enabled?: boolean; source?: string }
    | undefined;
  const daemonErrs = (diag.recentDaemonErrors ?? []) as string[];
  const tuiErrs = (diag.recentTuiErrors ?? []) as string[];
  const daemonBuildId =
    typeof diag.daemonBuildId === "string" && diag.daemonBuildId.trim().length > 0
      ? diag.daemonBuildId.trim()
      : null;
  const cliBuildId =
    typeof diag.cliBuildId === "string" && diag.cliBuildId.trim().length > 0
      ? diag.cliBuildId.trim()
      : HQ2_BUILD_ID;
  const buildMismatch =
    typeof diag.buildMismatch === "boolean"
      ? diag.buildMismatch
      : Boolean(cliBuildId !== "dev" && daemonBuildId !== cliBuildId);
  const serviceManager =
    typeof diag.serviceManager === "string" && diag.serviceManager.trim().length > 0
      ? diag.serviceManager.trim()
      : null;
  const serviceManagerState =
    typeof diag.serviceManagerState === "string" ? diag.serviceManagerState.trim() : "";
  const serviceManagerPid =
    typeof diag.serviceManagerPid === "number" && Number.isFinite(diag.serviceManagerPid)
      ? diag.serviceManagerPid
      : null;
  const serviceManagerMismatch = diag.serviceManagerMismatch === true;
  const serviceManagerError =
    typeof diag.serviceManagerError === "string" ? diag.serviceManagerError.trim() : "";
  const socketPid =
    typeof diag.daemonPid === "number" && Number.isFinite(diag.daemonPid) ? diag.daemonPid : null;

  console.log(`hq2 Diagnostics (hq2d pid=${String(diag.daemonPid ?? "?")} · host=${String(diag.hostAlias ?? "local")})`);
  console.log(`  Daemon build: ${daemonBuildId ?? "unknown"}`);
  console.log(`  CLI build: ${cliBuildId}`);
  if (buildMismatch) {
    console.log("  Build mismatch — if you just upgraded, run `hq2 restart` when agents are idle.");
  }
  if (serviceManager) {
    console.log(
      `  service:     ${serviceManager} (${serviceManagerState || "unknown"}${serviceManagerPid !== null ? `, pid ${serviceManagerPid}` : ""})`,
    );
    const staleUnitWarning =
      typeof diag.serviceManagerStaleUnitWarning === "string"
        ? diag.serviceManagerStaleUnitWarning.trim()
        : "";
    if (staleUnitWarning) {
      console.log(`  WARNING:     ${staleUnitWarning}`);
    } else if (serviceManagerState === "query_failed") {
      console.log(
        `  WARNING:     Could not query ${serviceManager} (${serviceManagerError || "query failed"}); live socket pid=${socketPid ?? "?"}.`,
      );
    } else if (serviceManagerMismatch) {
      const svcDetail =
        serviceManagerPid !== null
          ? `${serviceManagerState || "active"} (pid ${serviceManagerPid})`
          : `${serviceManagerState || "inactive"} (no service pid)`;
      console.log(
        `  WARNING:     hq2d is running outside its service manager (${serviceManager}): socket pid=${socketPid ?? "?"}, service=${svcDetail}. Run \`hq2 restart\` when agents are idle to hand over to ${serviceManager}.`,
      );
    }
  }
  console.log(`  home:        ${String(diag.hq2Home ?? "")}`);
  console.log(`  socket:      ${String(diag.socketPath ?? "")}`);
  console.log(
    `  ide2:        ${String(diag.resolvedIde2 ?? "(unavailable — built-in viewer)")}${diag.ide2Source ? ` (${String(diag.ide2Source)})` : ""}`,
  );
  console.log(`  sourceRepo:  ${String(diag.sourceRepoPath ?? "(not detected)")}`);
  console.log(`  daemonLog:   ${logs.daemonLogPath ?? ""}`);
  console.log(`  tuiLog:      ${logs.tuiLogPath ?? ""}`);
  console.log(`  state:       ${logs.statePath ?? ""}`);
  console.log(`  streams:     ${logs.streamsDir ?? ""}`);
  console.log(`  board:       ${board.configured ? (board.target ?? "configured") : "unconfigured"}`);
  console.log(
    `  harnesses:   ${harnesses.map((h) => `${h.id}:${h.available ? h.version || "ok" : "missing"}`).join(" · ")}`,
  );
  if (linuxLinger && typeof linuxLinger.enabled === "boolean") {
    const user = linuxLinger.username || "current-user";
    console.log(
      linuxLinger.enabled
        ? `  linger:      enabled (${user})`
        : `  linger:      disabled (${user}) — ${formatLinuxLingerWarning(user)}`,
    );
  }
  console.log(`  fleet:       ${String(diag.teamsCount ?? 0)} teams · ${sessions.length} sessions`);
  for (const s of sessions) {
    console.log(`    - ${s.name} (${s.harness}/${s.runtimeMode}) — ${s.status}`);
  }
  if (daemonErrs.length > 0) {
    console.log(`  recent hq2d errors (${daemonErrs.length}):`);
    for (const line of daemonErrs) console.log(`    ${line}`);
  }
  if (tuiErrs.length > 0) {
    console.log(`  recent tui errors (${tuiErrs.length}):`);
    for (const line of tuiErrs) console.log(`    ${line}`);
  }
}

function printHelp(): void {
  console.log(`hq2 — Terminal-native headquarters for coding agents & multi-agent teams

Usage:
  hq2                                                  Open the interactive pure-black TUI
  hq2 new [prompt] [--harness claude] [--host mini]    Launch a standalone agent session
  hq2 import [session-id] [--harness claude] [--fork]  Discover or import an existing session
  hq2 team create|start <name> [--template <tpl>]      Create a team (cooperation model + optional --context)
  hq2 team mode <team> [<model> | none]                View or switch a team's cooperation model anytime
  hq2 team context <team> ["<text>" | --edit | --file] View or update a team's shared domain context
  hq2 team add <team> [name] [--role <r>] [--harness]  Add (or import) a teammate mid-flight
  hq2 assistant status | set-harness <h> | send | reset Manage the built-in hq2 Assistant
  hq2 bug-report --title "..." [--summary "..."]       Draft a redacted GitHub bug report for human review
  hq2 diag | doctor [--json]                           Full daemon, harness, Board, and log health summary
  hq2 config [show | ide2-bin [<path> | --clear]]      Inspect or update operator-owned viewer preference (~/.config/hq2/viewer.json)
  hq2 config viewer-surface [viewer | browser]         Open review pages in the hq2 viewer window (macOS) or the browser
  hq2 analytics report|status|on|off|clear [--days N]  Inspect or manage local-only privacy-strict analytics
  hq2 activity-log [--days N] [--json]                 Which Activity rows appeared, what cleared them, how long
  hq2 quota [status [--json] | clear <harness>]        Inspect or clear harness quota limits & auto-resume timers
  hq2 attach <agent-or-team/agent> [--wait | --force]  Step into an agent's native PTY (guards busy stream turns)
  hq2 move <agent> --standalone | --team <team>        Move an agent between teams or to standalone
  hq2 teleport <agent|team> <host> [options]           Teleport an agent or team across local/SSH hosts
  hq2 ls [--json]                                      List teams, sessions, profiles, and statuses
  hq2 whoami [--json]                                  Show calling agent's hq2 identity & profile
  hq2 peers [--json]                                   Show complete org chart (teams & standalone)
  hq2 send <target> "<message>" [--thread <id>]        Send a channel thread reply to a teammate or peer
  hq2 broadcast "<message>" [--team <name>]            Broadcast message to team channel & members
  hq2 peek <target> [--lines 40]                       Read-only tail of a peer's recent output
  hq2 decision "<question>" [--context "..."]          Escalate an open decision to #decisions
  hq2 spawn "<brief>" [--title] [--model] [--effort]   Hand work to a temporary helper in its own worktree (agents only)
  hq2 spawn list | send <id> "<more>" | done <id> | stop <id>  Manage your helpers (default 10; done frees a place)
  hq2 notify request [--reason "..."]                  Pre-authorize this agent once in the TUI for future alerts
  hq2 notify "<message>" [--title] [--priority]        Send a push notification to the human (once authorized)
  hq2 notify setup | status | allow | revoke | test    Configure ntfy alerts & per-agent notification access
  hq2 install-skill [--dir <path>] [--claude]          Install built-in hq2 + plugin agent skills
  hq2 stop | start | rm <target>                       Manage session or team lifecycle
  hq2 host add <alias> <user@host> | ls | doctor | rm  Manage remote SSH hosts
  hq2 board status | login | setup [--scope --name]    Authenticate & connect Vercel Board
  hq2 board read <id|ch> [--tail N] | post | reply     Fast daemon-backed Board read, post, and reply
  hq2 board channels                                   List Vercel Board channels
  hq2 prompt show <agent> [--raw | --json]             Inspect an agent's exact rendered system prompt
  hq2 prompt edit | reset [--repo | --user]            Edit or reset the unified agent system prompt
  hq2 template ls | edit | init | reset <name>         Manage team templates & system prompts
  hq2 plugin install <spec> [--link] [--yes]           Install GitHub/local plugin (40-char SHA)
  hq2 plugin init | list | update | disable | remove   Manage plugins
  hq2 slack setup | status | link | personas | test    Connect Slack channels, teammate identities & phone approvals
  hq2 x <subcommand> [args...]                         Run plugin-contributed agent CLI command
  hq2 logs [--tui | --stream <id>] [--grep <p>] [-n N] Show or filter hq2d, TUI, or session stream logs
  hq2 daemon [--replace] [--stdio] [--ide2-bin <path>] Run the hq2d supervisor daemon
  hq2 restart                                          Restart hq2d safely while preserving tmux sessions
  hq2 down                                             Stop local sessions and shut down hq2d
  hq2 uninstall [--purge] [--yes]                      Stop hq2d, remove boot service, symlink & skills (keeps ~/.hq2 unless --purge)`);
}

async function handleConfig(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const flags = parseFlags(
    sub === "show" ||
      sub === "ide2-bin" ||
      sub === "viewer-surface" ||
      sub === "pair-human" ||
      sub === "slack-channels" ||
      sub === "plugin-approvals"
      ? rest
      : args,
  );
  const paths = getHq2Paths();

  if (flags.has("help") || args.includes("-h")) {
    console.log(
      [
        "hq2 config — inspect settings, paired human identities, Slack channels, plugin approvals, or viewer preference",
        "",
        "Usage:",
        "  hq2 config [show] [--json]                             Show config, paired humans, Slack channels, plugin approvals, and viewer settings",
        "  hq2 config pair-human list [--json]                    List paired external human actor IDs, handles, and trusted sync principals",
        "  hq2 config pair-human add <id-or-handle> [--principal <prj_...>]",
        "                                                         Pair an external human actor ID (e.g. slack:user:U...) or handle",
        "  hq2 config pair-human remove <id-or-handle>            Unpair an external human actor ID or handle",
        "  hq2 config pair-human principal <add|remove|list> [principal]",
        "                                                         Manage trusted external sync principals (e.g. prj_...)",
        "  hq2 config slack-channels <add|remove|list> [channel]  Manage Board channels mirrored to Slack (enables single-doc artifact attachments)",
        "  hq2 config plugin-approvals <on|off|status> [--teams <id1,id2> | --all-teams]",
        "                                                         Toggle single-action plugin approvals live (never answers pending prompts)",
        "  hq2 config ide2-bin                                    Show active ide2 viewer path (override or saved preference)",
        "  hq2 config ide2-bin <path>                             Save ide2 path to operator preference file (outside ~/.hq2; restart hq2d to apply)",
        "  hq2 config ide2-bin --clear                            Clear saved ide2 path from operator preference file",
        "  hq2 config viewer-surface                              Show where review pages open (viewer or browser)",
        "  hq2 config viewer-surface viewer                       Open review pages in the hq2 viewer window beside the terminal (macOS)",
        "  hq2 config viewer-surface browser                      Open review pages in the default browser",
        "  hq2 config viewer-surface --clear                      Remove the saved choice (default: viewer on macOS, browser elsewhere)",
      ].join("\n"),
    );
    return;
  }

  if (!sub || sub === "show") {
    const cfg = loadHq2Config({ hq2Home: paths.home });
    const inPreview = isPreviewHq2Home(paths.home);
    const prefInfo = inPreview
      ? { prefPath: getOperatorViewerPrefPath(), ide2Bin: undefined }
      : readOperatorViewerIde2Bin({ hq2Home: paths.home });
    const envIde2Bin = process.env.HQ2_IDE2_BIN?.trim() || null;
    const { bin: resolved, source: localSource } = resolveIde2BinaryWithSource({
      preferenceBin: prefInfo.ide2Bin,
    });

    const inAgentSession = Boolean(
      process.env.HQ2_SESSION_ID?.trim() || process.env.HQ2_BOARD_PROFILE?.trim(),
    );
    const ide2Compatible: boolean | "unknown" | null = resolved
      ? inAgentSession
        ? "unknown"
        : probeIde2SupportsReview(resolved)
      : null;

    // Also query live daemon diagnostics when running so operator sees the active service's viewer & override
    let liveDaemonIde2: string | null = null;
    let liveDaemonIde2Source: string | null = null;
    if (existsSync(paths.socketPath)) {
      const client = new Hq2Client({ hq2Home: paths.home, autoStart: false });
      try {
        const diag = await client.call<Record<string, unknown>>("daemon.diag");
        if (typeof diag.resolvedIde2 === "string" || diag.resolvedIde2 === null) {
          liveDaemonIde2 = (diag.resolvedIde2 as string | null) ?? null;
        }
        if (typeof diag.ide2Source === "string") {
          liveDaemonIde2Source = diag.ide2Source;
        }
      } catch {
        // Daemon offline or older daemon without resolvedIde2
      } finally {
        client.close();
      }
    }

    const resolvedCmd = resolved ? [resolved.command, ...resolved.prefixArgs].join(" ") : null;
    const surfaceInfo = readOperatorViewerSurface({ hq2Home: paths.home });
    const summary = {
      configPath: paths.configPath,
      viewerPrefPath: inPreview ? null : prefInfo.prefPath,
      preferenceIde2Bin: prefInfo.ide2Bin ?? null,
      envIde2Bin,
      ide2Bin: envIde2Bin ?? prefInfo.ide2Bin ?? null,
      ide2Source: localSource,
      previewMode: inPreview,
      resolvedIde2: ide2Compatible === false ? null : resolvedCmd,
      ide2Compatible,
      daemonResolvedIde2: liveDaemonIde2,
      daemonIde2Source: liveDaemonIde2Source,
      viewerSurface: surfaceInfo.surface,
      viewerSurfaceSource: surfaceInfo.source,
      viewerBinary: process.platform === "darwin" ? getViewerBinPath(paths.home) : null,
      viewerBinaryBuilt: process.platform === "darwin" ? existsSync(getViewerBinPath(paths.home)) : null,
      defaultHarness: cfg.defaultHarness ?? null,
      board: cfg.board ?? null,
      pairedHumanActorIds: cfg.pairedHumanActorIds ?? [],
      pairedHumanHandles: cfg.pairedHumanHandles ?? [],
      trustedSyncPrincipals: cfg.trustedSyncPrincipals ?? [],
      slackSyncedChannels: cfg.slackSyncedChannels ?? [],
      pluginApprovalsEnabled: cfg.pluginApprovalsEnabled !== false,
      pluginApprovalTeamIds: cfg.pluginApprovalTeamIds ?? null,
    };
    if (flags.has("json")) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    console.log(`configPath:     ${summary.configPath}`);
    console.log(
      `viewerPref:     ${inPreview ? "(ignored in Preview mode)" : summary.viewerPrefPath}`,
    );
    console.log(`ide2Bin:        ${summary.ide2Bin ?? "(not set)"} (${localSource})`);
    if (envIde2Bin && prefInfo.ide2Bin && envIde2Bin !== prefInfo.ide2Bin) {
      console.log(`savedPref:      ${prefInfo.ide2Bin} (overridden by HQ2_IDE2_BIN)`);
    }
    console.log(
      `resolvedIde2:   ${
        ide2Compatible === "unknown"
          ? `${resolvedCmd} (compatibility unknown — probe skipped inside agent session)`
          : ide2Compatible === false
            ? "(configured binary does not support `serve --review-hq2` — using built-in viewer)"
            : (resolvedCmd ?? "(unavailable — using built-in viewer)")
      }`,
    );
    if (liveDaemonIde2Source) {
      console.log(
        `daemonIde2:     ${liveDaemonIde2 ?? "(unavailable — built-in viewer)"} (${liveDaemonIde2Source})`,
      );
    }
    console.log(`viewerSurface:  ${surfaceInfo.surface} (${surfaceInfo.source})`);
    if (summary.viewerBinary) {
      console.log(
        `viewerBinary:   ${summary.viewerBinary}${summary.viewerBinaryBuilt ? "" : " (not built yet — built on first open)"}`,
      );
    }
    console.log(`defaultHarness: ${summary.defaultHarness ?? "(auto)"}`);
    console.log(
      `pairedHumans:   ids=[${summary.pairedHumanActorIds.join(", ")}] handles=[${summary.pairedHumanHandles.join(", ")}] principals=[${summary.trustedSyncPrincipals.join(", ")}]`,
    );
    console.log(
      `slackChannels:  ${summary.slackSyncedChannels.length > 0 ? summary.slackSyncedChannels.join(", ") : "(none)"}`,
    );
    console.log(
      `pluginApprovals:${summary.pluginApprovalsEnabled ? " on" : " off"}${
        summary.pluginApprovalTeamIds !== null
          ? ` (teams: ${summary.pluginApprovalTeamIds.length > 0 ? summary.pluginApprovalTeamIds.join(", ") : "none"})`
          : " (all teams)"
      }`,
    );
    return;
  }

  if (sub === "pair-human") {
    const action = flags.positionals[0]?.trim().toLowerCase() || "list";

    if (action === "principal") {
      const pAction = flags.positionals[1]?.trim().toLowerCase() || "list";
      const pValue = flags.positionals[2]?.trim();
      if (pAction === "list") {
        const cfg = loadHq2Config({ hq2Home: paths.home });
        const principals = cfg.trustedSyncPrincipals ?? [];
        if (flags.has("json")) {
          console.log(JSON.stringify({ trustedSyncPrincipals: principals }, null, 2));
          return;
        }
        console.log(`principals: ${principals.length > 0 ? principals.join(", ") : "(none)"}`);
        return;
      }
      if (pAction !== "add" && pAction !== "remove") {
        throw new Error("Usage: hq2 config pair-human principal <add|remove|list> [principal]");
      }
      if (!pValue) {
        throw new Error(`Usage: hq2 config pair-human principal ${pAction} <principal>`);
      }
      assertNotBlockedInAgentSession("config pair-human");
      const rpcParams =
        pAction === "add" ? { addPrincipals: [pValue] } : { removePrincipals: [pValue] };
      let updatedLive = false;
      if (existsSync(paths.socketPath)) {
        const client = new Hq2Client({ hq2Home: paths.home, autoStart: false });
        try {
          await client.call("config.setPairedHumans", rpcParams);
          updatedLive = true;
        } catch {
          // fall back to direct global config write
        } finally {
          client.close();
        }
      }
      if (!updatedLive) {
        const existingGlobal = readGlobalConfigStrict(paths.home);
        let principals = [...(existingGlobal.trustedSyncPrincipals ?? [])];
        if (pAction === "add") {
          if (!principals.some((x) => x.toLowerCase() === pValue.toLowerCase())) {
            principals.push(pValue);
          }
        } else {
          principals = principals.filter((x) => x.toLowerCase() !== pValue.toLowerCase());
        }
        const nextCfg = { ...existingGlobal };
        if (principals.length > 0) nextCfg.trustedSyncPrincipals = principals;
        else delete nextCfg.trustedSyncPrincipals;
        saveGlobalHq2Config(nextCfg, paths.home);
      }
      const updated = loadHq2Config({ hq2Home: paths.home });
      if (flags.has("json")) {
        console.log(
          JSON.stringify({ trustedSyncPrincipals: updated.trustedSyncPrincipals ?? [] }, null, 2),
        );
        return;
      }
      console.log(
        pAction === "add"
          ? `Added trusted sync principal: ${pValue}`
          : `Removed trusted sync principal: ${pValue}`,
      );
      return;
    }

    const value = flags.positionals[1]?.trim();

    if (action === "list") {
      const cfg = loadHq2Config({ hq2Home: paths.home });
      const actorIds = cfg.pairedHumanActorIds ?? [];
      const handles = cfg.pairedHumanHandles ?? [];
      const principals = cfg.trustedSyncPrincipals ?? [];
      if (flags.has("json")) {
        console.log(
          JSON.stringify(
            {
              pairedHumanActorIds: actorIds,
              pairedHumanHandles: handles,
              ...(principals.length > 0 ? { trustedSyncPrincipals: principals } : {}),
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`actorIds:   ${actorIds.length > 0 ? actorIds.join(", ") : "(none)"}`);
      console.log(`handles:    ${handles.length > 0 ? handles.join(", ") : "(none)"}`);
      console.log(`principals: ${principals.length > 0 ? principals.join(", ") : "(none)"}`);
      return;
    }

    if (action !== "add" && action !== "remove") {
      throw new Error(
        "Usage: hq2 config pair-human <add|remove|list|principal> [id-or-handle] [--principal <prj_...>]",
      );
    }
    if (!value) {
      throw new Error(`Usage: hq2 config pair-human ${action} <id-or-handle>`);
    }
    assertNotBlockedInAgentSession("config pair-human");

    const cleaned = value.replace(/^@/, "").trim();
    if (!cleaned) {
      throw new Error("Paired human ID or handle cannot be empty.");
    }
    const principalFlag = flags.get("principal")?.trim();
    const scopedActorId = principalFlag ? `${principalFlag}::${cleaned}` : undefined;
    const isActorId =
      Boolean(scopedActorId) ||
      flags.has("id") ||
      (!flags.has("handle") && (cleaned.includes(":") || /^user_[A-Za-z0-9]+$/.test(cleaned)));

    // When `--principal <prj>` is passed, pair/unpair ONLY the exact scoped `"<prj>::<actor>"` entry
    // in `pairedHumanActorIds` without pushing bare `<actor>` or mutating global `trustedSyncPrincipals` (A44@2).
    const rpcParams = scopedActorId
      ? action === "add"
        ? { addActorIds: [scopedActorId] }
        : { removeActorIds: [scopedActorId] }
      : action === "add"
        ? isActorId
          ? { addActorIds: [cleaned] }
          : { addHandles: [cleaned] }
        : { removeActorIds: [cleaned], removeHandles: [cleaned] };

    let updatedLive = false;
    if (existsSync(paths.socketPath)) {
      const client = new Hq2Client({ hq2Home: paths.home, autoStart: false });
      try {
        await client.call("config.setPairedHumans", rpcParams);
        updatedLive = true;
      } catch {
        // Daemon unreachable — fall back to direct global config update
      } finally {
        client.close();
      }
    }

    if (!updatedLive) {
      const existingGlobal = readGlobalConfigStrict(paths.home);
      let actorIds = [...(existingGlobal.pairedHumanActorIds ?? [])];
      let handles = [...(existingGlobal.pairedHumanHandles ?? [])];
      if (scopedActorId) {
        if (action === "add") {
          if (!actorIds.includes(scopedActorId)) actorIds.push(scopedActorId);
        } else {
          const lower = scopedActorId.toLowerCase();
          actorIds = actorIds.filter((x) => x.toLowerCase() !== lower);
        }
      } else if (action === "add") {
        if (isActorId) {
          if (!actorIds.includes(cleaned)) actorIds.push(cleaned);
        } else if (!handles.some((h) => h.toLowerCase() === cleaned.toLowerCase())) {
          handles.push(cleaned);
        }
      } else {
        const lower = cleaned.toLowerCase();
        actorIds = actorIds.filter((x) => x.toLowerCase() !== lower);
        handles = handles.filter((x) => x.toLowerCase() !== lower);
      }
      const nextCfg = { ...existingGlobal };
      if (actorIds.length > 0) nextCfg.pairedHumanActorIds = actorIds;
      else delete nextCfg.pairedHumanActorIds;
      if (handles.length > 0) nextCfg.pairedHumanHandles = handles;
      else delete nextCfg.pairedHumanHandles;
      saveGlobalHq2Config(nextCfg, paths.home);
    }

    const updated = loadHq2Config({ hq2Home: paths.home });
    if (flags.has("json")) {
      console.log(
        JSON.stringify(
          {
            pairedHumanActorIds: updated.pairedHumanActorIds ?? [],
            pairedHumanHandles: updated.pairedHumanHandles ?? [],
            ...(updated.trustedSyncPrincipals?.length
              ? { trustedSyncPrincipals: updated.trustedSyncPrincipals }
              : {}),
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      action === "add"
        ? `Paired human ${isActorId ? "actor ID" : "handle"}: ${scopedActorId ?? cleaned}`
        : `Removed paired human identity: ${scopedActorId ?? cleaned}`,
    );
    return;
  }

  if (sub === "slack-channels") {
    const action = flags.positionals[0]?.trim().toLowerCase() || "list";
    const value = flags.positionals[1]?.trim();

    if (action === "list") {
      const cfg = loadHq2Config({ hq2Home: paths.home });
      const channels = cfg.slackSyncedChannels ?? [];
      if (flags.has("json")) {
        console.log(JSON.stringify({ slackSyncedChannels: channels }, null, 2));
        return;
      }
      console.log(`slackChannels: ${channels.length > 0 ? channels.join(", ") : "(none)"}`);
      return;
    }

    if (action !== "add" && action !== "remove") {
      throw new Error("Usage: hq2 config slack-channels <add|remove|list> [channel]");
    }
    if (!value) {
      throw new Error(`Usage: hq2 config slack-channels ${action} <channel>`);
    }
    assertNotBlockedInAgentSession("config slack-channels");

    const cleaned = normalizeChannel(value);
    if (!cleaned) {
      throw new Error("Channel name cannot be empty.");
    }
    const rpcParams = action === "add" ? { addChannels: [cleaned] } : { removeChannels: [cleaned] };

    let updatedLive = false;
    if (existsSync(paths.socketPath)) {
      const client = new Hq2Client({ hq2Home: paths.home, autoStart: false });
      try {
        await client.call("config.setSlackSyncedChannels", rpcParams);
        updatedLive = true;
      } catch {
        // Daemon unreachable — fall back to direct global config update
      } finally {
        client.close();
      }
    }

    if (!updatedLive) {
      const existingGlobal = readGlobalConfigStrict(paths.home);
      let channels = [...(existingGlobal.slackSyncedChannels ?? [])].map(normalizeChannel).filter(Boolean);
      if (action === "add") {
        if (!channels.some((c) => c.toLowerCase() === cleaned.toLowerCase())) {
          channels.push(cleaned);
        }
      } else {
        channels = channels.filter((c) => c.toLowerCase() !== cleaned.toLowerCase());
      }
      const nextCfg = { ...existingGlobal };
      if (channels.length > 0) nextCfg.slackSyncedChannels = channels;
      else delete nextCfg.slackSyncedChannels;
      saveGlobalHq2Config(nextCfg, paths.home);
    }

    const updated = loadHq2Config({ hq2Home: paths.home });
    if (flags.has("json")) {
      console.log(JSON.stringify({ slackSyncedChannels: updated.slackSyncedChannels ?? [] }, null, 2));
      return;
    }
    console.log(
      action === "add"
        ? `Added Slack-synced channel: ${cleaned}`
        : `Removed Slack-synced channel: ${cleaned}`,
    );
    return;
  }

  if (sub === "plugin-approvals") {
    const action = flags.positionals[0]?.trim().toLowerCase() || "status";
    if (action === "status") {
      const cfg = loadHq2Config({ hq2Home: paths.home });
      const enabled = cfg.pluginApprovalsEnabled !== false;
      const teamIds = cfg.pluginApprovalTeamIds;
      if (flags.has("json")) {
        console.log(
          JSON.stringify({ enabled, ...(teamIds !== undefined ? { teamIds } : {}) }, null, 2),
        );
        return;
      }
      console.log(
        `plugin-approvals: ${enabled ? "on" : "off"}${
          teamIds !== undefined
            ? ` (teams: ${teamIds.length > 0 ? teamIds.join(", ") : "none"})`
            : " (all teams)"
        }`,
      );
      return;
    }

    if (action !== "on" && action !== "off") {
      throw new Error(
        "Usage: hq2 config plugin-approvals <on|off|status> [--teams <id1,id2> | --all-teams]",
      );
    }
    assertNotBlockedInAgentSession("config plugin-approvals");

    const enabled = action === "on";
    let teamIds: string[] | null | undefined = undefined;
    if (flags.has("all-teams")) {
      teamIds = null;
    } else if (flags.has("teams")) {
      const rawTeams = flags.get("teams") ?? "";
      teamIds = [
        ...new Set(
          rawTeams
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
        ),
      ];
    }

    let updatedLive = false;
    if (existsSync(paths.socketPath)) {
      const client = new Hq2Client({ hq2Home: paths.home, autoStart: false });
      try {
        await client.call("config.setPluginApprovals", {
          enabled,
          ...(teamIds !== undefined ? { teamIds } : {}),
        });
        updatedLive = true;
      } catch {
        // Daemon unreachable — fall back to direct global config update
      } finally {
        client.close();
      }
    }

    if (!updatedLive) {
      const existingGlobal = readGlobalConfigStrict(paths.home);
      const nextCfg = { ...existingGlobal, pluginApprovalsEnabled: enabled };
      if (teamIds === null) delete nextCfg.pluginApprovalTeamIds;
      else if (teamIds !== undefined) nextCfg.pluginApprovalTeamIds = teamIds;
      saveGlobalHq2Config(nextCfg, paths.home);
    }

    const updated = loadHq2Config({ hq2Home: paths.home });
    const finalEnabled = updated.pluginApprovalsEnabled !== false;
    const finalTeamIds = updated.pluginApprovalTeamIds;
    if (flags.has("json")) {
      console.log(
        JSON.stringify(
          { enabled: finalEnabled, ...(finalTeamIds !== undefined ? { teamIds: finalTeamIds } : {}) },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      `plugin-approvals: ${finalEnabled ? "on" : "off"}${
        finalTeamIds !== undefined
          ? ` (teams: ${finalTeamIds.length > 0 ? finalTeamIds.join(", ") : "none"})`
          : " (all teams)"
      }`,
    );
    return;
  }

  if (sub === "viewer-surface") {
    const rawValue = flags.positionals[0]?.trim();
    const shouldClear = flags.has("clear") || flags.has("unset");
    if (!rawValue && !shouldClear) {
      const info = readOperatorViewerSurface({ hq2Home: paths.home });
      console.log(`${info.surface} (${info.source})`);
      return;
    }
    const next = shouldClear ? null : parseViewerSurface(rawValue);
    if (!shouldClear && !next) {
      throw new Error("Usage: hq2 config viewer-surface [viewer | browser | --clear]");
    }
    assertNotBlockedInAgentSession("config viewer-surface");
    if (isPreviewHq2Home(paths.home)) {
      throw new Error(
        "Refused to modify the operator viewer preference from Preview mode (HQ2_PREVIEW=1 or non-default HQ2_HOME). Use HQ2_VIEWER_SURFACE=viewer|browser for a per-launch override.",
      );
    }
    const { prefPath, surface } = writeOperatorViewerSurface(next ?? null);
    console.log(
      surface
        ? `Saved surface = ${surface} in ${prefPath}. Applies to the next review page you open.`
        : `Cleared surface in ${prefPath} (default: ${process.platform === "darwin" ? "viewer" : "browser"}).`,
    );
    if (surface === "viewer" && process.platform !== "darwin") {
      console.log("Note: the hq2 viewer needs macOS; review pages keep opening in the browser here.");
    }
    return;
  }

  if (sub === "ide2-bin") {
    const rawValue = flags.positionals[0]?.trim();
    const shouldClear =
      flags.has("clear") ||
      flags.has("unset") ||
      rawValue === "none" ||
      rawValue === "off";

    if (!rawValue && !shouldClear) {
      const inPreview = isPreviewHq2Home(paths.home);
      const prefVal = inPreview ? undefined : readOperatorViewerIde2Bin({ hq2Home: paths.home }).ide2Bin;
      console.log(process.env.HQ2_IDE2_BIN?.trim() || prefVal || "(not set)");
      return;
    }

    // Security & preview-isolation invariants (reviews 681.1, 683, 688, 693, 696, 701):
    // enforce operator authority and refuse Preview writes (explicit flag OR non-default HQ2_HOME)
    // BEFORE probing or touching any file.
    assertNotBlockedInAgentSession("config ide2-bin");
    if (isPreviewHq2Home(paths.home)) {
      throw new Error(
        "Refused to modify the operator viewer preference from Preview mode (HQ2_PREVIEW=1 or non-default HQ2_HOME). Use HQ2_IDE2_BIN=<path> for a per-launch preview override, or leave Preview to configure the live service.",
      );
    }

    if (shouldClear) {
      const { prefPath } = writeOperatorViewerIde2Bin(null);
      console.log(`Cleared ide2Bin in ${prefPath}.`);
      console.log(`Restart hq2d to apply: kill $(cat ${paths.pidPath})`);
      return;
    }

    const checked = validateIde2BinPath(rawValue!);
    if (!checked.ok) {
      throw new Error(checked.error);
    }

    const resolvedCandidate = resolveBinEntry(checked.absPath);
    if (resolvedCandidate && !probeIde2SupportsReview(resolvedCandidate)) {
      console.error(
        `Warning: ${checked.absPath} did not advertise \`serve --review-hq2\`; artifact views will fall back to hq2's built-in viewer unless it supports focused review.`,
      );
    }

    const { prefPath } = writeOperatorViewerIde2Bin(checked.absPath);
    console.log(`Saved ide2Bin = ${checked.absPath} in ${prefPath}.`);
    console.log(`Restart hq2d to apply: kill $(cat ${paths.pidPath})`);
    return;
  }

  throw new Error(
    "Usage: hq2 config [show [--json] | pair-human <add|remove|list|principal> [id-or-handle] | slack-channels <add|remove|list> [channel] | plugin-approvals <on|off|status> [--teams <id1,id2>] | ide2-bin [<path> | --clear] | viewer-surface [viewer | browser | --clear]]",
  );
}

async function handleAnalytics(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const subArgs = sub && !sub.startsWith("-") ? rest : args;
  const flags = parseFlags(subArgs);
  const paths = getHq2Paths();

  if (!sub || sub === "help" || flags.has("help") || args.includes("-h")) {
    console.log(
      [
        "hq2 analytics — local-only privacy-strict usage & friction analytics",
        "",
        "Usage:",
        "  hq2 analytics report [--days <N>] [--json]  Print local usage & friction summary (default 7 days)",
        "  hq2 analytics activity [--days <N>] [--json] Activity rows: appeared, cleared by you/elsewhere, time shown",
        "                                              (alias: hq2 activity-log)",
        "  hq2 analytics status [--json]               Show effective analytics status & storage path",
        "  hq2 analytics on                            Enable local analytics in ~/.hq2/config.json",
        "  hq2 analytics off                           Disable local analytics in ~/.hq2/config.json",
        "  hq2 analytics clear --yes                   Delete local analytics logs and salt",
        "",
        "Environment override: HQ2_ANALYTICS=0|false|off|no disables; HQ2_ANALYTICS=1|true|on|yes enables.",
      ].join("\n"),
    );
    return;
  }

  if (sub === "status") {
    const shellStatus = getAnalyticsStatus({ hq2Home: paths.home });
    const eventCount = readAnalyticsEvents(paths.home).length;

    let daemonStatus: {
      running: boolean;
      enabled?: boolean;
      source?: "env" | "config" | "default";
      envPinned?: boolean;
    } = { running: false };
    if (existsSync(paths.socketPath)) {
      const client = new Hq2Client({ hq2Home: paths.home, autoStart: false });
      try {
        const snap = await client.call<DaemonSnapshot>("snapshot");
        daemonStatus = {
          running: true,
          enabled: snap.analyticsEnabled,
          source: snap.analyticsSource,
          envPinned: snap.analyticsEnvPinned,
        };
      } catch {
        // Daemon unreachable
      } finally {
        client.close();
      }
    }

    const effectiveEnabled =
      daemonStatus.running && typeof daemonStatus.enabled === "boolean"
        ? daemonStatus.enabled
        : shellStatus.enabled;
    const effectiveSource =
      daemonStatus.running && daemonStatus.source
        ? daemonStatus.source
        : shellStatus.source;
    const shellDiffersFromDaemon =
      daemonStatus.running &&
      typeof daemonStatus.enabled === "boolean" &&
      daemonStatus.enabled !== shellStatus.enabled;

    const payload = {
      ...shellStatus,
      enabled: effectiveEnabled,
      source: effectiveSource,
      shellEnabled: shellStatus.enabled,
      shellSource: shellStatus.source,
      daemon: daemonStatus,
      eventCount,
    };
    if (flags.has("json")) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(
      `analytics:    ${effectiveEnabled ? "on" : "off"} (source: ${effectiveSource}${daemonStatus.running ? ", live hq2d" : ""})`,
    );
    if (shellDiffersFromDaemon) {
      console.log(
        `this shell:   ${shellStatus.enabled ? "on" : "off"} (source: ${shellStatus.source}) — differs from running hq2d!`,
      );
    }
    if (shellStatus.envOverride) {
      console.log(`env override: HQ2_ANALYTICS=${shellStatus.envValue}`);
    }
    if (daemonStatus.running && daemonStatus.envPinned && !shellStatus.envOverride) {
      console.log("daemon pin:   HQ2_ANALYTICS is set in the running hq2d environment");
    }
    if (typeof shellStatus.configEnabled === "boolean") {
      console.log(`config:       ${shellStatus.configEnabled ? "on" : "off"}`);
    }
    console.log(`events path:  ${shellStatus.eventsPath}`);
    console.log(`stored events:${String(eventCount).padStart(2)}`);
    return;
  }

  if (sub === "activity") {
    const daysRaw = flags.get("days");
    let days = 7;
    if (daysRaw !== undefined) {
      const parsed = Number.parseInt(daysRaw, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --days value "${daysRaw}". Expected a positive integer.`);
      }
      days = parsed;
    }
    const report = generateActivityLogReport(paths.home, { days });
    console.log(flags.has("json") ? JSON.stringify(report, null, 2) : formatActivityLogReport(report));
    return;
  }

  if (sub === "report") {
    const daysRaw = flags.get("days");
    let days = 7;
    if (daysRaw !== undefined) {
      const parsed = Number.parseInt(daysRaw, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --days value "${daysRaw}". Expected a positive integer.`);
      }
      days = parsed;
    }
    const report = generateAnalyticsReport(paths.home, { days });
    if (flags.has("json")) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatAnalyticsReport(report));
    return;
  }

  if (sub === "on" || sub === "off") {
    assertNotBlockedInAgentSession(`analytics ${sub}`);
    const enabled = sub === "on";
    const existing = readGlobalConfigStrict(paths.home);
    const nextConfig = {
      ...existing,
      analytics: {
        ...(existing.analytics ?? {}),
        enabled,
      },
    };
    saveGlobalHq2Config(nextConfig, paths.home);
    let daemonSnap: DaemonSnapshot | null = null;
    if (existsSync(paths.socketPath)) {
      const client = new Hq2Client({ hq2Home: paths.home, autoStart: false });
      try {
        daemonSnap = await client.call<DaemonSnapshot>("config.update", { analytics: { enabled } });
      } catch {
        // Daemon offline or older daemon; config.json already persisted
      } finally {
        client.close();
      }
    }
    const status = getAnalyticsStatus({ hq2Home: paths.home, configEnabled: enabled });
    console.log(`Local analytics ${enabled ? "enabled" : "disabled"} in ${paths.configPath}.`);
    if (status.envOverride && status.enabled !== enabled) {
      console.log(`Note: HQ2_ANALYTICS=${status.envValue} currently overrides this setting in your shell.`);
    }
    if (daemonSnap?.analyticsEnvPinned && daemonSnap.analyticsEnabled !== enabled) {
      console.log(
        `Note: the running hq2d daemon has HQ2_ANALYTICS pinned (${daemonSnap.analyticsEnabled ? "on" : "off"}) and will ignore config until restarted without that env var.`,
      );
    }
    return;
  }

  if (sub === "clear") {
    assertNotBlockedInAgentSession("analytics clear");
    if (!flags.has("yes") && !subArgs.includes("-y")) {
      throw new Error("Refusing to clear local analytics data without --yes.");
    }
    const { removedFiles } = clearAnalyticsData(paths.home);
    console.log(
      removedFiles > 0
        ? `Cleared local analytics data (${removedFiles} file${removedFiles === 1 ? "" : "s"} removed).`
        : "No local analytics files found to clear.",
    );
    return;
  }

  throw new Error(
    "Usage: hq2 analytics report [--days <N>] [--json] | activity [--days <N>] [--json] | status [--json] | on | off | clear --yes",
  );
}

const VALID_TELEPORT_GIT_MODES = new Set<TeleportGitMode>([
  "patch",
  "wip-commit",
  "branch",
  "none",
]);

const TELEPORT_USAGE =
  "Usage: hq2 teleport <session-or-team> <target-host> [--git patch|wip-commit|branch|none] [--path <dir>] [--interrupt] [--no-memory] [--handoff|--allow-handoff] [--force] [--force-detach] [--team|--session] [--json]";

export interface ParsedTeleportArgs {
  params: TeleportSessionParams;
  json: boolean;
  help: boolean;
}

export function parseTeleportArgs(args: string[]): ParsedTeleportArgs {
  if (args.includes("-h") || args.includes("--help")) {
    return {
      params: { target: "", toHost: "" },
      json: false,
      help: true,
    };
  }

  const positionals: string[] = [];
  let gitMode: TeleportGitMode | undefined;
  let toCwd: string | undefined;
  let interruptIfBusy: boolean | undefined;
  let syncMemory: boolean | undefined;
  let allowContextHandoffFallback: boolean | undefined;
  let forceOverwrite: boolean | undefined;
  let forceDetach: boolean | undefined;
  let targetKind: "session" | "team" | undefined;
  let json = false;
  let endOfFlags = false;

  const consumeValue = (flagName: string, inlineVal: string | undefined, idx: number): [string, number] => {
    if (inlineVal !== undefined) {
      const trimmed = inlineVal.trim();
      if (!trimmed) {
        throw new Error(`Missing value for --${flagName}. ${TELEPORT_USAGE}`);
      }
      return [trimmed, idx];
    }
    const next = args[idx + 1];
    if (next === undefined || next.startsWith("-") || !next.trim()) {
      throw new Error(`Missing value for --${flagName}. ${TELEPORT_USAGE}`);
    }
    return [next.trim(), idx + 1];
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (!endOfFlags && token === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && token.startsWith("--")) {
      const eq = token.indexOf("=");
      const flag = eq > 0 ? token.slice(2, eq) : token.slice(2);
      const inlineVal = eq > 0 ? token.slice(eq + 1) : undefined;

      switch (flag) {
        case "git": {
          const [rawMode, nextIdx] = consumeValue("git", inlineVal, i);
          i = nextIdx;
          if (!VALID_TELEPORT_GIT_MODES.has(rawMode as TeleportGitMode)) {
            throw new Error(
              `Invalid --git value "${rawMode}". Expected one of: patch, wip-commit, branch, none. ${TELEPORT_USAGE}`,
            );
          }
          gitMode = rawMode as TeleportGitMode;
          break;
        }
        case "path": {
          const [rawPath, nextIdx] = consumeValue("path", inlineVal, i);
          i = nextIdx;
          toCwd = rawPath;
          break;
        }
        case "interrupt":
          if (inlineVal !== undefined) {
            throw new Error(`--interrupt does not accept a value. ${TELEPORT_USAGE}`);
          }
          interruptIfBusy = true;
          break;
        case "no-memory":
          if (inlineVal !== undefined) {
            throw new Error(`--no-memory does not accept a value. ${TELEPORT_USAGE}`);
          }
          syncMemory = false;
          break;
        case "memory":
          if (inlineVal !== undefined) {
            throw new Error(`--memory does not accept a value. ${TELEPORT_USAGE}`);
          }
          syncMemory = true;
          break;
        case "handoff":
        case "allow-handoff":
          if (inlineVal !== undefined) {
            throw new Error(`--${flag} does not accept a value. ${TELEPORT_USAGE}`);
          }
          allowContextHandoffFallback = true;
          break;
        case "force":
          if (inlineVal !== undefined) {
            throw new Error(`--force does not accept a value. ${TELEPORT_USAGE}`);
          }
          forceOverwrite = true;
          break;
        case "force-detach":
          if (inlineVal !== undefined) {
            throw new Error(`--force-detach does not accept a value. ${TELEPORT_USAGE}`);
          }
          forceDetach = true;
          break;
        case "team":
          if (inlineVal !== undefined) {
            throw new Error(`--team does not accept a value. ${TELEPORT_USAGE}`);
          }
          if (targetKind === "session") {
            throw new Error(`Cannot combine --team and --session. ${TELEPORT_USAGE}`);
          }
          targetKind = "team";
          break;
        case "session":
          if (inlineVal !== undefined) {
            throw new Error(`--session does not accept a value. ${TELEPORT_USAGE}`);
          }
          if (targetKind === "team") {
            throw new Error(`Cannot combine --team and --session. ${TELEPORT_USAGE}`);
          }
          targetKind = "session";
          break;
        case "json":
          if (inlineVal !== undefined) {
            throw new Error(`--json does not accept a value. ${TELEPORT_USAGE}`);
          }
          json = true;
          break;
        default:
          throw new Error(`Unknown option "--${flag}". ${TELEPORT_USAGE}`);
      }
      continue;
    }

    if (!endOfFlags && token.startsWith("-") && token.length > 1) {
      throw new Error(`Unknown option "${token}". ${TELEPORT_USAGE}`);
    }

    positionals.push(token);
  }

  const target = positionals[0]?.trim();
  const toHost = positionals[1]?.trim();
  if (!target || !toHost) {
    throw new Error(TELEPORT_USAGE);
  }
  if (positionals.length > 2) {
    throw new Error(`Unexpected extra argument "${positionals[2]}". ${TELEPORT_USAGE}`);
  }

  const params: TeleportSessionParams = {
    target,
    toHost,
    ...(targetKind !== undefined ? { targetKind } : {}),
    ...(toCwd !== undefined ? { toCwd } : {}),
    ...(gitMode !== undefined ? { gitMode } : {}),
    ...(interruptIfBusy !== undefined ? { interruptIfBusy } : {}),
    ...(syncMemory !== undefined ? { syncMemory } : {}),
    ...(allowContextHandoffFallback !== undefined ? { allowContextHandoffFallback } : {}),
    ...(forceOverwrite !== undefined ? { forceOverwrite } : {}),
    ...(forceDetach !== undefined ? { forceDetach } : {}),
  };

  return { params, json, help: false };
}

export function formatTeleportResult(result: TeleportSessionResult): string {
  const lines: string[] = [];
  const failed = result.failed ?? [];

  if (result.kind === "team") {
    const failedSuffix = failed.length > 0 ? `, ${failed.length} failed` : "";
    lines.push(
      `Teleported team "${result.targetName}" -> ${result.toHost} (${result.moved.length} moved${failedSuffix}):`,
    );
  }

  for (const member of result.moved) {
    const shortSha = member.headSha ? member.headSha.slice(0, 7) : undefined;
    const gitRef =
      member.branch && shortSha
        ? `${member.branch}@${shortSha}`
        : member.branch ?? shortSha;
    const resumeLabel =
      member.resumeMode === "context-handoff"
        ? "context handoff (fresh harness session)"
        : "native resume";
    const metaParts = [
      gitRef,
      `git: ${member.gitMode}`,
      `gen ${member.generation}`,
      resumeLabel,
    ].filter(Boolean);
    lines.push(
      `${member.sessionName} (${member.harness})  ${member.fromHost} -> ${member.toHost}  ${member.toCwd}  [${metaParts.join(" · ")}]`,
    );
  }

  if (failed.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`Failed (${failed.length}):`);
    for (const f of failed) {
      lines.push(`  - ${f.sessionName} (${f.sessionId}): ${f.error}`);
    }
  }

  if (result.moved.length === 0 && failed.length === 0) {
    lines.push(`No sessions were teleported for "${result.targetName}".`);
  }

  return lines.join("\n");
}

async function handleTeleport(client: Hq2Client, args: string[]): Promise<void> {
  if (process.env.HQ2_SESSION_KIND?.trim().toLowerCase() === "work") {
    throw new Error(
      "Refused to run `hq2 teleport` from inside an ephemeral work session. Teleport is reserved for the human operator.",
    );
  }
  assertNotBlockedInAgentSession("teleport");

  const parsed = parseTeleportArgs(args);
  if (parsed.help) {
    console.log(
      [
        "hq2 teleport — move a live agent session or entire team across local and SSH hosts",
        "",
        TELEPORT_USAGE,
        "",
        "Options:",
        "  --git <patch|wip-commit|branch|none>  Working-tree sync strategy",
        "  --path <dir>                          Explicit destination workspace directory",
        "  --interrupt                           Interrupt an active turn instead of waiting",
        "  --no-memory                           Skip syncing Claude project memory/",
        "  --handoff, --allow-handoff            Allow context-handoff fallback if native state is unavailable",
        "  --force                               Overwrite an unrelated existing transcript on target",
        "  --force-detach                        Force-detach attached interactive clients before cutover",
        "  --team | --session                    Disambiguate when target matches both a team and session",
        "  --json                                Print full TeleportSessionResult JSON",
      ].join("\n"),
    );
    return;
  }

  const result = await client.call<TeleportSessionResult>(
    "session.teleport",
    parsed.params,
    180_000,
  );
  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatTeleportResult(result));
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
}

export interface UninstallOptions {
  purge?: boolean;
  homeDir?: string;
  hq2Home?: string;
  rawEnvHq2Home?: string;
  binDir?: string;
  platform?: NodeJS.Platform;
  execFile?: BootExecFile;
  stopDaemon?: () => Promise<boolean>;
}

export interface UninstallResult {
  daemonStopped: boolean;
  removedBootPaths: string[];
  removedBinPath?: string;
  keptBinPath?: string;
  removedSkillPaths: string[];
  removedEmptySkillDirs: string[];
  cleanedProfilePaths: string[];
  purgedHq2Home?: string;
  keptHq2Home?: string;
}

function shellQuoteSingleArg(arg: string): string {
  if (/^[A-Za-z0-9_./~:-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function sameFilesystemEntry(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  if (ra === rb) return true;
  try {
    if (realpathSync(ra) === realpathSync(rb)) return true;
  } catch {
    // ignore missing paths
  }
  try {
    const sa = statSync(ra);
    const sb = statSync(rb);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

export function formatUninstallKeptDataHint(
  keptHq2Home: string,
  options?: { homeDir?: string; envHq2Home?: string },
): string {
  const homeDir = options?.homeDir ?? getEffectiveHomeDir();
  const envHq2Home = options?.envHq2Home ?? process.env.HQ2_HOME;
  try {
    assertSafePurgeTarget(keptHq2Home, homeDir, envHq2Home);
  } catch {
    return `Kept hq2 data & state at ${keptHq2Home}.`;
  }
  const appEntry = join(keptHq2Home, "app", "bin", "hq2.mjs");
  const isDefaultHome = sameFilesystemEntry(keptHq2Home, join(homeDir, ".hq2"));
  if (existsSync(appEntry)) {
    const purgeCmd = !isDefaultHome
      ? `HQ2_HOME=${shellQuoteSingleArg(keptHq2Home)} ${shellQuoteSingleArg(appEntry)} uninstall --purge`
      : `${shellQuoteSingleArg(appEntry)} uninstall --purge`;
    return `Kept hq2 data & state at ${keptHq2Home} (to delete it completely, run \`${purgeCmd}\`).`;
  }
  if (isDefaultHome) {
    return `Kept hq2 data & state at ${keptHq2Home} (to delete it completely, run \`rm -rf ${shellQuoteSingleArg(keptHq2Home)}\`).`;
  }
  return `Kept hq2 data & state at ${keptHq2Home}.`;
}

export function assertSafePurgeTarget(
  hq2Home: string,
  homeDir: string = getEffectiveHomeDir(),
  rawEnvHq2Home?: string,
): string {
  if (rawEnvHq2Home !== undefined && rawEnvHq2Home.trim() === "") {
    throw new Error("Refused to purge: HQ2_HOME is empty.");
  }
  const trimmed = hq2Home.trim();
  if (!trimmed) {
    throw new Error("Refused to purge: HQ2_HOME is empty.");
  }
  const resolvedTarget = resolve(trimmed);
  const resolvedHome = resolve(homeDir);
  if (sameFilesystemEntry(resolvedTarget, resolvedHome)) {
    throw new Error(
      `Refused to purge: HQ2_HOME (${resolvedTarget}) resolves to your home directory (${resolvedHome}).`,
    );
  }
  let canonicalTarget = resolvedTarget;
  try {
    canonicalTarget = realpathSync(resolvedTarget);
  } catch {
    // keep resolvedTarget if path does not exist yet
  }
  if (
    resolvedTarget === dirname(resolvedTarget) ||
    canonicalTarget === dirname(canonicalTarget) ||
    sameFilesystemEntry(resolvedTarget, dirname(canonicalTarget))
  ) {
    throw new Error(
      `Refused to purge: HQ2_HOME (${resolvedTarget}) resolves to the filesystem root.`,
    );
  }
  return resolvedTarget;
}

function isHq2BinSymlink(binPath: string): boolean {
  try {
    const st = lstatSync(binPath);
    if (!st.isSymbolicLink()) return false;
    const rawTarget = readlinkSync(binPath);
    const resolvedTarget = resolve(dirname(binPath), rawTarget);
    return (
      basename(resolvedTarget) === "hq2.mjs" ||
      /[/\\]bin[/\\]hq2\.mjs$/i.test(rawTarget)
    );
  } catch {
    return false;
  }
}

export async function performUninstall(options?: UninstallOptions): Promise<UninstallResult> {
  const homeDir = options?.homeDir ?? getEffectiveHomeDir();
  const hq2Home = options?.hq2Home ?? getHq2Home();
  const rawEnvHq2Home = options && "rawEnvHq2Home" in options ? options.rawEnvHq2Home : process.env.HQ2_HOME;
  const binDir = options?.binDir ?? (process.env.HQ2_BIN_DIR?.trim() || join(homeDir, ".local", "bin"));
  const purge = Boolean(options?.purge);

  if (purge) {
    assertSafePurgeTarget(hq2Home, homeDir, rawEnvHq2Home);
  }

  // Unload/disable boot persistence BEFORE stopping hq2d to avoid launchd KeepAlive
  // or systemd respawn races while tearing down the daemon.
  const bootRes = await uninstallBootPersistence({
    platform: options?.platform,
    homeDir,
    hq2Home,
    execFile: options?.execFile,
  });

  let daemonStopped = false;
  if (options?.stopDaemon) {
    daemonStopped = await options.stopDaemon();
  } else {
    const paths = getHq2Paths(hq2Home);
    if (existsSync(paths.socketPath)) {
      const client = new Hq2Client({ hq2Home, autoStart: false, connectTimeoutMs: 2_000 });
      try {
        await client.call("daemon.down", undefined, 5_000);
        daemonStopped = true;
      } catch {
        daemonStopped = false;
      } finally {
        client.close();
      }
    }
  }

  const binPath = join(binDir, "hq2");
  let removedBinPath: string | undefined;
  let keptBinPath: string | undefined;
  try {
    lstatSync(binPath);
    if (isHq2BinSymlink(binPath)) {
      unlinkSync(binPath);
      removedBinPath = binPath;
    } else {
      keptBinPath = binPath;
    }
  } catch {
    // binPath does not exist
  }

  const skillRes = uninstallHq2Skill({ homeDir, hq2Home });
  const profileRes = removeHq2InstallerPathBlocks({ homeDir, binDir });

  let purgedHq2Home: string | undefined;
  let keptHq2Home: string | undefined;
  if (purge) {
    const safeTarget = assertSafePurgeTarget(hq2Home, homeDir, rawEnvHq2Home);
    if (existsSync(safeTarget)) {
      rmSync(safeTarget, { recursive: true, force: true });
      purgedHq2Home = safeTarget;
    }
  } else {
    keptHq2Home = hq2Home;
  }

  return {
    daemonStopped,
    removedBootPaths: bootRes.removedPaths,
    removedBinPath,
    keptBinPath,
    removedSkillPaths: skillRes.removedPaths,
    removedEmptySkillDirs: skillRes.removedEmptyDirs,
    cleanedProfilePaths: profileRes.cleanedPaths,
    purgedHq2Home,
    keptHq2Home,
  };
}

async function promptConfirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolveAnswer) => {
      rl.question(question, (ans) => resolveAnswer(ans));
    });
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function handleUninstall(args: string[]): Promise<void> {
  assertNotBlockedInAgentSession("uninstall");
  const flags = parseFlags(args);
  if (flags.has("help") || args.includes("-h")) {
    console.log(
      [
        "hq2 uninstall — stop hq2d and remove hq2 boot service, binary symlink, and agent skills",
        "",
        "Usage:",
        "  hq2 uninstall                Remove service, symlink, and skills (keeps ~/.hq2 data)",
        "  hq2 uninstall --purge        Also delete ~/.hq2 data & state completely",
        "  hq2 uninstall --purge --yes  Non-interactive purge without confirmation prompt",
      ].join("\n"),
    );
    return;
  }

  const purge = flags.has("purge");
  const yes = flags.has("yes") || flags.has("y");
  const homeDir = getEffectiveHomeDir();
  const hq2Home = getHq2Home();

  if (purge) {
    assertSafePurgeTarget(hq2Home, homeDir, process.env.HQ2_HOME);
    if (!yes) {
      if (!process.stdin.isTTY) {
        throw new Error(
          `Refused to purge ${hq2Home} in non-interactive mode without --yes.`,
        );
      }
      const ok = await promptConfirm(`Remove all hq2 data & state at ${hq2Home}? [y/N] `);
      if (!ok) {
        console.log("Aborted.");
        return;
      }
    }
  }

  const res = await performUninstall({ purge, homeDir, hq2Home });
  if (res.daemonStopped) {
    console.log("Stopped running hq2d daemon.");
  }
  for (const p of res.removedBootPaths) {
    console.log(`Removed boot service: ${p}`);
  }
  if (res.removedBinPath) {
    console.log(`Removed symlink: ${res.removedBinPath}`);
  } else if (res.keptBinPath) {
    console.log(`Kept ${res.keptBinPath} (not an hq2 symlink).`);
  }
  for (const p of res.removedSkillPaths) {
    console.log(`Removed skill: ${p}`);
  }
  for (const p of res.cleanedProfilePaths) {
    console.log(`Cleaned PATH entry from: ${p}`);
  }
  if (res.purgedHq2Home) {
    console.log(`Purged hq2 data directory: ${res.purgedHq2Home}`);
  } else if (res.keptHq2Home) {
    console.log(
      formatUninstallKeptDataHint(res.keptHq2Home, {
        homeDir,
        envHq2Home: process.env.HQ2_HOME,
      }),
    );
  }
  console.log("hq2 uninstalled.");
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch((err) => {
    const msg = err instanceof Error ? err.message.trim() : String(err ?? "").trim();
    console.error(msg || (err instanceof Error ? err.name : "Command failed"));
    process.exit(1);
  });
}
