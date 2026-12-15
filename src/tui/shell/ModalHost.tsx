import { useEffect, useMemo, useRef } from "react";
import { isAnalyticsEnabled, recordAnalyticsEvent, type AnalyticsUiMode } from "../../shared/analytics.js";
import type { AgentSession, BoardThreadSummary, DaemonSnapshot, Team } from "../../shared/protocol.js";
import type { AllTemplatesResult, TeamTemplate } from "../../shared/templates.js";
import type { Hq2TuiBackend } from "../App.js";
import { AddTeammateModal } from "../modals/AddTeammateModal.js";
import { HelpModal } from "../modals/HelpModal.js";
import { Ide2RepoPickerModal } from "../modals/Ide2RepoPickerModal.js";
import { ImportSessionModal } from "../modals/ImportSessionModal.js";
import { NewTeamModal } from "../modals/NewTeamModal.js";
import { SettingsModal } from "../modals/SettingsModal.js";
import { TeamModeModal } from "../modals/TeamModeModal.js";
import { useApp } from "../session.js";
import type { TuiPrefs } from "../prefs.js";
import { Backdrop } from "../ui/ModalOverlay.js";
import type { LeftRow } from "./left-rows.js";
import type { ActiveModal, NoticeState } from "./types.js";

/** Props for the modal overlay host (rendered on top of the still-visible main content). */
export interface ModalHostProps {
  /** The open modal (non-null). */
  modal: Exclude<ActiveModal, null>;
  /** Daemon backend (modal actions call straight into it). */
  backend: Hq2TuiBackend;
  /** Launch cwd (default repo root for templates). */
  cwd: string;
  /** Latest daemon snapshot. */
  snapshot: DaemonSnapshot;
  /** Team templates (New Team / Add Teammate / Team Mode). */
  templates: TeamTemplate[];
  /** All team + system templates (Settings). */
  allTemplates: AllTemplatesResult;
  /** Selected sidebar row (initial team / active repo root). */
  selectedRow: LeftRow | undefined;
  /** Terminal height. */
  rows: number;
  /** Height of the header (masthead or compact bar). */
  headerRows: number;
  /** Close the modal. */
  onClose: () => void;
  /** Show a footer notice. */
  setNotice: (notice: NoticeState | null) => void;
  /** Replace the daemon snapshot (after a config update). */
  setSnapshot: (snapshot: DaemonSnapshot) => void;
  /** Replace the Board thread list (after configuring the Board). */
  setBoardThreads: (threads: BoardThreadSummary[]) => void;
  /** Reload templates, optionally for a specific repo root. */
  refreshTemplates: (repoRootOverride?: string) => Promise<void>;
  /**
   * Called by Settings after it saved + applied new client-local appearance prefs (theme / reduced
   * motion / mouse) so the whole app can re-render with the new palette.
   */
  onAppearanceChange?: (prefs: AppearancePrefs) => void;
  /** New Team asks how many agents (and which kind) the team starts with. */
  newTeamWithAgents?: boolean;
  /** Called with what the daemon created, after New Team created a team. */
  onTeamCreated?: (result: { team: Team; sessions: AgentSession[] }) => void;
  /** Called with the new agent, after Add Teammate added one. */
  onMemberAdded?: (session: AgentSession) => void;
  /** Opens Team Settings for a team from Settings → Teams. When absent, Settings hides the Teams section. */
  onOpenTeamSettings?: (team: Team) => void;
  /** UI mode tag for local analytics attribution ("redesign" | "classic"). */
  analyticsUi?: AnalyticsUiMode;
}

/** Appearance prefs reported by Settings (the persisted `TuiPrefs`; all fields optional). */
export type AppearancePrefs = TuiPrefs;

/**
 * Overlay modal host: backdrop layer + centring only (the App dims the content behind via `overlayDimOpacity`; each modal draws its own frame) for
 * New Team / Import / Add Teammate / Team Mode / Settings / ide2 picker / Help. Render it as the
 * LAST child of the app root so the content behind stays visible.
 */
export function ModalHost(props: ModalHostProps) {
  const {
    modal,
    backend,
    cwd,
    snapshot,
    templates,
    allTemplates,
    selectedRow,
    rows,
    headerRows,
    setNotice,
    setSnapshot,
    setBoardThreads,
    refreshTemplates,
    onClose,
    onAppearanceChange,
    newTeamWithAgents,
    onTeamCreated,
    onMemberAdded,
    onOpenTeamSettings,
    analyticsUi,
  } = props;
  const app = useApp();
  const effectiveAnalyticsEnabled = useMemo(
    () => isAnalyticsEnabled({ configEnabled: snapshot.analyticsEnabled }),
    [snapshot.analyticsEnabled],
  );
  const openedAtRef = useRef<number | null>(effectiveAnalyticsEnabled ? Date.now() : null);
  const actedRef = useRef<boolean>(false);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  useEffect(() => {
    openedAtRef.current = effectiveAnalyticsEnabled ? Date.now() : null;
    actedRef.current = false;
  }, [modal.kind]);
  useEffect(() => {
    if (
      modal.kind !== "settings" &&
      modal.kind !== "new" &&
      modal.kind !== "add-member"
    ) {
      return;
    }
    if (!backend.refreshHarnesses) return;
    let cancelled = false;
    void backend
      .refreshHarnesses()
      .then((harnesses) => {
        if (!cancelled && Array.isArray(harnesses)) {
          setSnapshot({ ...snapshotRef.current, harnesses });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [modal.kind, backend, setSnapshot]);
  useEffect(() => {
    openedAtRef.current = effectiveAnalyticsEnabled ? Date.now() : null;
  }, [effectiveAnalyticsEnabled]);

  const markActed = () => {
    actedRef.current = true;
  };
  const handleClose = () => {
    if (!actedRef.current && modal.kind !== "help" && openedAtRef.current !== null && effectiveAnalyticsEnabled) {
      recordAnalyticsEvent(
        {
          type: "friction.dialog_abandoned",
          src: "tui",
          ui: analyticsUi,
          dialog: modal.kind === "new" ? (modal.initialMode === "solo" ? "new_session" : "new_team") : modal.kind === "add-member" ? "add_teammate" : modal.kind === "team-mode" ? "team_mode" : modal.kind === "ide2-picker" ? "ide2_picker" : modal.kind,
          dwellMs: Math.max(0, Date.now() - openedAtRef.current),
        },
        { configEnabled: snapshot.analyticsEnabled },
      );
    }
    onClose();
  };
  const availableHarnesses = useMemo(
    () => snapshot.harnesses.filter((h) => h.available).map((h) => h.id),
    [snapshot.harnesses],
  );
  return (
    <Backdrop>
      {modal.kind === "new" ? (
        <NewTeamModal
          cwd={cwd}
          initialMode={modal.initialMode}
          templates={templates}
          teams={snapshot.teams}
          hosts={snapshot.hosts}
          availableHarnesses={availableHarnesses}
          harnesses={snapshot.harnesses}
          defaultHarness={snapshot.defaultHarness}
          withAgents={newTeamWithAgents}
          onCreateTeam={async (p) => {
            markActed();
            const created = await backend.createTeam(p);
            if (created?.team) onTeamCreated?.(created);
          }}
          onCreateSession={async (p) => {
            markActed();
            await backend.createSession(p);
          }}
          onEditTemplate={
            backend.prepareTemplateForEdit && backend.openInEditor
              ? async (templateName) => {
                  const prepared = await backend.prepareTemplateForEdit!({
                    kind: "team",
                    name: templateName,
                    scope: "user",
                    repoRoot: cwd,
                  });
                  await app.suspendTerminal(() =>
                    backend.openInEditor!(prepared.filePath),
                  );
                  await refreshTemplates(cwd);
                }
              : undefined
          }
          onEditContextInEditor={
            backend.editTextInEditor
              ? async (initialText, hint) => {
                  let edited: string | null = null;
                  await app.suspendTerminal(async () => {
                    edited = await backend.editTextInEditor!(
                      initialText,
                      `team-${hint}-context`,
                    );
                  });
                  return edited;
                }
              : undefined
          }
          onClose={handleClose}
        />
      ) : modal.kind === "import" ? (
        <ImportSessionModal
          teams={snapshot.teams}
          initialTeamId={
            selectedRow?.kind === "team"
              ? selectedRow.team.id
              : selectedRow?.kind === "agent"
                ? selectedRow.team?.id
                : undefined
          }
          loadCandidates={() => backend.discoverExternalSessions()}
          onImport={async (p) => {
            markActed();
            await backend.importSession(p);
          }}
          onClose={handleClose}
        />
      ) : modal.kind === "add-member" ? (
        <AddTeammateModal
          team={modal.team}
          suggestedRoles={
            modal.team.templateName
              ? templates.find((t) => t.name === modal.team.templateName)?.suggestedRoles
              : undefined
          }
          hosts={snapshot.hosts}
          availableHarnesses={availableHarnesses}
          harnesses={snapshot.harnesses}
          defaultHarness={snapshot.defaultHarness}
          onAdd={async (p) => {
            markActed();
            const session = await backend.addTeamMember(p);
            if (session) onMemberAdded?.(session);
          }}
          onClose={handleClose}
        />
      ) : modal.kind === "team-mode" ? (
        <TeamModeModal
          team={modal.team}
          templates={templates}
          onSelect={async (templateName) => {
            markActed();
            if (!backend.updateTeamTemplate) {
              throw new Error("Switching cooperation model is unavailable in this backend.");
            }
            const updated = await backend.updateTeamTemplate(
              modal.team.id,
              templateName,
            );
            setNotice({
              level: "info",
              text: `Team "${updated.name}" cooperation model → ${updated.templateName ?? "none"}`,
            });
          }}
          onClose={handleClose}
        />
      ) : modal.kind === "settings" ? (
        <SettingsModal
          initialSection={modal.section}
          initialFocus={modal.focus ?? "content"}
          cwd={cwd}
          repoRoot={
            (selectedRow?.kind === "team"
              ? selectedRow.team.repoRoot
              : selectedRow?.kind === "agent"
                ? selectedRow.session.repoRoot
                : undefined) ?? cwd
          }
          height={Math.max(18, rows - headerRows - 1)}
          harnesses={snapshot.harnesses}
          defaultHarness={snapshot.defaultHarness}
          callsigns={snapshot.callsigns}
          assistant={snapshot.assistant}
          boardAuth={snapshot.boardAuth}
          boardPollIntervalMs={snapshot.boardPollIntervalMs}
          chatterLimit={snapshot.chatterLimit}
          templates={allTemplates}
          plugins={snapshot.plugins}
          hosts={snapshot.hosts}
          analyticsEnabled={snapshot.analyticsEnabled}
          analyticsEnvPinned={snapshot.analyticsEnvPinned}
          agyAutoApproveHq2Tools={snapshot.agyAutoApproveHq2Tools}
          mentionSuggestionsEnabled={snapshot.mentionSuggestionsEnabled}
          mentionSuggestionsScope={snapshot.mentionSuggestionsScope}
          mentionSuggestionsHasKey={snapshot.mentionSuggestionsHasKey}
          pointPersonRanking={snapshot.workspace?.pointPersonRanking}
          pointPersonByConversation={snapshot.workspace?.pointPersonByConversation}
          groups={snapshot.workspace?.groups}
          harnessQuotas={snapshot.harnessQuotas}
          probingQuotaKeys={snapshot.probingQuotaKeys}
          quotaConfig={snapshot.quotaConfig}
          notificationsConfig={snapshot.notificationsConfig}
          pluginApprovalsEnabled={snapshot.pluginApprovalsEnabled}
          pluginApprovalTeamIds={snapshot.pluginApprovalTeamIds}
          pairedHumanActorIds={snapshot.pairedHumanActorIds}
          pairedHumanHandles={snapshot.pairedHumanHandles}
          trustedSyncPrincipals={snapshot.trustedSyncPrincipals}
          slackSyncedChannels={snapshot.slackSyncedChannels}
          previewMode={snapshot.previewMode}
          onUpdatePointPersonRanking={
            backend.updatePointPersonRanking
              ? async (next) => {
                  markActed();
                  const saved = await backend.updatePointPersonRanking!(next);
                  const refreshed = await backend.getSnapshot().catch(() => null);
                  if (refreshed) setSnapshot(refreshed);
                  setNotice({
                    level: "info",
                    text: `Point person ranking updated (${saved.criteriaOrder.join(" → ")}).`,
                  });
                }
              : undefined
          }
          onSetPointPerson={
            backend.setPointPerson
              ? async (conversationId, sessionId) => {
                  markActed();
                  await backend.setPointPerson!(conversationId, sessionId);
                  const refreshed = await backend.getSnapshot().catch(() => null);
                  if (refreshed) setSnapshot(refreshed);
                  setNotice({
                    level: "info",
                    text: `Updated point person override.`,
                  });
                }
              : undefined
          }
          onSetPluginApprovals={
            backend.setPluginApprovals
              ? async (params) => {
                  markActed();
                  const cfg = await backend.setPluginApprovals!(params);
                  const refreshed = await backend.getSnapshot().catch(() => null);
                  if (refreshed) setSnapshot(refreshed);
                  setNotice({
                    level: "info",
                    text: `Phone / plugin approvals ${cfg.enabled ? "enabled" : "disabled"}.`,
                  });
                  return cfg;
                }
              : undefined
          }
          onSetPairedHumans={
            backend.setPairedHumans
              ? async (params) => {
                  markActed();
                  await backend.setPairedHumans!(params);
                  const refreshed = await backend.getSnapshot().catch(() => null);
                  if (refreshed) setSnapshot(refreshed);
                }
              : undefined
          }
          onSetSlackSyncedChannels={
            backend.setSlackSyncedChannels
              ? async (params) => {
                  markActed();
                  await backend.setSlackSyncedChannels!(params);
                  const refreshed = await backend.getSnapshot().catch(() => null);
                  if (refreshed) setSnapshot(refreshed);
                }
              : undefined
          }
          onSetNotificationsAllowed={
            backend.setNotificationsAllowed
              ? async (target, allowed) => {
                  markActed();
                  await backend.setNotificationsAllowed!(target, allowed);
                  const refreshed = await backend.getSnapshot().catch(() => null);
                  if (refreshed) setSnapshot(refreshed);
                  setNotice({
                    level: "info",
                    text: `Push notifications ${allowed ? "allowed" : "revoked"} for agent.`,
                  });
                }
              : undefined
          }
          onRunPluginCli={
            backend.runPluginCli
              ? async (subcommand, args) => {
                  markActed();
                  return backend.runPluginCli!(subcommand, args);
                }
              : undefined
          }
          onUpdateConfig={async (p) => {
            markActed();
            if (!backend.updateConfig) {
              throw new Error("Settings updates are unavailable in this backend.");
            }
            const nextSnap = await backend.updateConfig(p);
            setSnapshot(nextSnap);
            setNotice({ level: "info", text: "Saved hq2 settings." });
          }}
          onRefreshHarnesses={
            backend.refreshHarnesses
              ? async () => {
                  const next = await backend.refreshHarnesses!();
                  if (Array.isArray(next)) {
                    setSnapshot({ ...snapshotRef.current, harnesses: next });
                  }
                  return next;
                }
              : undefined
          }
          loadBoardStatus={() =>
            backend.checkBoardStatus
              ? backend.checkBoardStatus(true)
              : Promise.resolve(
                  snapshot.boardAuth ?? {
                    state: "unconfigured",
                    vercelCliAvailable: true,
                    availableTeams: [],
                    checkedAt: new Date().toISOString(),
                  },
                )
          }
          onRunVercelLogin={() =>
            backend.runVercelLogin ? backend.runVercelLogin() : Promise.resolve()
          }
          onConfigureBoard={async (p) => {
            markActed();
            if (!backend.configureBoard) {
              throw new Error("Board configuration is unavailable in this backend.");
            }
            const next = await backend.configureBoard(p);
            const threads = await backend.listBoardThreads();
            setBoardThreads(threads);
            setNotice({ level: "info", text: `Connected Vercel Board (${next.boardName ?? next.boardUrl ?? "ok"})` });
            return next;
          }}
          onEditTemplate={async (p) => {
            if (!backend.prepareTemplateForEdit || !backend.openInEditor) {
              throw new Error("Template editing is unavailable in this backend.");
            }
            const activeRepo =
              (selectedRow?.kind === "team"
                ? selectedRow.team.repoRoot
                : selectedRow?.kind === "agent"
                  ? selectedRow.session.repoRoot
                  : undefined) ?? cwd;
            const prepared = await backend.prepareTemplateForEdit({
              ...p,
              repoRoot: p.repoRoot ?? activeRepo,
            });
            await app.suspendTerminal(() => backend.openInEditor!(prepared.filePath));
          }}
          onResetTemplate={async (p) => {
            if (!backend.resetTemplateOverride) {
              throw new Error("Template reset is unavailable in this backend.");
            }
            const activeRepo =
              (selectedRow?.kind === "team"
                ? selectedRow.team.repoRoot
                : selectedRow?.kind === "agent"
                  ? selectedRow.session.repoRoot
                  : undefined) ?? cwd;
            await backend.resetTemplateOverride({
              ...p,
              repoRoot: p.repoRoot ?? activeRepo,
            });
          }}
          onRefreshTemplates={() => {
            const activeRepo =
              (selectedRow?.kind === "team"
                ? selectedRow.team.repoRoot
                : selectedRow?.kind === "agent"
                  ? selectedRow.session.repoRoot
                  : undefined) ?? cwd;
            return refreshTemplates(activeRepo);
          }}
          onTogglePlugin={async (id, enabled) => {
            markActed();
            await backend.togglePlugin(id, enabled);
            await refreshTemplates().catch(() => {});
          }}
          onRemovePlugin={async (id) => {
            markActed();
            await backend.removePlugin(id);
            await refreshTemplates().catch(() => {});
          }}
          onInstallPlugin={async (spec) => {
            markActed();
            await backend.installPlugin(spec);
            await refreshTemplates().catch(() => {});
          }}
          onAddHost={(h) => {
            markActed();
            return backend.addHost(h);
          }}
          onRemoveHost={(alias) => {
            markActed();
            return backend.removeHost(alias);
          }}
          teams={snapshot.teams}
          sessions={snapshot.sessions}
          loadSystemPromptPreview={
            backend.getSessionSystemPrompt
              ? (sessionId) => backend.getSessionSystemPrompt!(sessionId)
              : undefined
          }
          onRestartAgentsForPrompt={
            backend.restartSessionsForPrompt
              ? async () => {
                  markActed();
                  const res = await backend.restartSessionsForPrompt!();
                  setNotice({
                    level: res.failed.length > 0 ? "warn" : "info",
                    text: `Restarted ${res.restarted.length} running agent${res.restarted.length === 1 ? "" : "s"} to apply prompt.`,
                  });
                  return res;
                }
              : undefined
          }
          onOpenTeamSettings={
            onOpenTeamSettings
              ? (team) => {
                  markActed();
                  onOpenTeamSettings(team);
                }
              : undefined
          }
          onClose={handleClose}
          onAppearanceChange={
            onAppearanceChange
              ? (prefs) => {
                  markActed();
                  onAppearanceChange(prefs);
                }
              : undefined
          }
        />
      ) : modal.kind === "ide2-picker" ? (
        <Ide2RepoPickerModal
          label={modal.label}
          repos={modal.repos}
          height={Math.max(16, rows - headerRows - 1)}
          onOpen={async (repo, opts) => {
            markActed();
            await backend.openInIde2({
              host: repo.host,
              cwd: repo.path,
              repoRoot: repo.path,
              diff: opts?.diff,
            });
            setNotice({
              level: "info",
              text: `Opened ${repo.name}${opts?.diff ? " (--diff)" : ""} in ide2`,
            });
          }}
          onOpenMany={async (repos) => {
            markActed();
            for (const repo of repos) {
              await backend.openInIde2({
                host: repo.host,
                cwd: repo.path,
                repoRoot: repo.path,
              });
            }
            setNotice({
              level: "info",
              text: `Opened ${repos.length} repos in ide2`,
            });
          }}
          onClose={handleClose}
        />
      ) : (
        <HelpModal onClose={onClose} />
      )}
    </Backdrop>
  );
}
