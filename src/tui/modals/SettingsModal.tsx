import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_MAX_HELPERS_PER_AGENT,
  type AgentSession,
  type AssistantCodeEditPolicy,
  type AssistantStateSnapshot,
  type BoardAuthStatus,
  type ConfigureBoardParams,
  type DaemonSnapshot,
  type EffortLevel,
  type HarnessId,
  type HarnessProbeResult,
  type HarnessQuotaState,
  type HostConfig,
  type HostRuntimeState,
  type InstalledPluginStatus,
  type MentionSuggestionsScope,
  type PluginApprovalConfig,
  type QuotaConfig,
  type RenderedSystemPromptPreview,
  type RestartAgentsForPromptResult,
  type SetPairedHumansParams,
  type SetPluginApprovalsParams,
  type SetSlackSyncedChannelsParams,
  type Team,
  type UpdateHq2ConfigParams,
} from "../../shared/protocol.js";
import { getAnalyticsStatus, parseAnalyticsEnvOverride } from "../../shared/analytics.js";
import { jevAvailable } from "../../shared/jev.js";
import { isPreviewHq2Home } from "../../shared/paths.js";
import type { AllTemplatesResult } from "../../shared/templates.js";
import {
  collectDisconnectedHosts,
  DEFAULT_POINT_PERSON_RANKING,
  groupConversationId,
  normalizeCriteriaOrder,
  resolveConversationPointPersonDetails,
  resolveGroupMemberSessions,
  type GroupChat,
  type ModelFamily,
  type PointPersonCriterion,
  type PointPersonRankingConfig,
} from "../../shared/workspace.js";
import {
  readOperatorViewerIde2Bin,
  readOperatorViewerSurface,
  writeOperatorViewerIde2Bin,
  writeOperatorViewerSurface,
  type ViewerSurface,
  type ViewerSurfaceSource,
} from "../../daemon/viewer-pref.js";
import { validateIde2BinPath } from "../../daemon/ide2-bridge.js";
import { setReducedMotion } from "../animations.js";
import { sanitizePastedText } from "../clipboard.js";
import { loadTuiPrefs, saveTuiPrefs, type TuiPrefs } from "../prefs.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { insertTextAtCursor } from "../TextInputBox.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { applyTheme, isThemeName, T, THEMES, type ThemeName, truncate } from "../tokens.js";
import { AgentPromptSection } from "./AgentPromptSection.js";
import { BoardSetupModal } from "./BoardSetupModal.js";
import {
  CycleValue,
  DIALOG_CHROME_COLS,
  DIALOG_CHROME_ROWS,
  DialogFooter,
  DialogFrame,
  dialogHeight,
  dialogWidth,
  ErrorLine,
  FieldRow,
  InputFieldRow,
  ListRow,
  Note,
  StatusLine,
  ToggleValue,
  windowStart,
} from "./dialog.js";
import { HostModal } from "./HostModal.js";
import { PluginModal } from "./PluginModal.js";
import { TemplatesModal } from "./TemplatesModal.js";

export type SettingsSection =
  | "assistant"
  | "agent-prompt"
  | "point-person"
  | "appearance"
  | "quota"
  | "notifications"
  | "board"
  | "teams"
  | "templates"
  | "plugins"
  | "hosts";

const ALL_SECTIONS: Array<{ id: SettingsSection; label: string; shortcut: string }> = [
  { id: "assistant", label: "Assistant", shortcut: "S" },
  { id: "agent-prompt", label: "Agent prompt", shortcut: "" },
  { id: "point-person", label: "Point person", shortcut: "" },
  { id: "appearance", label: "Appearance", shortcut: "" },
  { id: "quota", label: "Quota", shortcut: "" },
  { id: "notifications", label: "Notifications", shortcut: "" },
  { id: "board", label: "Board", shortcut: "B" },
  // Shown only when the host can open Team Settings (`onOpenTeamSettings`); no single-letter shortcut.
  { id: "teams", label: "Teams", shortcut: "" },
  { id: "templates", label: "Templates", shortcut: "T" },
  { id: "plugins", label: "Plugins", shortcut: "P" },
  { id: "hosts", label: "Hosts", shortcut: "H" },
];

const CRITERIA_PRESETS: PointPersonCriterion[][] = [
  ["family", "size", "effort"],
  ["size", "effort", "family"],
  ["effort", "size", "family"],
  ["family", "effort", "size"],
  ["size", "family", "effort"],
  ["effort", "family", "size"],
];

const CRITERION_LABELS: Record<PointPersonCriterion, string> = {
  family: "Family",
  size: "Smaller model",
  effort: "Lower thinking",
};

const QUOTA_WARNING_STEPS = [50, 60, 70, 75, 80, 85, 90, 95, 100] as const;
const QUOTA_RESET_BUFFER_STEPS = [0, 10, 15, 30, 60, 120, 300] as const;
const NOTIFY_MAX_PER_HOUR_STEPS = [1, 2, 3, 5, 10, 15, 20, 30, 50] as const;
const VIEWER_SURFACE_OPTIONS: Array<ViewerSurface | null> = ["viewer", "browser", "iterm", null];
const BOARD_POLL_STEPS = [500, 1000, 2000, 3000, 5000, 10000, 15000, 30000] as const;
const CHATTER_MAX_STEPS = [3, 5, 8, 12, 16, 20, 30, 50] as const;
const CHATTER_WINDOW_STEPS = [60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000] as const;

export interface SlackSettingsStatus {
  configured?: boolean;
  slackUserId?: string | null;
  botToken?: string;
  appToken?: string;
  channelMappings?: Array<{ slackChannel: string; boardChannel: string }>;
  digest?: { enabled?: boolean; time?: string | null };
}

function parseCommaList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function parseSlackMappingsText(raw: string): Array<{ slackChannel: string; boardChannel: string }> {
  const out: Array<{ slackChannel: string; boardChannel: string }> = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0 || eq === trimmed.length - 1) {
      throw new Error(`Invalid mapping "${trimmed}" — expected #slack-channel=board/channel`);
    }
    const slackChannel = `#${trimmed.slice(0, eq).trim().replace(/^#+/, "").toLowerCase()}`;
    const boardChannel = trimmed.slice(eq + 1).trim().replace(/^#/, "");
    if (slackChannel.length < 2 || !boardChannel) {
      throw new Error(`Invalid mapping "${trimmed}" — expected #slack-channel=board/channel`);
    }
    const existingIdx = out.findIndex((m) => m.slackChannel === slackChannel);
    if (existingIdx >= 0) out[existingIdx] = { slackChannel, boardChannel };
    else out.push({ slackChannel, boardChannel });
  }
  return out;
}

function formatChatterWindow(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

const EFFORT_CYCLE: Array<EffortLevel | undefined> = [
  undefined,
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const POLICY_CYCLE: AssistantCodeEditPolicy[] = ["ask", "read-only"];

/**
 * One-line summary of a team's helper settings, in Team Settings' words. Uses the long form when it
 * fits `width`, else a compact form, else truncates.
 */
export function teamHelperSummary(team: Team, width: number, activeHelpersCount?: number): string {
  const perTeam = team.ephemeralMaxPerTeam ?? team.ephemeralMaxPerAgent ?? DEFAULT_MAX_HELPERS_PER_AGENT;
  const active = Math.max(0, Math.floor(activeHelpersCount ?? 0));
  const effort = team.ephemeralEffort ?? "inherit";
  const eph = team.ephemeralSubagents ?? "inherit";
  const subagents = eph === "inherit" ? (team.subagents === "off" ? "off" : "on") : eph;
  const agyPart =
    team.agyAutoApproveHq2Tools === "on" || team.agyAutoApproveHq2Tools === "off"
      ? ` · agy & grok hq2 tools ${team.agyAutoApproveHq2Tools}`
      : "";
  const long = `Helpers ${active} of ${perTeam} active · helper effort ${effort} · helpers may use subagents: ${subagents}${agyPart}`;
  if (displayWidth(long) <= width) return long;
  const short = `Helpers ${active} of ${perTeam} active · effort ${effort} · subagents ${subagents}${agyPart}`;
  return truncateToWidth(short, Math.max(1, width));
}

export interface SettingsModalProps {
  initialSection?: SettingsSection;
  initialFocus?: "nav" | "content";
  cwd: string;
  repoRoot?: string;
  height?: number;
  harnesses: HarnessProbeResult[];
  defaultHarness?: HarnessId;
  assistant?: AssistantStateSnapshot;
  boardAuth?: BoardAuthStatus;
  templates: AllTemplatesResult;
  plugins: InstalledPluginStatus[];
  hosts: HostRuntimeState[];
  onUpdateConfig(params: UpdateHq2ConfigParams): Promise<void>;
  onRefreshHarnesses?(): Promise<HarnessProbeResult[] | void>;
  loadBoardStatus(): Promise<BoardAuthStatus>;
  onRunVercelLogin(): Promise<void>;
  onConfigureBoard(params: ConfigureBoardParams): Promise<BoardAuthStatus>;
  onEditTemplate(params: { kind: "team" | "system"; name: string; scope: "user" | "repo"; repoRoot?: string }): Promise<void>;
  onResetTemplate(params: { kind: "team" | "system"; name: string; scope: "user" | "repo"; repoRoot?: string }): Promise<void>;
  onRefreshTemplates(): Promise<void>;
  onTogglePlugin(id: string, enabled: boolean): Promise<void>;
  onRemovePlugin(id: string): Promise<void>;
  onInstallPlugin(spec: string): Promise<void>;
  onAddHost(host: HostConfig): Promise<void>;
  onRemoveHost(alias: string): Promise<void>;
  /**
   * Called after an Appearance change has been persisted (`saveTuiPrefs`) and applied
   * (`applyTheme` / `setReducedMotion`) with the persisted `tui.json` prefs, so the host can re-render.
   */
  onAppearanceChange?: (prefs: TuiPrefs) => void;
  /** Effective local analytics state from daemon snapshot (default true). */
  analyticsEnabled?: boolean;
  /** True when the running daemon's analytics state is pinned by HQ2_ANALYTICS. */
  analyticsEnvPinned?: boolean;
  /** Global Antigravity auto-approve built-in hq2 coordination MCP tools setting (default: true). */
  agyAutoApproveHq2Tools?: boolean;
  /** Opt-in Jev mention hints enabled state from daemon snapshot (default: false). */
  mentionSuggestionsEnabled?: boolean;
  /** Scope for Jev mention hints from daemon snapshot (default: "all_and_peers"). */
  mentionSuggestionsScope?: MentionSuggestionsScope;
  /** True when TYPESAFE_API_KEY or JEV_API_KEY is detected in daemon environment. */
  mentionSuggestionsHasKey?: boolean;
  /** Point-person ranking configuration from workspace state. */
  pointPersonRanking?: PointPersonRankingConfig;
  /** Saves updated point-person ranking configuration (`workspace.updatePointPersonRanking`). */
  onUpdatePointPersonRanking?: (next: PointPersonRankingConfig) => Promise<void>;
  /** Shared quota states for live coverage preview in Point person settings. */
  harnessQuotas?: Record<string, HarnessQuotaState>;
  /** Quota bucket keys currently undergoing a post-reset recovery probe. */
  probingQuotaKeys?: string[];
  /** Effective quota settings (`snapshot.quotaConfig`). */
  quotaConfig?: QuotaConfig;
  /** Effective notifications summary (`snapshot.notificationsConfig`). */
  notificationsConfig?: DaemonSnapshot["notificationsConfig"];
  /** Live off-switch for phone / plugin single-action approvals (`snapshot.pluginApprovalsEnabled`). */
  pluginApprovalsEnabled?: boolean;
  /** Optional allowlist of team IDs for phone / plugin approvals (`snapshot.pluginApprovalTeamIds`). */
  pluginApprovalTeamIds?: string[];
  /** Paired external human actor IDs (`snapshot.pairedHumanActorIds`). */
  pairedHumanActorIds?: string[];
  /** Paired external human handles (`snapshot.pairedHumanHandles`). */
  pairedHumanHandles?: string[];
  /** Trusted external sync principals (`snapshot.trustedSyncPrincipals`). */
  trustedSyncPrincipals?: string[];
  /** Slack-synced Board channels (`snapshot.slackSyncedChannels`). */
  slackSyncedChannels?: string[];
  /** Effective Board polling interval in ms (`snapshot.boardPollIntervalMs`). */
  boardPollIntervalMs?: number;
  /** Effective Board chatter limit (`snapshot.chatterLimit`). */
  chatterLimit?: { maxWakeups: number; windowMs: number };
  /** Custom callsign pool (`snapshot.callsigns`). */
  callsigns?: string[];
  /** Saves live phone / plugin approvals toggle and team allowlist (`config.setPluginApprovals`). */
  onSetPluginApprovals?: (params: SetPluginApprovalsParams) => Promise<PluginApprovalConfig | void>;
  /** Saves paired external human actor IDs, handles, and trusted principals (`config.setPairedHumans`). */
  onSetPairedHumans?: (
    params: SetPairedHumansParams,
  ) => Promise<{ actorIds: string[]; handles: string[]; trustedPrincipals: string[] } | void>;
  /** Saves Slack-synced Board channels (`config.setSlackSyncedChannels`). */
  onSetSlackSyncedChannels?: (
    params: SetSlackSyncedChannelsParams,
  ) => Promise<{ channels: string[] } | void>;
  /** Authorizes or revokes push notifications for a session (`session.setNotificationsAllowed`). */
  onSetNotificationsAllowed?: (target: string, allowed: boolean) => Promise<unknown>;
  /** Runs an operator plugin CLI command (`plugin.cli`) for installed plugin settings (e.g. Slack). */
  onRunPluginCli?: (
    subcommand: string,
    args: string[],
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Groups listed alongside Teams for manual point-person selection. */
  groups?: GroupChat[];
  /** Saved manual point-person overrides keyed by conversationId. */
  pointPersonByConversation?: Record<string, string>;
  /** Sets or clears manual point-person override (`workspace.setPointPerson`). */
  onSetPointPerson?: (conversationId: string, sessionId: string | null) => Promise<void>;
  /** Initial sub-tab when opening Board settings (`"connection"` | `"routing"`). */
  initialBoardSubTab?: "connection" | "routing";
  /** Initial sub-tab when opening Plugins settings (`"installed"` | `"integrations"`). */
  initialPluginsSubTab?: "installed" | "integrations";
  /** Optional preloaded Slack status for isolated tests. */
  initialSlackStatus?: SlackSettingsStatus | null;
  /** True when running in preview mode (disables operator viewer preference writes). */
  previewMode?: boolean;
  /** Optional custom viewer-surface reader/writer for isolated tests. */
  viewerSurfaceInfo?: { surface: ViewerSurface; source: ViewerSurfaceSource; saved?: ViewerSurface };
  onChangeViewerSurface?: (next: ViewerSurface | null) => void;
  /** Optional custom ide2 binary path reader/writer for isolated tests. */
  ide2BinInfo?: { ide2Bin?: string; envPinnedBy?: string };
  onChangeIde2Bin?: (next: string | null) => void;
  /** Teams listed in the Teams section (`snapshot.teams`). */
  teams?: Team[];
  /** Sessions for live preview in the Agent prompt section (`snapshot.sessions`). */
  sessions?: AgentSession[];
  /** Loads the exact rendered system prompt for a session (daemon RPC `session.getSystemPrompt`). */
  loadSystemPromptPreview?: (sessionId: string) => Promise<RenderedSystemPromptPreview>;
  /** Restarts running persistent agents so edited system prompt takes effect. */
  onRestartAgentsForPrompt?: () => Promise<RestartAgentsForPromptResult>;
  /**
   * Opens Team Settings for a team (↵ on a Teams row). When absent, the Teams section is hidden.
   */
  onOpenTeamSettings?: (team: Team) => void;
  onClose(): void;
}

const THEME_NAMES = Object.keys(THEMES) as ThemeName[];

const THEME_NOTES: Record<ThemeName, string> = {
  obsidian: "default",
  "high-contrast": "brighter text & rules",
  soft: "gentler surfaces & ink",
};

const APPEARANCE_FIELD_COUNT = 8;
const POINT_PERSON_FIELD_COUNT = 3;
const QUOTA_FIELD_COUNT = 5;
const NOTIFICATIONS_FIELD_COUNT = 7;
const BOARD_ROUTING_FIELD_COUNT = 7;

function envFlagSet(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return ["1", "true", "yes", "on", "0", "false", "no", "off"].includes(v);
}

/** Which appearance prefs are currently pinned by an environment override (env always wins over `tui.json`). */
export function appearanceEnvPins(env: NodeJS.ProcessEnv = process.env): {
  theme?: string;
  mouse?: string;
  reducedMotion?: string;
  analytics?: string;
  viewerSurface?: string;
  ide2Bin?: string;
} {
  const out: {
    theme?: string;
    mouse?: string;
    reducedMotion?: string;
    analytics?: string;
    viewerSurface?: string;
    ide2Bin?: string;
  } = {};
  if (env.HQ2_THEME?.trim()) out.theme = "HQ2_THEME";
  if (envFlagSet(env.HQ2_MOUSE)) out.mouse = "HQ2_MOUSE";
  if (envFlagSet(env.HQ2_REDUCED_MOTION)) out.reducedMotion = "HQ2_REDUCED_MOTION";
  if (parseAnalyticsEnvOverride(env).set) out.analytics = "HQ2_ANALYTICS";
  if (env.HQ2_VIEWER_SURFACE?.trim()) out.viewerSurface = "HQ2_VIEWER_SURFACE";
  if (env.HQ2_IDE2_BIN?.trim()) out.ide2Bin = "HQ2_IDE2_BIN";
  else if (env.IDE2_BIN?.trim()) out.ide2Bin = "IDE2_BIN";
  return out;
}

export function SettingsModal(props: SettingsModalProps) {
  const app = useApp();
  const { columns, rows } = useWindowSize();
  const sections = props.onOpenTeamSettings ? ALL_SECTIONS : ALL_SECTIONS.filter((s) => s.id !== "teams");
  const teams = props.teams ?? [];
  const activeHelpersByTeam = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of props.sessions ?? []) {
      if (s.kind === "work" && s.work && s.work.state !== "done" && s.teamId) {
        counts.set(s.teamId, (counts.get(s.teamId) ?? 0) + 1);
      }
    }
    return counts;
  }, [props.sessions]);
  const initialIdx = Math.max(
    0,
    sections.findIndex((s) => s.id === (props.initialSection ?? "assistant")),
  );
  const [sectionIdx, setSectionIdx] = useState(initialIdx);
  const sectionIdxRef = useRef(initialIdx);
  const initFocus = props.initialFocus ?? "content";
  const [focusPane, setFocusPane] = useState<"nav" | "content">(initFocus);
  const focusPaneRef = useRef<"nav" | "content">(initFocus);

  const installedHarnesses = props.harnesses.filter((h) => h.available);
  const harnessOptions: Array<HarnessId | null> = [
    null,
    ...installedHarnesses.map((h) => h.id),
  ];
  // Preserve currently configured harness even if probe list is empty in a test/mock
  const curConfiguredHarness = props.assistant?.config.harness;
  if (curConfiguredHarness && !harnessOptions.includes(curConfiguredHarness)) {
    harnessOptions.push(curConfiguredHarness);
  }
  const defaultHarnessOptions: Array<HarnessId | null> = [
    null,
    ...installedHarnesses.map((h) => h.id),
  ];
  if (props.defaultHarness && !defaultHarnessOptions.includes(props.defaultHarness)) {
    defaultHarnessOptions.push(props.defaultHarness);
  }

  const initHarnessIdx = Math.max(
    0,
    harnessOptions.indexOf(
      props.assistant?.config.enabled === false ? null : (props.assistant?.config.harness ?? null),
    ),
  );
  const initEffortIdx = Math.max(0, EFFORT_CYCLE.indexOf(props.assistant?.config.effort));
  const initPolicyIdx = Math.max(
    0,
    POLICY_CYCLE.indexOf(props.assistant?.config.codeEditPolicy ?? "ask"),
  );
  const initDefaultHarnessIdx = Math.max(
    0,
    defaultHarnessOptions.indexOf(props.defaultHarness ?? null),
  );

  const [assistantHarnessIdx, setAssistantHarnessIdx] = useState(initHarnessIdx);
  const assistantHarnessIdxRef = useRef(initHarnessIdx);
  const [modelText, setModelText] = useState(props.assistant?.config.model ?? "");
  const modelTextRef = useRef(props.assistant?.config.model ?? "");
  const [effortIdx, setEffortIdx] = useState(initEffortIdx);
  const effortIdxRef = useRef(initEffortIdx);
  const [policyIdx, setPolicyIdx] = useState(initPolicyIdx);
  const policyIdxRef = useRef(initPolicyIdx);
  const [sourcePathText, setSourcePathText] = useState(props.assistant?.config.sourceRepoPath ?? "");
  const sourcePathTextRef = useRef(props.assistant?.config.sourceRepoPath ?? "");
  const [bugRepoText, setBugRepoText] = useState(props.assistant?.config.bugReportRepo ?? "");
  const bugRepoTextRef = useRef(props.assistant?.config.bugReportRepo ?? "");
  const [defaultHarnessIdx, setDefaultHarnessIdx] = useState(initDefaultHarnessIdx);
  const defaultHarnessIdxRef = useRef(initDefaultHarnessIdx);
  const initCallsignsText = (props.callsigns ?? []).join(", ");
  const [callsignsText, setCallsignsText] = useState(initCallsignsText);
  const callsignsTextRef = useRef(initCallsignsText);
  const [assistantField, setAssistantField] = useState(0);
  const assistantFieldRef = useRef(0);
  const [saving, setSaving] = useState(false);
  const [refreshingHarnesses, setRefreshingHarnesses] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshDetectedHarnesses = () => {
    if (!props.onRefreshHarnesses || refreshingHarnesses) return;
    setRefreshingHarnesses(true);
    setError(null);
    setStatusMsg("Scanning PATH for coding CLIs…");
    void props
      .onRefreshHarnesses()
      .then((res) => {
        const list = Array.isArray(res) ? res : props.harnesses;
        const count = list.filter((h) => h.available).length;
        setStatusMsg(
          count > 0
            ? `Refreshed CLIs (${count} installed: ${list.filter((h) => h.available).map((h) => h.id).join(", ")})`
            : "Refreshed CLIs — none detected on PATH yet.",
        );
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        setRefreshingHarnesses(false);
      });
  };

  const ASSISTANT_FIELD_COUNT = 9;
  const activeSection = sections[sectionIdx]?.id ?? "assistant";

  const updateSectionIdx = (next: number) => {
    const norm = ((next % sections.length) + sections.length) % sections.length;
    sectionIdxRef.current = norm;
    setSectionIdx(norm);
    setStatusMsg(null);
    setError(null);
  };
  const updateFocusPane = (next: "nav" | "content") => {
    focusPaneRef.current = next;
    setFocusPane(next);
  };
  const updateAssistantField = (next: number) => {
    const norm = ((next % ASSISTANT_FIELD_COUNT) + ASSISTANT_FIELD_COUNT) % ASSISTANT_FIELD_COUNT;
    assistantFieldRef.current = norm;
    setAssistantField(norm);
  };

  const modelInputRef = useRef<InputRenderable | null>(null);
  const sourcePathInputRef = useRef<InputRenderable | null>(null);
  const bugRepoInputRef = useRef<InputRenderable | null>(null);
  const callsignsInputRef = useRef<InputRenderable | null>(null);

  const getLiveModelText = () =>
    modelInputRef.current && !modelInputRef.current.isDestroyed && modelInputRef.current.focused
      ? modelInputRef.current.value
      : modelTextRef.current;
  const getLiveSourcePathText = () =>
    sourcePathInputRef.current && !sourcePathInputRef.current.isDestroyed && sourcePathInputRef.current.focused
      ? sourcePathInputRef.current.value
      : sourcePathTextRef.current;
  const getLiveBugRepoText = () =>
    bugRepoInputRef.current && !bugRepoInputRef.current.isDestroyed && bugRepoInputRef.current.focused
      ? bugRepoInputRef.current.value
      : bugRepoTextRef.current;
  const getLiveCallsignsText = () =>
    callsignsInputRef.current && !callsignsInputRef.current.isDestroyed && callsignsInputRef.current.focused
      ? callsignsInputRef.current.value
      : callsignsTextRef.current;

  const saveAssistantSettings = () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    const chosenHarness = harnessOptions[assistantHarnessIdxRef.current] ?? null;
    const chosenEffort = EFFORT_CYCLE[effortIdxRef.current];
    const chosenPolicy = POLICY_CYCLE[policyIdxRef.current] ?? "ask";
    const chosenDefaultHarness = defaultHarnessOptions[defaultHarnessIdxRef.current] ?? null;
    const rawCallsigns = getLiveCallsignsText();
    const callsignsList = parseCommaList(rawCallsigns);
    const includeCallsigns =
      rawCallsigns.trim() !== initCallsignsText.trim() || (props.callsigns?.length ?? 0) > 0;

    void props
      .onUpdateConfig({
        defaultHarness: chosenDefaultHarness,
        agyAutoApproveHq2Tools: agyAutoApproveOnRef.current,
        ...(includeCallsigns ? { callsigns: callsignsList.length > 0 ? callsignsList : null } : {}),
        assistant: {
          enabled: chosenHarness !== null,
          harness: chosenHarness ?? ("" as HarnessId),
          model: getLiveModelText().trim(),
          effort: chosenEffort,
          codeEditPolicy: chosenPolicy,
          sourceRepoPath: getLiveSourcePathText().trim(),
          bugReportRepo: getLiveBugRepoText().trim(),
        },
      })
      .then(() => {
        setStatusMsg(
          chosenHarness
            ? `Saved — Assistant harness: ${chosenHarness} (policy: ${chosenPolicy})`
            : "Saved — Assistant disabled",
        );
        setSaving(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      });
  };

  // ── Appearance (client-local `tui.json`, never sent to hq2d) ──────────────────────────────────
  const [appearance] = useState(() => loadTuiPrefs());
  const envPins = useMemo(() => appearanceEnvPins(), []);
  const analyticsPinnedBy = envPins.analytics ?? (props.analyticsEnvPinned ? "HQ2_ANALYTICS (daemon)" : undefined);
  const initThemeIdx = Math.max(0, THEME_NAMES.indexOf(isThemeName(appearance.theme) ? appearance.theme : "obsidian"));
  const [themeIdx, setThemeIdx] = useState(initThemeIdx);
  const themeIdxRef = useRef(initThemeIdx);
  const [mouseOn, setMouseOn] = useState(appearance.mouse);
  const mouseOnRef = useRef(appearance.mouse);
  const [reducedOn, setReducedOn] = useState(appearance.reducedMotion);
  const reducedOnRef = useRef(appearance.reducedMotion);
  const initialAnalyticsEnabled = useMemo(
    () =>
      props.analyticsEnvPinned && props.analyticsEnabled !== undefined
        ? props.analyticsEnabled
        : getAnalyticsStatus({ configEnabled: props.analyticsEnabled }).enabled,
    [],
  );
  const [analyticsOn, setAnalyticsOn] = useState(initialAnalyticsEnabled);
  const analyticsOnRef = useRef(initialAnalyticsEnabled);
  const initialMentionSuggestionsEnabled = Boolean(props.mentionSuggestionsEnabled);
  const [mentionSuggestionsOn, setMentionSuggestionsOn] = useState(initialMentionSuggestionsEnabled);
  const mentionSuggestionsOnRef = useRef(initialMentionSuggestionsEnabled);
  const initialMentionSuggestionsScope: MentionSuggestionsScope =
    props.mentionSuggestionsScope === "all_only" ? "all_only" : "all_and_peers";
  const [mentionSuggestionsScope, setMentionSuggestionsScope] = useState<MentionSuggestionsScope>(
    initialMentionSuggestionsScope,
  );
  const mentionSuggestionsScopeRef = useRef<MentionSuggestionsScope>(initialMentionSuggestionsScope);
  const mentionSuggestionsHasKey =
    props.mentionSuggestionsHasKey !== undefined
      ? props.mentionSuggestionsHasKey
      : jevAvailable();
  const initialAgyAutoApprove = props.agyAutoApproveHq2Tools !== false;
  const [agyAutoApproveOn, setAgyAutoApproveOn] = useState(initialAgyAutoApprove);
  const agyAutoApproveOnRef = useRef(initialAgyAutoApprove);
  const initialViewerInfo = useMemo(
    () => props.viewerSurfaceInfo ?? readOperatorViewerSurface(),
    [],
  );
  const initViewerChoice: ViewerSurface | null =
    initialViewerInfo.source === "preference"
      ? initialViewerInfo.surface
      : initialViewerInfo.source === "env"
        ? initialViewerInfo.surface
        : (initialViewerInfo.saved ?? null);
  const [viewerSurfaceChoice, setViewerSurfaceChoice] = useState<ViewerSurface | null>(initViewerChoice);
  const viewerSurfaceChoiceRef = useRef<ViewerSurface | null>(initViewerChoice);
  const viewerSurfacePinnedBy =
    envPins.viewerSurface ?? (initialViewerInfo.source === "env" ? "HQ2_VIEWER_SURFACE" : undefined);

  const initialIde2Info = useMemo(() => {
    if (props.ide2BinInfo) return props.ide2BinInfo;
    const envPin = process.env.HQ2_IDE2_BIN?.trim()
      ? "HQ2_IDE2_BIN"
      : process.env.IDE2_BIN?.trim()
        ? "IDE2_BIN"
        : undefined;
    const fileVal = readOperatorViewerIde2Bin().ide2Bin;
    return {
      ide2Bin: process.env.HQ2_IDE2_BIN?.trim() || process.env.IDE2_BIN?.trim() || fileVal || "",
      envPinnedBy: envPin,
    };
  }, []);
  const ide2BinPinnedBy = envPins.ide2Bin ?? initialIde2Info.envPinnedBy;
  const [ide2BinText, setIde2BinText] = useState(initialIde2Info.ide2Bin ?? "");
  const ide2BinTextRef = useRef(initialIde2Info.ide2Bin ?? "");
  const ide2BinInputRef = useRef<InputRenderable | null>(null);
  const getLiveIde2BinText = () =>
    ide2BinInputRef.current && !ide2BinInputRef.current.isDestroyed && ide2BinInputRef.current.focused
      ? ide2BinInputRef.current.value
      : ide2BinTextRef.current;

  const [appearanceField, setAppearanceField] = useState(0);
  const appearanceFieldRef = useRef(0);

  const updateAppearanceField = (next: number) => {
    const norm = ((next % APPEARANCE_FIELD_COUNT) + APPEARANCE_FIELD_COUNT) % APPEARANCE_FIELD_COUNT;
    appearanceFieldRef.current = norm;
    setAppearanceField(norm);
  };

  const saveIde2BinPref = (overrideClear = false) => {
    if (ide2BinPinnedBy) {
      setStatusMsg(null);
      setError(`ide2 path is pinned by ${ide2BinPinnedBy} — unset it to change it here.`);
      return;
    }
    if (!props.onChangeIde2Bin && (props.previewMode || isPreviewHq2Home())) {
      setStatusMsg(null);
      setError("Refused to modify viewer.json from Preview mode — use HQ2_IDE2_BIN instead.");
      return;
    }
    const raw = overrideClear ? "" : getLiveIde2BinText().trim();
    try {
      if (!raw) {
        if (props.onChangeIde2Bin) props.onChangeIde2Bin(null);
        else writeOperatorViewerIde2Bin(null);
        ide2BinTextRef.current = "";
        setIde2BinText("");
        setError(null);
        setStatusMsg("Cleared ide2 binary path in viewer.json");
      } else {
        if (!props.onChangeIde2Bin) {
          const checked = validateIde2BinPath(raw);
          if (!checked.ok) {
            setStatusMsg(null);
            setError(checked.error);
            return;
          }
          writeOperatorViewerIde2Bin(checked.absPath);
          ide2BinTextRef.current = checked.absPath;
          setIde2BinText(checked.absPath);
        } else {
          props.onChangeIde2Bin(raw);
          ide2BinTextRef.current = raw;
          setIde2BinText(raw);
        }
        setError(null);
        setStatusMsg(`Saved ide2 binary path (${ide2BinTextRef.current})`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // ── Point person ranking ──────────────────────────────────────────────────────────────────────
  const baseRanking = props.pointPersonRanking ?? DEFAULT_POINT_PERSON_RANKING;
  const initCriteriaOrder = normalizeCriteriaOrder(baseRanking);
  const initCriteriaIdx = Math.max(
    0,
    CRITERIA_PRESETS.findIndex((p) => p.join(",") === initCriteriaOrder.join(",")),
  );
  const [ppCriteriaIdx, setPpCriteriaIdx] = useState(initCriteriaIdx);
  const ppCriteriaIdxRef = useRef(initCriteriaIdx);
  const [ppFamilyOrder, setPpFamilyOrder] = useState<ModelFamily[]>([...baseRanking.familyOrder]);
  const ppFamilyOrderRef = useRef<ModelFamily[]>([...baseRanking.familyOrder]);
  const [ppFamilySlotIdx, setPpFamilySlotIdx] = useState(0);
  const ppFamilySlotIdxRef = useRef(0);
  const initSmallPatternsText = baseRanking.smallModelPatterns.join(", ");
  const [ppSmallPatternsText, setPpSmallPatternsText] = useState(initSmallPatternsText);
  const ppSmallPatternsTextRef = useRef(initSmallPatternsText);
  const ppSmallPatternsInputRef = useRef<InputRenderable | null>(null);
  const getLiveSmallPatternsText = () =>
    ppSmallPatternsInputRef.current &&
    !ppSmallPatternsInputRef.current.isDestroyed &&
    ppSmallPatternsInputRef.current.focused
      ? ppSmallPatternsInputRef.current.value
      : ppSmallPatternsTextRef.current;
  const [ppField, setPpField] = useState(0);
  const ppFieldRef = useRef(0);

  const updatePpField = (next: number) => {
    const norm = ((next % POINT_PERSON_FIELD_COUNT) + POINT_PERSON_FIELD_COUNT) % POINT_PERSON_FIELD_COUNT;
    ppFieldRef.current = norm;
    setPpField(norm);
  };

  const swapPpFamily = (dir: -1 | 1) => {
    const cur = [...ppFamilyOrderRef.current];
    if (cur.length < 2) return;
    const idx = Math.max(0, Math.min(ppFamilySlotIdxRef.current, cur.length - 1));
    const target = idx + dir;
    if (target < 0 || target >= cur.length) return;
    const tmp = cur[idx]!;
    cur[idx] = cur[target]!;
    cur[target] = tmp;
    ppFamilyOrderRef.current = cur;
    ppFamilySlotIdxRef.current = target;
    setPpFamilyOrder(cur);
    setPpFamilySlotIdx(target);
  };

  const buildDraftPointPersonRanking = (): PointPersonRankingConfig => {
    const criteriaOrder = CRITERIA_PRESETS[ppCriteriaIdxRef.current] ?? CRITERIA_PRESETS[0]!;
    const parsedSmall = parseCommaList(getLiveSmallPatternsText()).map((s) => s.toLowerCase());
    return {
      primaryOrder: criteriaOrder[0] === "size" ? "size-first" : "family-first",
      criteriaOrder: [...criteriaOrder],
      familyOrder: [...ppFamilyOrderRef.current],
      smallModelPatterns: parsedSmall.length > 0 ? parsedSmall : [...DEFAULT_POINT_PERSON_RANKING.smallModelPatterns],
    };
  };

  const savePointPersonSettings = () => {
    if (saving) return;
    if (!props.onUpdatePointPersonRanking) {
      setError("Updating point person ranking is unavailable in this backend.");
      return;
    }
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    const next = buildDraftPointPersonRanking();
    void props
      .onUpdatePointPersonRanking(next)
      .then(() => {
        setStatusMsg(`Saved point person ranking (${next.criteriaOrder.join(" → ")})`);
        setSaving(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      });
  };

  // ── Quota settings ────────────────────────────────────────────────────────────────────────────
  const initQuotaEnabled = props.quotaConfig?.enabled !== false;
  const initQuotaWarn = props.quotaConfig?.warningThresholdPct ?? 90;
  const initQuotaBuffer = props.quotaConfig?.resetBufferSeconds ?? 30;
  const initQuotaNotify = props.quotaConfig?.notifyTeamChannel !== false;
  const initQuotaAutoResume = props.quotaConfig?.autoResumeOnReset !== false;
  const [quotaEnabled, setQuotaEnabled] = useState(initQuotaEnabled);
  const quotaEnabledRef = useRef(initQuotaEnabled);
  const [quotaWarnPct, setQuotaWarnPct] = useState(initQuotaWarn);
  const quotaWarnPctRef = useRef(initQuotaWarn);
  const [quotaResetBufSec, setQuotaResetBufSec] = useState(initQuotaBuffer);
  const quotaResetBufSecRef = useRef(initQuotaBuffer);
  const [quotaNotifyTeam, setQuotaNotifyTeam] = useState(initQuotaNotify);
  const quotaNotifyTeamRef = useRef(initQuotaNotify);
  const [quotaAutoResume, setQuotaAutoResume] = useState(initQuotaAutoResume);
  const quotaAutoResumeRef = useRef(initQuotaAutoResume);
  const [quotaField, setQuotaField] = useState(0);
  const quotaFieldRef = useRef(0);

  const updateQuotaField = (next: number) => {
    const norm = ((next % QUOTA_FIELD_COUNT) + QUOTA_FIELD_COUNT) % QUOTA_FIELD_COUNT;
    quotaFieldRef.current = norm;
    setQuotaField(norm);
  };

  const saveQuotaSettings = () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    void props
      .onUpdateConfig({
        quota: {
          enabled: quotaEnabledRef.current,
          warningThresholdPct: quotaWarnPctRef.current,
          resetBufferSeconds: quotaResetBufSecRef.current,
          notifyTeamChannel: quotaNotifyTeamRef.current,
          autoResumeOnReset: quotaAutoResumeRef.current,
        },
      })
      .then(() => {
        setStatusMsg(
          `Saved quota settings (warning ${quotaWarnPctRef.current}%, buffer ${quotaResetBufSecRef.current}s)`,
        );
        setSaving(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      });
  };

  // ── Notifications (server/topic/write-only token, macOS banner, rate limit, per-agent allow/revoke) ──
  const initNotifEnabled = props.notificationsConfig?.enabled !== false;
  const initNotifMacos = props.notificationsConfig?.macosBanner !== false;
  const initNotifMaxPerHour = props.notificationsConfig?.maxPerHour ?? 5;
  const initNtfyServer = props.notificationsConfig?.ntfyServer ?? "https://ntfy.sh";
  const initNtfyTopic = props.notificationsConfig?.ntfyTopic ?? "";
  const [notifEnabled, setNotifEnabled] = useState(initNotifEnabled);
  const notifEnabledRef = useRef(initNotifEnabled);
  const [notifMacos, setNotifMacos] = useState(initNotifMacos);
  const notifMacosRef = useRef(initNotifMacos);
  const [notifMaxPerHour, setNotifMaxPerHour] = useState(initNotifMaxPerHour);
  const notifMaxPerHourRef = useRef(initNotifMaxPerHour);
  const [ntfyServerText, setNtfyServerText] = useState(initNtfyServer);
  const ntfyServerTextRef = useRef(initNtfyServer);
  const [ntfyTopicText, setNtfyTopicText] = useState(initNtfyTopic);
  const ntfyTopicTextRef = useRef(initNtfyTopic);
  // Write-only token input: NEVER pre-populated with stored token; empty leaves stored token intact.
  const [ntfyTokenText, setNtfyTokenText] = useState("");
  const ntfyTokenTextRef = useRef("");
  const [ntfyHasToken, setNtfyHasToken] = useState(Boolean(props.notificationsConfig?.hasToken));
  const ntfyServerInputRef = useRef<InputRenderable | null>(null);
  const ntfyTopicInputRef = useRef<InputRenderable | null>(null);
  const ntfyTokenInputRef = useRef<InputRenderable | null>(null);
  const getLiveNtfyServer = () =>
    ntfyServerInputRef.current && !ntfyServerInputRef.current.isDestroyed && ntfyServerInputRef.current.focused
      ? ntfyServerInputRef.current.value
      : ntfyServerTextRef.current;
  const getLiveNtfyTopic = () =>
    ntfyTopicInputRef.current && !ntfyTopicInputRef.current.isDestroyed && ntfyTopicInputRef.current.focused
      ? ntfyTopicInputRef.current.value
      : ntfyTopicTextRef.current;
  const getLiveNtfyToken = () =>
    ntfyTokenInputRef.current && !ntfyTokenInputRef.current.isDestroyed && ntfyTokenInputRef.current.focused
      ? ntfyTokenInputRef.current.value
      : ntfyTokenTextRef.current;

  const notifSessions = useMemo(
    () => (props.sessions ?? []).filter((s) => s.kind !== "assistant" && s.kind !== "work"),
    [props.sessions],
  );
  const [notifAgentIdx, setNotifAgentIdx] = useState(0);
  const notifAgentIdxRef = useRef(0);
  const [notifAllowedOverrides, setNotifAllowedOverrides] = useState<Record<string, boolean>>({});
  const [notifField, setNotifField] = useState(0);
  const notifFieldRef = useRef(0);

  const updateNotifField = (next: number) => {
    const norm = ((next % NOTIFICATIONS_FIELD_COUNT) + NOTIFICATIONS_FIELD_COUNT) % NOTIFICATIONS_FIELD_COUNT;
    notifFieldRef.current = norm;
    setNotifField(norm);
  };

  const toggleNotifAgentAllowed = () => {
    const s = notifSessions[Math.min(notifAgentIdxRef.current, Math.max(0, notifSessions.length - 1))];
    if (!s) return;
    const current = notifAllowedOverrides[s.id] ?? Boolean(s.notificationsAllowed);
    const next = !current;
    setNotifAllowedOverrides((prev) => ({ ...prev, [s.id]: next }));
    setError(null);
    setStatusMsg(null);
    if (!props.onSetNotificationsAllowed) {
      setStatusMsg(`${s.name} notifications ${next ? "allowed" : "revoked"}`);
      return;
    }
    void props
      .onSetNotificationsAllowed(s.id, next)
      .then(() => {
        setStatusMsg(`${next ? "Allowed" : "Revoked"} push notifications for ${s.name}`);
      })
      .catch((err) => {
        setNotifAllowedOverrides((prev) => ({ ...prev, [s.id]: current }));
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  const saveNotificationsSettings = () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    const server = getLiveNtfyServer().trim();
    const topic = getLiveNtfyTopic().trim();
    const newToken = getLiveNtfyToken().trim();
    const includeNtfy =
      server !== initNtfyServer.trim() ||
      topic !== initNtfyTopic.trim() ||
      newToken.length > 0;

    void props
      .onUpdateConfig({
        notifications: {
          enabled: notifEnabledRef.current,
          macosBanner: notifMacosRef.current,
          rateLimit: { maxPerHour: notifMaxPerHourRef.current },
          ...(includeNtfy
            ? {
                ntfy: {
                  server,
                  topic,
                  ...(newToken ? { token: newToken } : {}),
                },
              }
            : {}),
        },
      })
      .then(() => {
        if (newToken) {
          ntfyTokenTextRef.current = "";
          setNtfyTokenText("");
          setNtfyHasToken(true);
        }
        setStatusMsg(
          `Saved notifications (${notifEnabledRef.current ? "on" : "off"}, max ${notifMaxPerHourRef.current}/hr${newToken ? ", token updated" : ""})`,
        );
        setSaving(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      });
  };

  // ── Board Routing & Sync sub-tab (polling, chatter limit, paired humans, synced channels) ────
  const [boardSubTab, setBoardSubTab] = useState<"connection" | "routing">(
    props.initialBoardSubTab ?? "connection",
  );
  const boardSubTabRef = useRef<"connection" | "routing">(props.initialBoardSubTab ?? "connection");
  const setBoardTab = (next: "connection" | "routing") => {
    boardSubTabRef.current = next;
    setBoardSubTab(next);
    setStatusMsg(null);
    setError(null);
  };
  const [boardPollMs, setBoardPollMs] = useState(props.boardPollIntervalMs ?? 2000);
  const boardPollMsRef = useRef(props.boardPollIntervalMs ?? 2000);
  const [chatterMax, setChatterMax] = useState(props.chatterLimit?.maxWakeups ?? 8);
  const chatterMaxRef = useRef(props.chatterLimit?.maxWakeups ?? 8);
  const [chatterWindowMs, setChatterWindowMs] = useState(props.chatterLimit?.windowMs ?? 300_000);
  const chatterWindowMsRef = useRef(props.chatterLimit?.windowMs ?? 300_000);
  const [pairedActorsText, setPairedActorsText] = useState((props.pairedHumanActorIds ?? []).join(", "));
  const pairedActorsTextRef = useRef((props.pairedHumanActorIds ?? []).join(", "));
  const [pairedHandlesText, setPairedHandlesText] = useState((props.pairedHumanHandles ?? []).join(", "));
  const pairedHandlesTextRef = useRef((props.pairedHumanHandles ?? []).join(", "));
  const [trustedPrincipalsText, setTrustedPrincipalsText] = useState(
    (props.trustedSyncPrincipals ?? []).join(", "),
  );
  const trustedPrincipalsTextRef = useRef((props.trustedSyncPrincipals ?? []).join(", "));
  const [slackChannelsText, setSlackChannelsText] = useState((props.slackSyncedChannels ?? []).join(", "));
  const slackChannelsTextRef = useRef((props.slackSyncedChannels ?? []).join(", "));
  const pairedActorsInputRef = useRef<InputRenderable | null>(null);
  const pairedHandlesInputRef = useRef<InputRenderable | null>(null);
  const trustedPrincipalsInputRef = useRef<InputRenderable | null>(null);
  const slackChannelsInputRef = useRef<InputRenderable | null>(null);
  const getLivePairedActors = () =>
    pairedActorsInputRef.current && !pairedActorsInputRef.current.isDestroyed && pairedActorsInputRef.current.focused
      ? pairedActorsInputRef.current.value
      : pairedActorsTextRef.current;
  const getLivePairedHandles = () =>
    pairedHandlesInputRef.current && !pairedHandlesInputRef.current.isDestroyed && pairedHandlesInputRef.current.focused
      ? pairedHandlesInputRef.current.value
      : pairedHandlesTextRef.current;
  const getLiveTrustedPrincipals = () =>
    trustedPrincipalsInputRef.current &&
    !trustedPrincipalsInputRef.current.isDestroyed &&
    trustedPrincipalsInputRef.current.focused
      ? trustedPrincipalsInputRef.current.value
      : trustedPrincipalsTextRef.current;
  const getLiveSlackChannels = () =>
    slackChannelsInputRef.current &&
    !slackChannelsInputRef.current.isDestroyed &&
    slackChannelsInputRef.current.focused
      ? slackChannelsInputRef.current.value
      : slackChannelsTextRef.current;
  const [boardRoutingField, setBoardRoutingField] = useState(0);
  const boardRoutingFieldRef = useRef(0);
  const updateBoardRoutingField = (next: number) => {
    const norm = ((next % BOARD_ROUTING_FIELD_COUNT) + BOARD_ROUTING_FIELD_COUNT) % BOARD_ROUTING_FIELD_COUNT;
    boardRoutingFieldRef.current = norm;
    setBoardRoutingField(norm);
  };

  const saveBoardRoutingSettings = () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    const actorIds = parseCommaList(getLivePairedActors());
    const handles = parseCommaList(getLivePairedHandles());
    const trustedPrincipals = parseCommaList(getLiveTrustedPrincipals());
    const channels = parseCommaList(getLiveSlackChannels());

    const tasks: Array<Promise<unknown>> = [
      props.onUpdateConfig({
        board: { pollIntervalMs: boardPollMsRef.current },
        chatterLimit: { maxWakeups: chatterMaxRef.current, windowMs: chatterWindowMsRef.current },
      }),
    ];
    if (props.onSetPairedHumans) {
      tasks.push(props.onSetPairedHumans({ actorIds, handles, trustedPrincipals }));
    }
    if (props.onSetSlackSyncedChannels) {
      tasks.push(props.onSetSlackSyncedChannels({ channels }));
    }

    void Promise.all(tasks)
      .then(() => {
        setStatusMsg(
          `Saved Board routing (${boardPollMsRef.current}ms poll, ${chatterMaxRef.current}/${formatChatterWindow(chatterWindowMsRef.current)} chatter)`,
        );
        setSaving(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      });
  };

  // ── Plugins & Integrations sub-tab (plugin approvals + team scope + Slack plugin settings) ────
  const [pluginsSubTab, setPluginsSubTab] = useState<"installed" | "integrations">(
    props.initialPluginsSubTab ?? "installed",
  );
  const pluginsSubTabRef = useRef<"installed" | "integrations">(
    props.initialPluginsSubTab ?? "installed",
  );
  const setPluginsTab = (next: "installed" | "integrations") => {
    pluginsSubTabRef.current = next;
    setPluginsSubTab(next);
    setStatusMsg(null);
    setError(null);
  };
  const initPluginApprovals = props.pluginApprovalsEnabled !== false;
  const [pluginApprovalsOn, setPluginApprovalsOn] = useState(initPluginApprovals);
  const pluginApprovalsOnRef = useRef(initPluginApprovals);
  const [approvalScopeMode, setApprovalScopeMode] = useState<"all" | "allowlist">(
    props.pluginApprovalTeamIds !== undefined ? "allowlist" : "all",
  );
  const approvalScopeModeRef = useRef<"all" | "allowlist">(
    props.pluginApprovalTeamIds !== undefined ? "allowlist" : "all",
  );
  const [approvalTeamsText, setApprovalTeamsText] = useState(
    (props.pluginApprovalTeamIds ?? []).join(", "),
  );
  const approvalTeamsTextRef = useRef((props.pluginApprovalTeamIds ?? []).join(", "));
  const approvalTeamsInputRef = useRef<InputRenderable | null>(null);
  const getLiveApprovalTeams = () =>
    approvalTeamsInputRef.current && !approvalTeamsInputRef.current.isDestroyed && approvalTeamsInputRef.current.focused
      ? approvalTeamsInputRef.current.value
      : approvalTeamsTextRef.current;

  const slackPlugin = props.plugins.find((p) => p.id === "slack" && p.enabled);
  const [slackStatus, setSlackStatus] = useState<SlackSettingsStatus | null>(
    props.initialSlackStatus ?? null,
  );
  const [slackUserText, setSlackUserText] = useState(props.initialSlackStatus?.slackUserId ?? "");
  const slackUserTextRef = useRef(props.initialSlackStatus?.slackUserId ?? "");
  const initSlackDigest =
    props.initialSlackStatus?.digest?.enabled && props.initialSlackStatus?.digest?.time
      ? props.initialSlackStatus.digest.time
      : "off";
  const [slackDigestText, setSlackDigestText] = useState(initSlackDigest);
  const slackDigestTextRef = useRef(initSlackDigest);
  const initSlackMaps = (props.initialSlackStatus?.channelMappings ?? [])
    .map((m) => `${m.slackChannel}=${m.boardChannel}`)
    .join(", ");
  const [slackMapsText, setSlackMapsText] = useState(initSlackMaps);
  const slackMapsTextRef = useRef(initSlackMaps);
  const slackLoadedMapsRef = useRef<Array<{ slackChannel: string; boardChannel: string }>>(
    props.initialSlackStatus?.channelMappings ?? [],
  );
  const slackUserInputRef = useRef<InputRenderable | null>(null);
  const slackDigestInputRef = useRef<InputRenderable | null>(null);
  const slackMapsInputRef = useRef<InputRenderable | null>(null);
  const getLiveSlackUser = () =>
    slackUserInputRef.current && !slackUserInputRef.current.isDestroyed && slackUserInputRef.current.focused
      ? slackUserInputRef.current.value
      : slackUserTextRef.current;
  const getLiveSlackDigest = () =>
    slackDigestInputRef.current && !slackDigestInputRef.current.isDestroyed && slackDigestInputRef.current.focused
      ? slackDigestInputRef.current.value
      : slackDigestTextRef.current;
  const getLiveSlackMaps = () =>
    slackMapsInputRef.current && !slackMapsInputRef.current.isDestroyed && slackMapsInputRef.current.focused
      ? slackMapsInputRef.current.value
      : slackMapsTextRef.current;

  useEffect(() => {
    if (
      activeSection !== "plugins" ||
      pluginsSubTab !== "integrations" ||
      !slackPlugin ||
      !props.onRunPluginCli ||
      props.initialSlackStatus !== undefined
    ) {
      return;
    }
    let cancelled = false;
    void props
      .onRunPluginCli("slack", ["status", "--json"])
      .then((res) => {
        if (cancelled || res.exitCode !== 0) return;
        const parsed = JSON.parse(res.stdout) as SlackSettingsStatus;
        setSlackStatus(parsed);
        const u = parsed.slackUserId ?? "";
        slackUserTextRef.current = u;
        setSlackUserText(u);
        const d = parsed.digest?.enabled && parsed.digest?.time ? parsed.digest.time : "off";
        slackDigestTextRef.current = d;
        setSlackDigestText(d);
        const maps = parsed.channelMappings ?? [];
        slackLoadedMapsRef.current = maps;
        const mText = maps.map((m) => `${m.slackChannel}=${m.boardChannel}`).join(", ");
        slackMapsTextRef.current = mText;
        setSlackMapsText(mText);
      })
      .catch(() => {
        // Non-fatal if Slack plugin worker is restarting
      });
    return () => {
      cancelled = true;
    };
  }, [activeSection, pluginsSubTab, slackPlugin?.id]);

  const integrationsFieldCount = slackPlugin ? 6 : 3;
  const [integrationsField, setIntegrationsField] = useState(0);
  const integrationsFieldRef = useRef(0);
  const updateIntegrationsField = (next: number) => {
    const norm = ((next % integrationsFieldCount) + integrationsFieldCount) % integrationsFieldCount;
    integrationsFieldRef.current = norm;
    setIntegrationsField(norm);
  };

  const saveIntegrationsSettings = () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    const teamIdsParam =
      approvalScopeModeRef.current === "all" ? null : parseCommaList(getLiveApprovalTeams());

    const run = async () => {
      if (props.onSetPluginApprovals) {
        await props.onSetPluginApprovals({
          enabled: pluginApprovalsOnRef.current,
          teamIds: teamIdsParam,
        });
      }
      if (slackPlugin && props.onRunPluginCli) {
        const nextUser = getLiveSlackUser().trim();
        const nextDigest = getLiveSlackDigest().trim() || "off";
        const setupArgs: string[] = ["setup"];
        if (nextUser) setupArgs.push("--user", nextUser);
        setupArgs.push("--digest", nextDigest);
        const setupRes = await props.onRunPluginCli("slack", setupArgs);
        if (setupRes.exitCode !== 0) {
          throw new Error(setupRes.stderr.trim() || setupRes.stdout.trim() || "Failed to save Slack settings");
        }
        const desiredMaps = parseSlackMappingsText(getLiveSlackMaps());
        const prevMaps = slackLoadedMapsRef.current;
        for (const oldMap of prevMaps) {
          if (!desiredMaps.some((d) => d.slackChannel === oldMap.slackChannel)) {
            const remRes = await props.onRunPluginCli("slack", ["channels", "remove", oldMap.slackChannel]);
            if (remRes.exitCode !== 0) {
              throw new Error(remRes.stderr.trim() || `Failed to remove mapping ${oldMap.slackChannel}`);
            }
          }
        }
        for (const desired of desiredMaps) {
          const prev = prevMaps.find((m) => m.slackChannel === desired.slackChannel);
          if (!prev || prev.boardChannel !== desired.boardChannel) {
            const addRes = await props.onRunPluginCli("slack", [
              "channels",
              "add",
              desired.slackChannel,
              desired.boardChannel,
            ]);
            if (addRes.exitCode !== 0) {
              throw new Error(addRes.stderr.trim() || `Failed to add mapping ${desired.slackChannel}`);
            }
          }
        }
        slackLoadedMapsRef.current = desiredMaps;
      }
    };

    void run()
      .then(() => {
        setStatusMsg(
          `Saved approvals (${pluginApprovalsOnRef.current ? "on" : "off"}, ${approvalScopeModeRef.current === "all" ? "all teams" : "allowlist"})${slackPlugin ? " & Slack settings" : ""}`,
        );
        setSaving(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      });
  };

  // ── Teams & Groups (↵ opens Team Settings; ←/→ cycles manual group point person) ───────────────
  const groups = props.groups ?? [];
  const [groupOverrideMap, setGroupOverrideMap] = useState<Record<string, string | null>>({});
  const totalTeamRows = teams.length + groups.length;
  const [teamIdx, setTeamIdx] = useState(0);
  const teamIdxRef = useRef(0);
  const updateTeamIdx = (next: number) => {
    const n = totalTeamRows;
    const norm = n === 0 ? 0 : ((next % n) + n) % n;
    teamIdxRef.current = norm;
    setTeamIdx(norm);
  };

  const cycleGroupPointPerson = (group: GroupChat, delta: 1 | -1) => {
    const convId = groupConversationId(group.id);
    const members = resolveGroupMemberSessions(group, props.sessions ?? [], props.assistant?.session);
    const choices: Array<string | null> = [null, ...members.map((m) => m.id)];
    const curVal =
      groupOverrideMap[convId] !== undefined
        ? groupOverrideMap[convId]!
        : (props.pointPersonByConversation?.[convId] ?? group.pointPersonId ?? null);
    const curIdx = Math.max(0, choices.indexOf(curVal));
    const nextVal = choices[(curIdx + delta + choices.length) % choices.length] ?? null;
    setGroupOverrideMap((prev) => ({ ...prev, [convId]: nextVal }));
    setError(null);
    setStatusMsg(null);
    if (!props.onSetPointPerson) return;
    const nextName = nextVal ? (members.find((m) => m.id === nextVal)?.name ?? nextVal) : "auto";
    void props
      .onSetPointPerson(convId, nextVal)
      .then(() => {
        setStatusMsg(`Saved point person for ${group.name}: ${nextName}`);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  const commitAppearance = (partial: TuiPrefs) => {
    setError(null);
    try {
      const persisted = saveTuiPrefs(partial);
      if (partial.theme !== undefined) applyTheme(partial.theme);
      if (partial.reducedMotion !== undefined) setReducedMotion(partial.reducedMotion);
      const parts: string[] = [];
      if (partial.theme !== undefined) parts.push(`theme ${partial.theme}`);
      if (partial.mouse !== undefined) parts.push(`mouse ${partial.mouse ? "on" : "off"} (next launch)`);
      if (partial.reducedMotion !== undefined) parts.push(`reduced motion ${partial.reducedMotion ? "on" : "off"}`);
      setStatusMsg(`Saved ${parts.join(", ")}`);
      props.onAppearanceChange?.(persisted);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const changeAppearance = (field: number, delta: 1 | -1) => {
    if (field === 0) {
      if (envPins.theme) {
        setStatusMsg(null);
        setError(`Theme is pinned by ${envPins.theme} — unset it to change the theme here.`);
        return;
      }
      const next = (themeIdxRef.current + delta + THEME_NAMES.length) % THEME_NAMES.length;
      themeIdxRef.current = next;
      setThemeIdx(next);
      commitAppearance({ theme: THEME_NAMES[next]! });
    } else if (field === 1) {
      if (envPins.mouse) {
        setStatusMsg(null);
        setError(`Mouse support is pinned by ${envPins.mouse} — unset it to change it here.`);
        return;
      }
      const next = !mouseOnRef.current;
      mouseOnRef.current = next;
      setMouseOn(next);
      commitAppearance({ mouse: next });
    } else if (field === 2) {
      if (envPins.reducedMotion) {
        setStatusMsg(null);
        setError(`Reduced motion is pinned by ${envPins.reducedMotion} — unset it to change it here.`);
        return;
      }
      const next = !reducedOnRef.current;
      reducedOnRef.current = next;
      setReducedOn(next);
      commitAppearance({ reducedMotion: next });
    } else if (field === 3) {
      if (analyticsPinnedBy) {
        setStatusMsg(null);
        setError(`Local analytics is pinned by ${analyticsPinnedBy} — unset it to change it here.`);
        return;
      }
      const prev = analyticsOnRef.current;
      const next = !prev;
      analyticsOnRef.current = next;
      setAnalyticsOn(next);
      setError(null);
      setStatusMsg(null);
      void props
        .onUpdateConfig({ analytics: { enabled: next } })
        .then(() => {
          setStatusMsg(`Saved local analytics ${next ? "on" : "off"}`);
        })
        .catch((err) => {
          analyticsOnRef.current = prev;
          setAnalyticsOn(prev);
          setError(err instanceof Error ? err.message : String(err));
        });
    } else if (field === 4) {
      if (viewerSurfacePinnedBy) {
        setStatusMsg(null);
        setError(`Review viewer is pinned by ${viewerSurfacePinnedBy} — unset it to change it here.`);
        return;
      }
      if (!props.onChangeViewerSurface && (props.previewMode || isPreviewHq2Home())) {
        setStatusMsg(null);
        setError("Refused to modify viewer.json from Preview mode — use HQ2_VIEWER_SURFACE instead.");
        return;
      }
      const curIdx = VIEWER_SURFACE_OPTIONS.indexOf(viewerSurfaceChoiceRef.current);
      const next =
        VIEWER_SURFACE_OPTIONS[
          ((curIdx < 0 ? 0 : curIdx) + delta + VIEWER_SURFACE_OPTIONS.length) %
            VIEWER_SURFACE_OPTIONS.length
        ] ?? null;
      try {
        if (props.onChangeViewerSurface) {
          props.onChangeViewerSurface(next);
        } else {
          writeOperatorViewerSurface(next);
        }
        viewerSurfaceChoiceRef.current = next;
        setViewerSurfaceChoice(next);
        setError(null);
        setStatusMsg(
          next
            ? `Saved review viewer ${next} (next open)`
            : "Cleared review viewer preference (using platform default)",
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } else if (field === 6) {
      const prev = mentionSuggestionsOnRef.current;
      if (!mentionSuggestionsHasKey && !prev) {
        setStatusMsg(null);
        setError("Mention hints needs a Jev API key — set TYPESAFE_API_KEY or JEV_API_KEY.");
        return;
      }
      const next = !prev;
      mentionSuggestionsOnRef.current = next;
      setMentionSuggestionsOn(next);
      setError(null);
      setStatusMsg(null);
      void props
        .onUpdateConfig({ mentionSuggestions: { enabled: next } })
        .then(() => {
          setStatusMsg(`Saved mention hints ${next ? "on" : "off"}`);
        })
        .catch((err) => {
          mentionSuggestionsOnRef.current = prev;
          setMentionSuggestionsOn(prev);
          setError(err instanceof Error ? err.message : String(err));
        });
    } else if (field === 7) {
      const prev = mentionSuggestionsScopeRef.current;
      const next: MentionSuggestionsScope = prev === "all_and_peers" ? "all_only" : "all_and_peers";
      mentionSuggestionsScopeRef.current = next;
      setMentionSuggestionsScope(next);
      setError(null);
      setStatusMsg(null);
      void props
        .onUpdateConfig({ mentionSuggestions: { scope: next } })
        .then(() => {
          setStatusMsg(`Saved mention scope: ${next === "all_only" ? "@all only" : "all & peers"}`);
        })
        .catch((err) => {
          mentionSuggestionsScopeRef.current = prev;
          setMentionSuggestionsScope(prev);
          setError(err instanceof Error ? err.message : String(err));
        });
    }
  };

  const applyAssistantPaste = (raw: string) => {
    if (focusPaneRef.current !== "content") return;
    const curSec = sections[sectionIdxRef.current]?.id ?? "assistant";
    if (curSec !== "assistant") return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (!clean) return;
    const f = assistantFieldRef.current;
    if (f === 1) {
      if (!insertTextAtCursor(modelInputRef.current, clean)) {
        const next = `${getLiveModelText()}${clean}`;
        modelTextRef.current = next;
        setModelText(next);
      }
    } else if (f === 4) {
      if (!insertTextAtCursor(sourcePathInputRef.current, clean)) {
        const next = `${getLiveSourcePathText()}${clean}`;
        sourcePathTextRef.current = next;
        setSourcePathText(next);
      }
    } else if (f === 5) {
      if (!insertTextAtCursor(bugRepoInputRef.current, clean)) {
        const next = `${getLiveBugRepoText()}${clean}`;
        bugRepoTextRef.current = next;
        setBugRepoText(next);
      }
    } else if (f === 8) {
      if (!insertTextAtCursor(callsignsInputRef.current, clean)) {
        const next = `${getLiveCallsignsText()}${clean}`;
        callsignsTextRef.current = next;
        setCallsignsText(next);
      }
    }
  };

  useTextPaste((raw) => {
    if (
      modelInputRef.current?.focused ||
      sourcePathInputRef.current?.focused ||
      bugRepoInputRef.current?.focused ||
      callsignsInputRef.current?.focused ||
      ppSmallPatternsInputRef.current?.focused ||
      ide2BinInputRef.current?.focused ||
      ntfyServerInputRef.current?.focused ||
      ntfyTopicInputRef.current?.focused ||
      ntfyTokenInputRef.current?.focused ||
      pairedActorsInputRef.current?.focused ||
      pairedHandlesInputRef.current?.focused ||
      trustedPrincipalsInputRef.current?.focused ||
      slackChannelsInputRef.current?.focused ||
      approvalTeamsInputRef.current?.focused ||
      slackUserInputRef.current?.focused ||
      slackDigestInputRef.current?.focused ||
      slackMapsInputRef.current?.focused
    ) {
      return;
    }
    applyAssistantPaste(raw);
  });

  useKeyboard((key) => {
    const curPane = focusPaneRef.current;
    const curSec = sections[sectionIdxRef.current]?.id ?? "assistant";

    if (curPane === "nav") {
      if (key.name === "escape" || key.sequence === "q") {
        key.preventDefault();
        props.onClose();
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        key.preventDefault();
        updateSectionIdx(sectionIdxRef.current - 1);
        return;
      }
      if (key.name === "down" || key.sequence === "j") {
        key.preventDefault();
        updateSectionIdx(sectionIdxRef.current + 1);
        return;
      }
      if (key.name === "return" || key.name === "right" || key.name === "tab" || key.sequence === "l") {
        key.preventDefault();
        updateFocusPane("content");
        return;
      }
      return;
    }

    // Built-in `point-person` section: ↑/↓ field · ←/→ select/change · [/]/Shift+←→/Space reorder family · ↵/Ctrl+S save.
    if (curSec === "point-person") {
      const onText = ppFieldRef.current === 2;
      if (key.name === "escape") {
        key.preventDefault();
        updateFocusPane("nav");
        return;
      }
      if (key.ctrl && key.name === "s") {
        key.preventDefault();
        savePointPersonSettings();
        return;
      }
      if (key.name === "up" || (!onText && key.sequence === "k")) {
        key.preventDefault();
        updatePpField(ppFieldRef.current - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || (!onText && key.sequence === "j")) {
        key.preventDefault();
        updatePpField(ppFieldRef.current + 1);
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        savePointPersonSettings();
        return;
      }
      if (ppFieldRef.current === 0) {
        if (key.name === "left" || key.sequence === "h" || key.name === "right" || key.name === "space" || key.sequence === "l") {
          key.preventDefault();
          const dir: 1 | -1 = key.name === "left" || key.sequence === "h" ? -1 : 1;
          const next = (ppCriteriaIdxRef.current + dir + CRITERIA_PRESETS.length) % CRITERIA_PRESETS.length;
          ppCriteriaIdxRef.current = next;
          setPpCriteriaIdx(next);
        }
        return;
      }
      if (ppFieldRef.current === 1) {
        const len = ppFamilyOrderRef.current.length;
        if (
          (key.shift && key.name === "left") ||
          key.sequence === "[" ||
          key.sequence === "<" ||
          key.sequence === "u"
        ) {
          key.preventDefault();
          swapPpFamily(-1);
          return;
        }
        if (
          (key.shift && key.name === "right") ||
          key.sequence === "]" ||
          key.sequence === ">" ||
          key.sequence === "d"
        ) {
          key.preventDefault();
          swapPpFamily(1);
          return;
        }
        if (key.name === "space") {
          key.preventDefault();
          if (ppFamilySlotIdxRef.current < len - 1) swapPpFamily(1);
          else swapPpFamily(-1);
          return;
        }
        if (key.name === "left" || key.sequence === "h") {
          key.preventDefault();
          if (len > 0) {
            const next = (ppFamilySlotIdxRef.current - 1 + len) % len;
            ppFamilySlotIdxRef.current = next;
            setPpFamilySlotIdx(next);
          }
          return;
        }
        if (key.name === "right" || key.sequence === "l") {
          key.preventDefault();
          if (len > 0) {
            const next = (ppFamilySlotIdxRef.current + 1) % len;
            ppFamilySlotIdxRef.current = next;
            setPpFamilySlotIdx(next);
          }
          return;
        }
        return;
      }
      // Field 2: small-model patterns text input
      if (!ppSmallPatternsInputRef.current?.focused) {
        if (key.name === "backspace") {
          const next = getLiveSmallPatternsText().slice(0, -1);
          ppSmallPatternsTextRef.current = next;
          setPpSmallPatternsText(next);
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          const next = `${getLiveSmallPatternsText()}${key.sequence}`;
          ppSmallPatternsTextRef.current = next;
          setPpSmallPatternsText(next);
        }
      }
      return;
    }

    // Built-in `quota` section: ↑/↓ field · ←/→/Space change · ↵/Ctrl+S save.
    if (curSec === "quota") {
      if (key.name === "escape") {
        key.preventDefault();
        updateFocusPane("nav");
        return;
      }
      if (key.ctrl && key.name === "s") {
        key.preventDefault();
        saveQuotaSettings();
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        key.preventDefault();
        updateQuotaField(quotaFieldRef.current - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || key.sequence === "j") {
        key.preventDefault();
        updateQuotaField(quotaFieldRef.current + 1);
        return;
      }
      if (key.name === "left" || key.sequence === "h" || key.name === "right" || key.name === "space" || key.sequence === "l") {
        key.preventDefault();
        const dir: 1 | -1 = key.name === "left" || key.sequence === "h" ? -1 : 1;
        const f = quotaFieldRef.current;
        if (f === 0) {
          const next = !quotaEnabledRef.current;
          quotaEnabledRef.current = next;
          setQuotaEnabled(next);
        } else if (f === 1) {
          const steps = [...QUOTA_WARNING_STEPS];
          const curIdx = steps.indexOf(quotaWarnPctRef.current as (typeof QUOTA_WARNING_STEPS)[number]);
          const next =
            curIdx >= 0
              ? steps[(curIdx + dir + steps.length) % steps.length]!
              : dir > 0
                ? Math.min(100, quotaWarnPctRef.current + 5)
                : Math.max(50, quotaWarnPctRef.current - 5);
          quotaWarnPctRef.current = next;
          setQuotaWarnPct(next);
        } else if (f === 2) {
          const steps = [...QUOTA_RESET_BUFFER_STEPS];
          const curIdx = steps.indexOf(quotaResetBufSecRef.current as (typeof QUOTA_RESET_BUFFER_STEPS)[number]);
          const next =
            curIdx >= 0
              ? steps[(curIdx + dir + steps.length) % steps.length]!
              : dir > 0
                ? Math.min(300, quotaResetBufSecRef.current + 15)
                : Math.max(0, quotaResetBufSecRef.current - 15);
          quotaResetBufSecRef.current = next;
          setQuotaResetBufSec(next);
        } else if (f === 3) {
          const next = !quotaNotifyTeamRef.current;
          quotaNotifyTeamRef.current = next;
          setQuotaNotifyTeam(next);
        } else if (f === 4) {
          const next = !quotaAutoResumeRef.current;
          quotaAutoResumeRef.current = next;
          setQuotaAutoResume(next);
        }
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        saveQuotaSettings();
        return;
      }
      return;
    }

    // Built-in `notifications` section: ↑/↓ field · ←/→/Space toggle/cycle · ↵/Ctrl+S save notifications.
    if (curSec === "notifications") {
      const f = notifFieldRef.current;
      const onText = f === 3 || f === 4 || f === 5;
      if (key.name === "escape") {
        key.preventDefault();
        updateFocusPane("nav");
        return;
      }
      if (key.ctrl && key.name === "s") {
        key.preventDefault();
        saveNotificationsSettings();
        return;
      }
      if (key.name === "up" || (!onText && key.sequence === "k")) {
        key.preventDefault();
        updateNotifField(f - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || (!onText && key.sequence === "j")) {
        key.preventDefault();
        updateNotifField(f + 1);
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        saveNotificationsSettings();
        return;
      }
      if (f === 0 || f === 1 || f === 2) {
        if (key.name === "left" || key.sequence === "h" || key.name === "right" || key.name === "space" || key.sequence === "l") {
          key.preventDefault();
          const dir: 1 | -1 = key.name === "left" || key.sequence === "h" ? -1 : 1;
          if (f === 0) {
            const next = !notifEnabledRef.current;
            notifEnabledRef.current = next;
            setNotifEnabled(next);
          } else if (f === 1) {
            const next = !notifMacosRef.current;
            notifMacosRef.current = next;
            setNotifMacos(next);
          } else {
            const steps = [...NOTIFY_MAX_PER_HOUR_STEPS];
            const curIdx = steps.indexOf(notifMaxPerHourRef.current as (typeof NOTIFY_MAX_PER_HOUR_STEPS)[number]);
            const next =
              curIdx >= 0
                ? steps[(curIdx + dir + steps.length) % steps.length]!
                : dir > 0
                  ? Math.min(50, notifMaxPerHourRef.current + 1)
                  : Math.max(1, notifMaxPerHourRef.current - 1);
            notifMaxPerHourRef.current = next;
            setNotifMaxPerHour(next);
          }
        }
        return;
      }
      if (f === 6) {
        if (key.name === "left" || key.sequence === "h") {
          key.preventDefault();
          if (notifSessions.length > 0) {
            const next = (notifAgentIdxRef.current - 1 + notifSessions.length) % notifSessions.length;
            notifAgentIdxRef.current = next;
            setNotifAgentIdx(next);
          }
          return;
        }
        if (key.name === "right" || key.sequence === "l") {
          key.preventDefault();
          if (notifSessions.length > 0) {
            const next = (notifAgentIdxRef.current + 1) % notifSessions.length;
            notifAgentIdxRef.current = next;
            setNotifAgentIdx(next);
          }
          return;
        }
        if (key.name === "space") {
          key.preventDefault();
          toggleNotifAgentAllowed();
          return;
        }
        return;
      }
      // Text fields 3 (server), 4 (topic), 5 (write-only token)
      const activeRef = f === 3 ? ntfyServerInputRef : f === 4 ? ntfyTopicInputRef : ntfyTokenInputRef;
      if (!activeRef.current?.focused) {
        const curVal = f === 3 ? getLiveNtfyServer() : f === 4 ? getLiveNtfyTopic() : getLiveNtfyToken();
        const setVal = (next: string) => {
          if (f === 3) {
            ntfyServerTextRef.current = next;
            setNtfyServerText(next);
          } else if (f === 4) {
            ntfyTopicTextRef.current = next;
            setNtfyTopicText(next);
          } else {
            ntfyTokenTextRef.current = next;
            setNtfyTokenText(next);
          }
        };
        if (key.name === "backspace") setVal(curVal.slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) setVal(`${curVal}${key.sequence}`);
      }
      return;
    }

    // Built-in `appearance` section: ↑/↓ field · ←/→/Space/Enter change (applied + saved immediately).
    if (curSec === "appearance") {
      const f = appearanceFieldRef.current;
      const onText = f === 5;
      if (key.name === "escape") {
        key.preventDefault();
        updateFocusPane("nav");
        return;
      }
      if (key.name === "up" || (!onText && key.sequence === "k")) {
        key.preventDefault();
        updateAppearanceField(f - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || (!onText && key.sequence === "j")) {
        key.preventDefault();
        updateAppearanceField(f + 1);
        return;
      }
      if (onText) {
        if (key.ctrl && key.name === "x") {
          key.preventDefault();
          saveIde2BinPref(true);
          return;
        }
        if (key.name === "return" || key.name === "kpenter" || (key.ctrl && key.name === "s")) {
          key.preventDefault();
          saveIde2BinPref(false);
          return;
        }
        if (!ide2BinInputRef.current?.focused) {
          if (key.name === "backspace") {
            const next = getLiveIde2BinText().slice(0, -1);
            ide2BinTextRef.current = next;
            setIde2BinText(next);
          } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
            const next = `${getLiveIde2BinText()}${key.sequence}`;
            ide2BinTextRef.current = next;
            setIde2BinText(next);
          }
        }
        return;
      }
      if (key.name === "left" || key.sequence === "h") {
        key.preventDefault();
        changeAppearance(f, -1);
        return;
      }
      if (key.name === "right" || key.name === "space" || key.name === "return" || key.sequence === "l") {
        key.preventDefault();
        changeAppearance(f, 1);
        return;
      }
      return;
    }

    // Built-in `teams` section: ↑/↓ team or group · ↵ opens Team Settings · ←/→ cycles group point person.
    if (curSec === "teams") {
      if (key.name === "escape") {
        key.preventDefault();
        updateFocusPane("nav");
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        key.preventDefault();
        updateTeamIdx(teamIdxRef.current - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || key.sequence === "j") {
        key.preventDefault();
        updateTeamIdx(teamIdxRef.current + 1);
        return;
      }
      const idx = Math.min(teamIdxRef.current, Math.max(0, totalTeamRows - 1));
      if (idx < teams.length) {
        if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          const team = teams[idx];
          if (team) props.onOpenTeamSettings?.(team);
          return;
        }
      } else {
        const group = groups[idx - teams.length];
        if (group) {
          if (key.name === "left" || key.sequence === "h") {
            key.preventDefault();
            cycleGroupPointPerson(group, -1);
            return;
          }
          if (key.name === "right" || key.name === "space" || key.name === "return" || key.sequence === "l") {
            key.preventDefault();
            cycleGroupPointPerson(group, 1);
            return;
          }
        }
      }
      return;
    }

    // `board` section: Ctrl+T switches Connection ↔ Routing & Sync; Routing sub-tab handled inline.
    if (curSec === "board") {
      if (key.ctrl && key.name === "t") {
        key.preventDefault();
        setBoardTab(boardSubTabRef.current === "connection" ? "routing" : "connection");
        return;
      }
      if (boardSubTabRef.current !== "routing") return;
      const f = boardRoutingFieldRef.current;
      const onText = f >= 3;
      if (key.name === "escape") {
        key.preventDefault();
        updateFocusPane("nav");
        return;
      }
      if (key.ctrl && key.name === "s") {
        key.preventDefault();
        saveBoardRoutingSettings();
        return;
      }
      if (key.name === "up" || (!onText && key.sequence === "k")) {
        key.preventDefault();
        updateBoardRoutingField(f - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || (!onText && key.sequence === "j")) {
        key.preventDefault();
        updateBoardRoutingField(f + 1);
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        saveBoardRoutingSettings();
        return;
      }
      if (!onText && (key.name === "left" || key.sequence === "h" || key.name === "right" || key.name === "space" || key.sequence === "l")) {
        key.preventDefault();
        const dir: 1 | -1 = key.name === "left" || key.sequence === "h" ? -1 : 1;
        if (f === 0) {
          const steps = [...BOARD_POLL_STEPS];
          const curIdx = steps.indexOf(boardPollMsRef.current as (typeof BOARD_POLL_STEPS)[number]);
          const next = steps[((curIdx >= 0 ? curIdx : 2) + dir + steps.length) % steps.length]!;
          boardPollMsRef.current = next;
          setBoardPollMs(next);
        } else if (f === 1) {
          const steps = [...CHATTER_MAX_STEPS];
          const curIdx = steps.indexOf(chatterMaxRef.current as (typeof CHATTER_MAX_STEPS)[number]);
          const next = steps[((curIdx >= 0 ? curIdx : 2) + dir + steps.length) % steps.length]!;
          chatterMaxRef.current = next;
          setChatterMax(next);
        } else {
          const steps = [...CHATTER_WINDOW_STEPS];
          const curIdx = steps.indexOf(chatterWindowMsRef.current as (typeof CHATTER_WINDOW_STEPS)[number]);
          const next = steps[((curIdx >= 0 ? curIdx : 2) + dir + steps.length) % steps.length]!;
          chatterWindowMsRef.current = next;
          setChatterWindowMs(next);
        }
        return;
      }
      if (onText) {
        const activeRef =
          f === 3
            ? pairedActorsInputRef
            : f === 4
              ? pairedHandlesInputRef
              : f === 5
                ? trustedPrincipalsInputRef
                : slackChannelsInputRef;
        if (!activeRef.current?.focused) {
          const curVal =
            f === 3
              ? getLivePairedActors()
              : f === 4
                ? getLivePairedHandles()
                : f === 5
                  ? getLiveTrustedPrincipals()
                  : getLiveSlackChannels();
          const setVal = (next: string) => {
            if (f === 3) {
              pairedActorsTextRef.current = next;
              setPairedActorsText(next);
            } else if (f === 4) {
              pairedHandlesTextRef.current = next;
              setPairedHandlesText(next);
            } else if (f === 5) {
              trustedPrincipalsTextRef.current = next;
              setTrustedPrincipalsText(next);
            } else {
              slackChannelsTextRef.current = next;
              setSlackChannelsText(next);
            }
          };
          if (key.name === "backspace") setVal(curVal.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) setVal(`${curVal}${key.sequence}`);
        }
      }
      return;
    }

    // `plugins` section: Ctrl+T switches Installed ↔ Approvals & Slack; Integrations sub-tab handled inline.
    if (curSec === "plugins") {
      if (key.ctrl && key.name === "t") {
        key.preventDefault();
        setPluginsTab(pluginsSubTabRef.current === "installed" ? "integrations" : "installed");
        return;
      }
      if (pluginsSubTabRef.current !== "integrations") return;
      const f = integrationsFieldRef.current;
      const onText = f >= 2;
      if (key.name === "escape") {
        key.preventDefault();
        updateFocusPane("nav");
        return;
      }
      if (key.ctrl && key.name === "s") {
        key.preventDefault();
        saveIntegrationsSettings();
        return;
      }
      if (key.name === "up" || (!onText && key.sequence === "k")) {
        key.preventDefault();
        updateIntegrationsField(f - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || (!onText && key.sequence === "j")) {
        key.preventDefault();
        updateIntegrationsField(f + 1);
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        saveIntegrationsSettings();
        return;
      }
      if (!onText && (key.name === "left" || key.sequence === "h" || key.name === "right" || key.name === "space" || key.sequence === "l")) {
        key.preventDefault();
        if (f === 0) {
          const next = !pluginApprovalsOnRef.current;
          pluginApprovalsOnRef.current = next;
          setPluginApprovalsOn(next);
        } else if (f === 1) {
          const next = approvalScopeModeRef.current === "all" ? "allowlist" : "all";
          approvalScopeModeRef.current = next;
          setApprovalScopeMode(next);
        }
        return;
      }
      if (onText) {
        const activeRef =
          f === 2
            ? approvalTeamsInputRef
            : f === 3
              ? slackUserInputRef
              : f === 4
                ? slackDigestInputRef
                : slackMapsInputRef;
        if (!activeRef.current?.focused) {
          const curVal =
            f === 2
              ? getLiveApprovalTeams()
              : f === 3
                ? getLiveSlackUser()
                : f === 4
                  ? getLiveSlackDigest()
                  : getLiveSlackMaps();
          const setVal = (next: string) => {
            if (f === 2) {
              approvalTeamsTextRef.current = next;
              setApprovalTeamsText(next);
            } else if (f === 3) {
              slackUserTextRef.current = next;
              setSlackUserText(next);
            } else if (f === 4) {
              slackDigestTextRef.current = next;
              setSlackDigestText(next);
            } else {
              slackMapsTextRef.current = next;
              setSlackMapsText(next);
            }
          };
          if (key.name === "backspace") setVal(curVal.slice(0, -1));
          else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) setVal(`${curVal}${key.sequence}`);
        }
      }
      return;
    }

    // Only handle keyboard directly for the built-in `assistant` section;
    // embedded modals handle their own keys when `active={true}`!
    if (curSec !== "assistant") return;

    if (key.name === "escape") {
      key.preventDefault();
      updateFocusPane("nav");
      return;
    }
    if (key.ctrl && key.name === "s") {
      key.preventDefault();
      saveAssistantSettings();
      return;
    }
    if (key.ctrl && key.name === "r") {
      key.preventDefault();
      refreshDetectedHarnesses();
      return;
    }
    if (
      !key.ctrl &&
      !key.meta &&
      key.sequence === "r" &&
      assistantFieldRef.current !== 1 &&
      assistantFieldRef.current !== 4 &&
      assistantFieldRef.current !== 5 &&
      assistantFieldRef.current !== 8
    ) {
      key.preventDefault();
      refreshDetectedHarnesses();
      return;
    }
    if (key.ctrl && key.name === "v") {
      key.preventDefault();
      const clip = app.pasteText();
      if (clip) applyAssistantPaste(clip);
      return;
    }
    if (key.name === "up") {
      key.preventDefault();
      updateAssistantField(assistantFieldRef.current - 1);
      return;
    }
    if (key.name === "down" || key.name === "tab") {
      key.preventDefault();
      updateAssistantField(assistantFieldRef.current + 1);
      return;
    }
    if (key.name === "return") {
      key.preventDefault();
      saveAssistantSettings();
      return;
    }

    const f = assistantFieldRef.current;
    if (f === 0) {
      if (key.name === "left") {
        const next = (assistantHarnessIdxRef.current - 1 + harnessOptions.length) % harnessOptions.length;
        assistantHarnessIdxRef.current = next;
        setAssistantHarnessIdx(next);
      } else if (key.name === "right" || key.name === "space") {
        const next = (assistantHarnessIdxRef.current + 1) % harnessOptions.length;
        assistantHarnessIdxRef.current = next;
        setAssistantHarnessIdx(next);
      }
    } else if (f === 1) {
      if (!modelInputRef.current?.focused) {
        if (key.name === "backspace") {
          const next = getLiveModelText().slice(0, -1);
          modelTextRef.current = next;
          setModelText(next);
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          const next = `${getLiveModelText()}${key.sequence}`;
          modelTextRef.current = next;
          setModelText(next);
        }
      }
    } else if (f === 2) {
      if (key.name === "left") {
        const next = (effortIdxRef.current - 1 + EFFORT_CYCLE.length) % EFFORT_CYCLE.length;
        effortIdxRef.current = next;
        setEffortIdx(next);
      } else if (key.name === "right" || key.name === "space") {
        const next = (effortIdxRef.current + 1) % EFFORT_CYCLE.length;
        effortIdxRef.current = next;
        setEffortIdx(next);
      }
    } else if (f === 3) {
      if (key.name === "left" || key.name === "right" || key.name === "space") {
        const next = (policyIdxRef.current + 1) % POLICY_CYCLE.length;
        policyIdxRef.current = next;
        setPolicyIdx(next);
      }
    } else if (f === 4) {
      if (!sourcePathInputRef.current?.focused) {
        if (key.name === "backspace") {
          const next = getLiveSourcePathText().slice(0, -1);
          sourcePathTextRef.current = next;
          setSourcePathText(next);
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          const next = `${getLiveSourcePathText()}${key.sequence}`;
          sourcePathTextRef.current = next;
          setSourcePathText(next);
        }
      }
    } else if (f === 5) {
      if (!bugRepoInputRef.current?.focused) {
        if (key.name === "backspace") {
          const next = getLiveBugRepoText().slice(0, -1);
          bugRepoTextRef.current = next;
          setBugRepoText(next);
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          const next = `${getLiveBugRepoText()}${key.sequence}`;
          bugRepoTextRef.current = next;
          setBugRepoText(next);
        }
      }
    } else if (f === 6) {
      if (key.name === "left") {
        const next =
          (defaultHarnessIdxRef.current - 1 + defaultHarnessOptions.length) %
          defaultHarnessOptions.length;
        defaultHarnessIdxRef.current = next;
        setDefaultHarnessIdx(next);
      } else if (key.name === "right" || key.name === "space") {
        const next = (defaultHarnessIdxRef.current + 1) % defaultHarnessOptions.length;
        defaultHarnessIdxRef.current = next;
        setDefaultHarnessIdx(next);
      }
    } else if (f === 7) {
      if (key.name === "left" || key.name === "right" || key.name === "space") {
        const next = !agyAutoApproveOnRef.current;
        agyAutoApproveOnRef.current = next;
        setAgyAutoApproveOn(next);
      }
    } else if (f === 8) {
      if (!callsignsInputRef.current?.focused) {
        if (key.name === "backspace") {
          const next = getLiveCallsignsText().slice(0, -1);
          callsignsTextRef.current = next;
          setCallsignsText(next);
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          const next = `${getLiveCallsignsText()}${key.sequence}`;
          callsignsTextRef.current = next;
          setCallsignsText(next);
        }
      }
    }
  });

  const modalWidth = dialogWidth(columns, 120, 60);
  const modalHeight = dialogHeight(rows, Math.min(34, props.height ?? 34), 16);
  const innerW = modalWidth - DIALOG_CHROME_COLS;
  const innerH = modalHeight - DIALOG_CHROME_ROWS;
  const navW = 16;
  const contentW = Math.max(20, innerW - navW - 2);
  const labelW = Math.min(18, Math.max(12, Math.floor(contentW / 3)));
  const valueW = Math.max(8, contentW - labelW - 2);
  const agyLabelW = Math.min(43, Math.max(labelW, contentW - 8));
  const agyValueW = Math.max(6, contentW - agyLabelW - 2);

  const selectedHarnessId = harnessOptions[assistantHarnessIdx] ?? null;
  const selectedHarnessProbe = selectedHarnessId
    ? installedHarnesses.find((h) => h.id === selectedHarnessId)
    : undefined;
  const harnessValue = selectedHarnessId ?? "disabled";
  const harnessNote = selectedHarnessId
    ? selectedHarnessProbe?.version
      ? truncate(selectedHarnessProbe.version, 26)
      : undefined
    : installedHarnesses.length === 0
      ? "no harnesses installed"
      : undefined;
  const effortValue = EFFORT_CYCLE[effortIdx] ?? "inherit";
  const policyVal = POLICY_CYCLE[policyIdx] ?? "ask";
  const policyNote = policyVal === "ask" ? "explicit authorization required" : "never edit hq2 source";
  const defaultHarnessValue = defaultHarnessOptions[defaultHarnessIdx] ?? "auto";
  const autoSourceHint = props.assistant?.sourceRepoPath
    ? `(auto: ${truncate(props.assistant.sourceRepoPath, 42)})`
    : "(not detected — enter path to hq2 git repo)";

  const sectionLabel = sections[sectionIdx]?.label ?? "";
  const contentFocused = focusPane === "content";
  const themeName = THEME_NAMES[themeIdx] ?? "obsidian";
  const preview = THEMES[themeName];
  const clampedTeamIdx = Math.min(teamIdx, Math.max(0, totalTeamRows - 1));
  // Embedded title (2) + footer (2); each team/group row is 2 lines tall.
  const teamViewport = Math.max(1, Math.floor((innerH - 4) / 2));
  const teamStart = windowStart(totalTeamRows, teamViewport, clampedTeamIdx);

  return (
    <DialogFrame
      title={`hq2 Settings · ${sectionLabel}`}
      width={modalWidth}
      height={modalHeight}
      bottomTitle={focusPane === "nav" ? "↑↓ section · ↵ open · esc close" : undefined}
    >
      <box flexDirection="row" flexGrow={1} gap={2}>
        {/* Section navigation: pane surface + right hairline (inside navW), selection marker in focus colour while nav has focus */}
        <box
          flexDirection="column"
          width={navW}
          height={innerH}
          backgroundColor={T.pane}
          flexShrink={0}
          border={["right"]}
          borderColor={T.border}
        >
          {sections.map((sec, idx) => {
            const isSel = idx === sectionIdx;
            return (
              <box
                key={sec.id}
                flexDirection="row"
                justifyContent="space-between"
                backgroundColor={isSel ? T.selection : T.pane}
                height={1}
                paddingRight={sec.shortcut ? 1 : 0}
              >
                <text wrapMode="none" height={1}>
                  <span fg={isSel ? (focusPane === "nav" ? T.focus : T.dim) : T.faint}>{isSel ? "▸ " : "  "}</span>
                  {isSel ? (
                    <span fg={T.ink}>
                      <b>{sec.label}</b>
                    </span>
                  ) : (
                    <span fg={T.dim}>{sec.label}</span>
                  )}
                </text>
                {sec.shortcut ? (
                  <text fg={T.muted} wrapMode="none" height={1}>
                    {sec.shortcut}
                  </text>
                ) : null}
              </box>
            );
          })}
        </box>

        {/* Active section */}
        <box flexDirection="column" width={contentW} height={innerH} backgroundColor={T.elevated} overflow="hidden">
          {activeSection === "assistant" ? (
            <DialogFrame
              embedded
              title="Assistant & General Settings"
              embeddedAside={`${installedHarnesses.length} installed harness${installedHarnesses.length === 1 ? "" : "es"}`}
              width={contentW}
            >
              <FieldRow focused={contentFocused && assistantField === 0} label="Assistant Harness" labelWidth={labelW}>
                <CycleValue value={harnessValue} note={harnessNote} focused={contentFocused && assistantField === 0} width={valueW} />
              </FieldRow>
              <InputFieldRow
                focused={contentFocused && assistantField === 1}
                label="Assistant Model"
                labelWidth={labelW}
                value={modelText}
                onChange={(next) => {
                  modelTextRef.current = next;
                  setModelText(next);
                }}
                placeholder="(default for harness)"
                inputRef={modelInputRef}
              />
              <FieldRow focused={contentFocused && assistantField === 2} label="Assistant Effort" labelWidth={labelW}>
                <CycleValue value={effortValue} focused={contentFocused && assistantField === 2} width={valueW} />
              </FieldRow>
              <FieldRow focused={contentFocused && assistantField === 3} label="hq2 Code Edits" labelWidth={labelW}>
                <CycleValue value={policyVal} note={policyNote} focused={contentFocused && assistantField === 3} width={valueW} />
              </FieldRow>
              <InputFieldRow
                focused={contentFocused && assistantField === 4}
                label="hq2 Source Repo"
                labelWidth={labelW}
                value={sourcePathText}
                onChange={(next) => {
                  sourcePathTextRef.current = next;
                  setSourcePathText(next);
                }}
                placeholder={autoSourceHint}
                inputRef={sourcePathInputRef}
              />
              <InputFieldRow
                focused={contentFocused && assistantField === 5}
                label="Bug Report Repo"
                labelWidth={labelW}
                value={bugRepoText}
                onChange={(next) => {
                  bugRepoTextRef.current = next;
                  setBugRepoText(next);
                }}
                placeholder={`(default: ${props.assistant?.bugReportRepo ?? "expect2/hq2"})`}
                inputRef={bugRepoInputRef}
              />
              <FieldRow focused={contentFocused && assistantField === 6} label="Default Harness" labelWidth={labelW}>
                <CycleValue value={defaultHarnessValue} focused={contentFocused && assistantField === 6} width={valueW} />
              </FieldRow>
              <FieldRow
                focused={contentFocused && assistantField === 7}
                label="Antigravity & Grok: post without asking"
                labelWidth={agyLabelW}
              >
                <ToggleValue on={agyAutoApproveOn} width={agyValueW} />
              </FieldRow>
              <InputFieldRow
                focused={contentFocused && assistantField === 8}
                label="Custom Callsigns"
                labelWidth={labelW}
                value={callsignsText}
                onChange={(next) => {
                  callsignsTextRef.current = next;
                  setCallsignsText(next);
                }}
                placeholder="(default 73-name pool — comma-separated)"
                inputRef={callsignsInputRef}
              />

              <box marginTop={1} flexDirection="column" flexShrink={0}>
                <Note
                  width={contentW}
                  text={
                    installedHarnesses.length > 0
                      ? `Detected CLIs: ${installedHarnesses.map((h) => h.id).join(", ")} (Ctrl+R to rescan PATH).`
                      : "No coding CLIs detected on PATH (supported: claude, codex, agy, grok). Press Ctrl+R to rescan."
                  }
                />
                <Note
                  width={contentW}
                  text="Board replies, posts, messages and artifacts by Antigravity & Grok. Everything else still asks."
                />
                <Note width={contentW} text="Leave Custom Callsigns blank to use the built-in 73-name pool." />
              </box>

              <StatusLine text={statusMsg} width={contentW} />
              <ErrorLine text={error} />

              <box flexGrow={1} />
              <DialogFooter
                width={contentW}
                busy={saving || refreshingHarnesses}
                busyLabel={refreshingHarnesses ? "Scanning CLIs…" : "Saving…"}
                hints={[
                  { key: "↑↓", label: "field", priority: 3 },
                  { key: "←→", label: "cycle", priority: 2 },
                  { key: "↵", label: "save", priority: 4 },
                  ...(props.onRefreshHarnesses
                    ? [{ key: "Ctrl+R", label: "refresh CLIs", priority: 2 }]
                    : []),
                  { key: "Ctrl+S", label: "save", priority: 0 },
                  { key: "esc", label: "sections", priority: 1 },
                ]}
              />
            </DialogFrame>
          ) : activeSection === "agent-prompt" ? (
            <AgentPromptSection
              width={contentW}
              height={innerH}
              active={contentFocused}
              repoRoot={props.repoRoot}
              templates={props.templates}
              sessions={props.sessions ?? []}
              teams={teams}
              loadPreview={props.loadSystemPromptPreview}
              onEdit={props.onEditTemplate}
              onReset={props.onResetTemplate}
              onRefreshTemplates={props.onRefreshTemplates}
              onRestartAgents={props.onRestartAgentsForPrompt}
              onClose={() => updateFocusPane("nav")}
            />
          ) : activeSection === "point-person" ? (
            (() => {
              const criteriaOrder = CRITERIA_PRESETS[ppCriteriaIdx] ?? CRITERIA_PRESETS[0]!;
              const parsedSmall = parseCommaList(ppSmallPatternsText).map((s) => s.toLowerCase());
              const draftRanking: PointPersonRankingConfig = {
                primaryOrder: criteriaOrder[0] === "size" ? "size-first" : "family-first",
                criteriaOrder,
                familyOrder: ppFamilyOrder,
                smallModelPatterns:
                  parsedSmall.length > 0 ? parsedSmall : [...DEFAULT_POINT_PERSON_RANKING.smallModelPatterns],
              };
              const rosterCandidates = (props.sessions ?? []).filter(
                (s) => s.kind !== "assistant" && s.kind !== "work",
              );
              const previewDetails = resolveConversationPointPersonDetails({
                conversationId: "settings-preview",
                participants: rosterCandidates,
                ranking: draftRanking,
                harnessQuotas: props.harnessQuotas,
                probingQuotaKeys: props.probingQuotaKeys,
                disconnectedHosts: collectDisconnectedHosts(props.hosts),
              });
              const previewDesignated = previewDetails.designated;
              const previewEffective = previewDetails.effective;
              const familyFocused = contentFocused && ppField === 1;
              const clampedSlot = Math.max(0, Math.min(ppFamilySlotIdx, Math.max(0, ppFamilyOrder.length - 1)));
              return (
                <DialogFrame
                  embedded
                  title="Point person ranking"
                  embeddedAside="saved to workspace.json"
                  width={contentW}
                >
                  <Note
                    width={contentW}
                    text="Chooses who answers unmentioned team or group messages by default (per-conversation overrides always win)."
                  />
                  <box marginTop={1} flexDirection="column" flexShrink={0}>
                    <FieldRow focused={contentFocused && ppField === 0} label="Criteria order" labelWidth={labelW}>
                      <CycleValue
                        value={criteriaOrder.map((c) => CRITERION_LABELS[c]).join(" → ")}
                        focused={contentFocused && ppField === 0}
                        width={valueW}
                      />
                    </FieldRow>
                    <FieldRow focused={familyFocused} label="Family priority" labelWidth={labelW}>
                      <text wrapMode="none" height={1}>
                        {ppFamilyOrder.map((fam, idx) => {
                          const isPicked = familyFocused && idx === clampedSlot;
                          return (
                            <span key={fam}>
                              {idx > 0 ? <span fg={T.faint}>{" → "}</span> : null}
                              {isPicked ? (
                                <span fg={T.focus}>
                                  <b>{`[${fam}]`}</b>
                                </span>
                              ) : (
                                <span fg={familyFocused ? T.ink : T.dim}>{fam}</span>
                              )}
                            </span>
                          );
                        })}
                        <span fg={T.muted}>{"  ←→ pick · [/] move"}</span>
                      </text>
                    </FieldRow>
                    <InputFieldRow
                      focused={contentFocused && ppField === 2}
                      label="Small-model tokens"
                      labelWidth={labelW}
                      value={ppSmallPatternsText}
                      onChange={(next) => {
                        ppSmallPatternsTextRef.current = next;
                        setPpSmallPatternsText(next);
                      }}
                      placeholder="mini, haiku, flash, nano, small, lite"
                      inputRef={ppSmallPatternsInputRef}
                    />
                  </box>

                  <box marginTop={1} flexDirection="column" flexShrink={0}>
                    {previewDesignated ? (
                      <text fg={T.dim} wrapMode="none">
                        {truncateToWidth(
                          `Roster preview: ${previewDesignated.name} (${previewDesignated.model || previewDesignated.settings.model || "unknown"}) answers by default`,
                          contentW,
                        )}
                      </text>
                    ) : (
                      <Note width={contentW} text="Roster preview: no active team or standalone agents yet." />
                    )}
                    {previewDetails.isFallback && previewEffective && previewDesignated ? (
                      <text fg={T.warn} wrapMode="none">
                        {truncateToWidth(
                          `Active coverage: ${previewEffective.name} covering for ${previewDesignated.name}`,
                          contentW,
                        )}
                      </text>
                    ) : previewDetails.waitingForPointPerson ? (
                      <text fg={T.warn} wrapMode="none">
                        Waiting for a point person (all running members currently paused)
                      </text>
                    ) : null}
                  </box>

                  <StatusLine text={statusMsg} width={contentW} />
                  <ErrorLine text={error} />

                  <box flexGrow={1} />
                  <DialogFooter
                    width={contentW}
                    busy={saving}
                    busyLabel="Saving…"
                    hints={[
                      { key: "↑↓", label: "field", priority: 3 },
                      { key: "←→", label: ppField === 1 ? "pick family" : "change", priority: 2 },
                      { key: "[ / ]", label: "move family", priority: 2 },
                      { key: "↵", label: "save", priority: 4 },
                      { key: "esc", label: "sections", priority: 1 },
                    ]}
                  />
                </DialogFrame>
              );
            })()
          ) : activeSection === "quota" ? (
            <DialogFrame embedded title="Quota & Failover" embeddedAside="saved to config.json" width={contentW}>
              <FieldRow focused={contentFocused && quotaField === 0} label="Quota handling" labelWidth={labelW}>
                <ToggleValue
                  on={quotaEnabled}
                  note="pause exhausted buckets & cover automatically"
                  width={valueW}
                />
              </FieldRow>
              <FieldRow focused={contentFocused && quotaField === 1} label="Warning threshold" labelWidth={labelW}>
                <CycleValue
                  value={`${quotaWarnPct}%`}
                  note="proactive team heads-up (no handoff)"
                  focused={contentFocused && quotaField === 1}
                  width={valueW}
                />
              </FieldRow>
              <FieldRow focused={contentFocused && quotaField === 2} label="Reset buffer" labelWidth={labelW}>
                <CycleValue
                  value={`${quotaResetBufSec}s`}
                  note="wait after reported reset before probing"
                  focused={contentFocused && quotaField === 2}
                  width={valueW}
                />
              </FieldRow>
              <FieldRow focused={contentFocused && quotaField === 3} label="Notify team" labelWidth={labelW}>
                <ToggleValue
                  on={quotaNotifyTeam}
                  note="post deduplicated [quota] handoff notice"
                  width={valueW}
                />
              </FieldRow>
              <FieldRow focused={contentFocused && quotaField === 4} label="Auto-resume" labelWidth={labelW}>
                <ToggleValue
                  on={quotaAutoResume}
                  note="probe & resume paused sessions after reset"
                  width={valueW}
                />
              </FieldRow>

              <box marginTop={1} flexDirection="column" flexShrink={0}>
                <Note
                  width={contentW}
                  text="When the designated point person exhausts quota, the next ranked available teammate covers until recovery is confirmed."
                />
              </box>

              <StatusLine text={statusMsg} width={contentW} />
              <ErrorLine text={error} />

              <box flexGrow={1} />
              <DialogFooter
                width={contentW}
                busy={saving}
                busyLabel="Saving…"
                hints={[
                  { key: "↑↓", label: "field", priority: 3 },
                  { key: "←→", label: "change", priority: 2 },
                  { key: "↵", label: "save", priority: 4 },
                  { key: "Ctrl+S", label: "save", priority: 0 },
                  { key: "esc", label: "sections", priority: 1 },
                ]}
              />
            </DialogFrame>
          ) : activeSection === "notifications" ? (
            (() => {
              const clampedAgentIdx = Math.min(notifAgentIdx, Math.max(0, notifSessions.length - 1));
              const activeAgent = notifSessions[clampedAgentIdx];
              const activeAgentAllowed = activeAgent
                ? (notifAllowedOverrides[activeAgent.id] ?? Boolean(activeAgent.notificationsAllowed))
                : false;
              return (
                <DialogFrame
                  embedded
                  title="Notifications"
                  embeddedAside="saved to config.json"
                  width={contentW}
                >
                  <FieldRow focused={contentFocused && notifField === 0} label="Notifications" labelWidth={labelW}>
                    <ToggleValue
                      on={notifEnabled}
                      note="allow authorized agents to send push alerts"
                      width={valueW}
                    />
                  </FieldRow>
                  <FieldRow focused={contentFocused && notifField === 1} label="macOS banner" labelWidth={labelW}>
                    <ToggleValue
                      on={notifMacos}
                      note="show local Notification Center banner"
                      width={valueW}
                    />
                  </FieldRow>
                  <FieldRow focused={contentFocused && notifField === 2} label="Rate limit" labelWidth={labelW}>
                    <CycleValue
                      value={`${notifMaxPerHour} / hr`}
                      note="max notifications per agent per rolling hour"
                      focused={contentFocused && notifField === 2}
                      width={valueW}
                    />
                  </FieldRow>
                  <InputFieldRow
                    focused={contentFocused && notifField === 3}
                    label="ntfy server"
                    labelWidth={labelW}
                    value={ntfyServerText}
                    onChange={(next) => {
                      ntfyServerTextRef.current = next;
                      setNtfyServerText(next);
                    }}
                    placeholder="https://ntfy.sh"
                    inputRef={ntfyServerInputRef}
                  />
                  <InputFieldRow
                    focused={contentFocused && notifField === 4}
                    label="ntfy topic"
                    labelWidth={labelW}
                    value={ntfyTopicText}
                    onChange={(next) => {
                      ntfyTopicTextRef.current = next;
                      setNtfyTopicText(next);
                    }}
                    placeholder="(e.g. hq2-alerts-xxxx)"
                    inputRef={ntfyTopicInputRef}
                  />
                  <InputFieldRow
                    focused={contentFocused && notifField === 5}
                    label="ntfy token"
                    labelWidth={labelW}
                    value={ntfyTokenText}
                    onChange={(next) => {
                      ntfyTokenTextRef.current = next;
                      setNtfyTokenText(next);
                    }}
                    placeholder={
                      ntfyHasToken
                        ? "(token set — leave blank to keep)"
                        : "(optional write-only bearer token)"
                    }
                    inputRef={ntfyTokenInputRef}
                  />
                  <FieldRow focused={contentFocused && notifField === 6} label="Agent allowlist" labelWidth={labelW}>
                    {activeAgent ? (
                      <CycleValue
                        value={`${activeAgent.name}: ${activeAgentAllowed ? "allowed" : "revoked"}`}
                        note={`←→ pick (${clampedAgentIdx + 1}/${notifSessions.length}) · space toggle`}
                        focused={contentFocused && notifField === 6}
                        width={valueW}
                      />
                    ) : (
                      <text fg={T.muted} wrapMode="none" height={1}>
                        no active agents
                      </text>
                    )}
                  </FieldRow>

                  <box marginTop={1} flexDirection="column" flexShrink={0}>
                    <Note
                      width={contentW}
                      text="ntfy token is write-only: stored tokens are never displayed. Leave blank to keep existing token."
                    />
                  </box>

                  <StatusLine text={statusMsg} width={contentW} />
                  <ErrorLine text={error} />

                  <box flexGrow={1} />
                  <DialogFooter
                    width={contentW}
                    busy={saving}
                    busyLabel="Saving…"
                    hints={[
                      { key: "↑↓", label: "field", priority: 3 },
                      { key: "←→", label: notifField === 6 ? "agent" : "change", priority: 2 },
                      { key: "space", label: "toggle", priority: 2 },
                      { key: "↵", label: "save", priority: 4 },
                      { key: "esc", label: "sections", priority: 1 },
                    ]}
                  />
                </DialogFrame>
              );
            })()
          ) : activeSection === "appearance" ? (
            <DialogFrame embedded title="Appearance & Review Viewer" embeddedAside="tui.json + viewer.json" width={contentW}>
              <FieldRow focused={contentFocused && appearanceField === 0} label="Theme" labelWidth={labelW}>
                <CycleValue
                  value={themeName}
                  note={envPins.theme ? `pinned by ${envPins.theme}` : THEME_NOTES[themeName]}
                  focused={contentFocused && appearanceField === 0}
                  width={valueW}
                />
              </FieldRow>
              <box flexDirection="row" height={1} flexShrink={0}>
                <text width={2 + labelW} height={1} wrapMode="none" fg={T.muted}>
                  {"  Preview"}
                </text>
                <text height={1} wrapMode="none">
                  {(["paper", "pane", "elevated", "selection", "border"] as const).map((k) => (
                    <span key={k} bg={preview[k]}>
                      {"   "}
                    </span>
                  ))}
                  <span fg={T.faint}>{"  "}</span>
                  {(["working", "warn", "danger", "focus", "cobalt"] as const).map((k) => (
                    <span key={k} fg={preview[k]}>
                      {"● "}
                    </span>
                  ))}
                </text>
              </box>
              <box flexDirection="row" height={1} flexShrink={0}>
                <text width={2 + labelW} height={1} wrapMode="none">
                  {" "}
                </text>
                <text height={1} wrapMode="none" bg={preview.paper}>
                  <span fg={preview.ink} bg={preview.paper}>
                    {" ink "}
                  </span>
                  <span fg={preview.dim} bg={preview.paper}>
                    {"dim "}
                  </span>
                  <span fg={preview.muted} bg={preview.paper}>
                    {"muted "}
                  </span>
                  <span fg={preview.focus} bg={preview.selection}>
                    {"▸ selected "}
                  </span>
                </text>
              </box>
              <FieldRow focused={contentFocused && appearanceField === 1} label="Mouse support" labelWidth={labelW}>
                <ToggleValue
                  on={mouseOn}
                  note={envPins.mouse ? `pinned by ${envPins.mouse}` : "scroll wheel & click · applies on next launch"}
                  width={valueW}
                />
              </FieldRow>
              <FieldRow focused={contentFocused && appearanceField === 2} label="Reduced motion" labelWidth={labelW}>
                <ToggleValue
                  on={reducedOn}
                  note={envPins.reducedMotion ? `pinned by ${envPins.reducedMotion}` : "static spinners, no shimmer"}
                  width={valueW}
                />
              </FieldRow>
              <FieldRow focused={contentFocused && appearanceField === 3} label="Local analytics" labelWidth={labelW}>
                <ToggleValue
                  on={analyticsOn}
                  note={analyticsPinnedBy ? `pinned by ${analyticsPinnedBy}` : "local-only, no message text"}
                  width={valueW}
                />
              </FieldRow>
              <FieldRow focused={contentFocused && appearanceField === 4} label="Review viewer" labelWidth={labelW}>
                <CycleValue
                  value={viewerSurfaceChoice ?? `default (${initialViewerInfo.surface})`}
                  note={
                    viewerSurfacePinnedBy
                      ? `pinned by ${viewerSurfacePinnedBy}`
                      : viewerSurfaceChoice === "viewer"
                        ? "docked macOS window (viewer.json)"
                        : viewerSurfaceChoice === "browser"
                          ? "default browser (viewer.json)"
                          : viewerSurfaceChoice === "iterm"
                            ? "iTerm2 browser tab (viewer.json)"
                            : "platform default (viewer.json)"
                  }
                  focused={contentFocused && appearanceField === 4}
                  width={valueW}
                />
              </FieldRow>
              <InputFieldRow
                focused={contentFocused && appearanceField === 5}
                label="ide2 binary"
                labelWidth={labelW}
                value={ide2BinText}
                onChange={(next) => {
                  ide2BinTextRef.current = next;
                  setIde2BinText(next);
                }}
                placeholder={
                  ide2BinPinnedBy
                    ? `(pinned by ${ide2BinPinnedBy})`
                    : "(auto-detect ide2 — ↵ save · Ctrl+X clear)"
                }
                inputRef={ide2BinInputRef}
              />
              <FieldRow focused={contentFocused && appearanceField === 6} label="Mention hints" labelWidth={labelW}>
                {mentionSuggestionsHasKey ? (
                  <ToggleValue
                    on={mentionSuggestionsOn}
                    note={
                      valueW >= 48
                        ? "TYPESAFE_API_KEY / JEV_API_KEY detected"
                        : "TYPESAFE/JEV API key detected"
                    }
                    width={valueW}
                  />
                ) : (
                  <text fg={T.muted} wrapMode="none" height={1}>
                    {truncateToWidth(
                      valueW >= 48
                        ? "needs a Jev API key (set TYPESAFE_API_KEY)"
                        : "needs a Jev API key",
                      valueW,
                    )}
                  </text>
                )}
              </FieldRow>
              <FieldRow focused={contentFocused && appearanceField === 7} label="Mention scope" labelWidth={labelW}>
                <CycleValue
                  value={mentionSuggestionsScope === "all_only" ? "@all only" : "all & peers"}
                  note="Tab inserts @mention in team composers"
                  focused={contentFocused && appearanceField === 7}
                  width={valueW}
                />
              </FieldRow>

              <box marginTop={1} flexDirection="column" flexShrink={0}>
                <Note width={contentW} text="Drag across text and release to copy. Hold Shift/Option for terminal selection." />
                <Note
                  width={contentW}
                  text="Env overrides (HQ2_THEME, HQ2_MOUSE, HQ2_REDUCED_MOTION, HQ2_ANALYTICS) always win."
                />
              </box>

              <StatusLine text={statusMsg} width={contentW} />
              <ErrorLine text={error} />

              <box flexGrow={1} />
              <DialogFooter
                width={contentW}
                hints={
                  appearanceField === 5
                    ? [
                        { key: "↑↓", label: "field", priority: 3 },
                        { key: "↵", label: "save path", priority: 4 },
                        { key: "Ctrl+X", label: "clear", priority: 2 },
                        { key: "esc", label: "sections", priority: 1 },
                      ]
                    : [
                        { key: "↑↓", label: "field", priority: 3 },
                        { key: "←→", label: "change", priority: 4 },
                        { key: "space", label: "toggle", priority: 2 },
                        { key: "esc", label: "sections", priority: 1 },
                      ]
                }
              />
            </DialogFrame>
          ) : activeSection === "teams" ? (
            (() => {
              const allItems: Array<{ kind: "team"; team: Team } | { kind: "group"; group: GroupChat }> = [
                ...teams.map((team) => ({ kind: "team" as const, team })),
                ...groups.map((group) => ({ kind: "group" as const, group })),
              ];
              const visibleItems = allItems.slice(teamStart, teamStart + teamViewport);
              const selectedItem = allItems[clampedTeamIdx];
              const asideText =
                groups.length > 0
                  ? `${teams.length} team${teams.length === 1 ? "" : "s"} · ${groups.length} group${groups.length === 1 ? "" : "s"}`
                  : `${teams.length} team${teams.length === 1 ? "" : "s"}`;
              return (
                <DialogFrame
                  embedded
                  title="Teams"
                  embeddedAside={asideText}
                  width={contentW}
                >
                  {allItems.length === 0 ? (
                    <Note width={contentW} text="No teams yet. Create one with /team." />
                  ) : (
                    visibleItems.map((item, i) => {
                      const idx = teamStart + i;
                      const sel = contentFocused && idx === clampedTeamIdx;
                      if (item.kind === "team") {
                        const team = item.team;
                        return (
                          <ListRow key={team.id} selected={sel} height={2}>
                            <text wrapMode="none" height={1} fg={sel ? T.ink : T.dim}>
                              {sel ? <b>{truncateToWidth(`#${team.name}`, contentW - 2)}</b> : truncateToWidth(`#${team.name}`, contentW - 2)}
                            </text>
                            <text wrapMode="none" height={1} fg={T.muted}>
                              {teamHelperSummary(team, contentW - 2, activeHelpersByTeam.get(team.id) ?? 0)}
                            </text>
                          </ListRow>
                        );
                      }
                      const group = item.group;
                      const convId = groupConversationId(group.id);
                      const members = resolveGroupMemberSessions(group, props.sessions ?? [], props.assistant?.session);
                      const overrideId =
                        groupOverrideMap[convId] !== undefined
                          ? groupOverrideMap[convId]
                          : (props.pointPersonByConversation?.[convId] ?? group.pointPersonId ?? null);
                      const overrideName = overrideId
                        ? (members.find((m) => m.id === overrideId)?.name ?? overrideId)
                        : "auto (ranking)";
                      return (
                        <ListRow key={`group:${group.id}`} selected={sel} height={2}>
                          <text wrapMode="none" height={1} fg={sel ? T.ink : T.dim}>
                            {sel ? <b>{truncateToWidth(`group · ${group.name}`, contentW - 2)}</b> : truncateToWidth(`group · ${group.name}`, contentW - 2)}
                          </text>
                          <text wrapMode="none" height={1} fg={T.muted}>
                            {truncateToWidth(`Point person: ${overrideName}  (←→ cycle)`, contentW - 2)}
                          </text>
                        </ListRow>
                      );
                    })
                  )}

                  <StatusLine text={statusMsg} width={contentW} />
                  <ErrorLine text={error} />

                  <box flexGrow={1} />
                  <DialogFooter
                    width={contentW}
                    hints={
                      selectedItem?.kind === "group"
                        ? [
                            { key: "↑↓", label: "select", priority: 3 },
                            { key: "←→", label: "point person", priority: 4 },
                            { key: "esc", label: "sections", priority: 1 },
                          ]
                        : allItems.length > 0
                          ? [
                              { key: "↑↓", label: "team", priority: 3 },
                              { key: "↵", label: "team settings", priority: 4 },
                              { key: "esc", label: "sections", priority: 1 },
                            ]
                          : [{ key: "esc", label: "sections", priority: 1 }]
                    }
                  />
                </DialogFrame>
              );
            })()
          ) : activeSection === "board" ? (
            <box flexDirection="column" width={contentW} height={innerH} flexShrink={0}>
              <box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0} marginBottom={1}>
                <text wrapMode="none" height={1}>
                  <span fg={boardSubTab === "connection" ? T.focus : T.muted}>
                    {boardSubTab === "connection" ? <b>{"▸ Connection"}</b> : "  Connection"}
                  </span>
                  <span fg={T.faint}>{"   "}</span>
                  <span fg={boardSubTab === "routing" ? T.focus : T.muted}>
                    {boardSubTab === "routing" ? <b>{"▸ Routing & Sync"}</b> : "  Routing & Sync"}
                  </span>
                </text>
                <text fg={T.muted} wrapMode="none" height={1}>
                  {"Ctrl+T switch"}
                </text>
              </box>
              {boardSubTab === "connection" ? (
                <BoardSetupModal
                  width={contentW}
                  cwd={props.cwd}
                  initialStatus={props.boardAuth}
                  embedded={true}
                  active={contentFocused && boardSubTab === "connection"}
                  loadStatus={props.loadBoardStatus}
                  onRunVercelLogin={props.onRunVercelLogin}
                  onConfigure={props.onConfigureBoard}
                  onClose={() => updateFocusPane("nav")}
                />
              ) : (
                <DialogFrame embedded title="Board Routing & Sync" embeddedAside="saved to config.json" width={contentW}>
                  <FieldRow focused={contentFocused && boardRoutingField === 0} label="Poll interval" labelWidth={labelW}>
                    <CycleValue
                      value={`${boardPollMs}ms`}
                      note="board polling cadence"
                      focused={contentFocused && boardRoutingField === 0}
                      width={valueW}
                    />
                  </FieldRow>
                  <FieldRow focused={contentFocused && boardRoutingField === 1} label="Chatter max" labelWidth={labelW}>
                    <CycleValue
                      value={`${chatterMax} wakeups`}
                      note="peer wakeups before pause"
                      focused={contentFocused && boardRoutingField === 1}
                      width={valueW}
                    />
                  </FieldRow>
                  <FieldRow focused={contentFocused && boardRoutingField === 2} label="Chatter window" labelWidth={labelW}>
                    <CycleValue
                      value={formatChatterWindow(chatterWindowMs)}
                      note="rolling chatter window"
                      focused={contentFocused && boardRoutingField === 2}
                      width={valueW}
                    />
                  </FieldRow>
                  <InputFieldRow
                    focused={contentFocused && boardRoutingField === 3}
                    label="Paired actor IDs"
                    labelWidth={labelW}
                    value={pairedActorsText}
                    onChange={(next) => {
                      pairedActorsTextRef.current = next;
                      setPairedActorsText(next);
                    }}
                    placeholder="(e.g. U123, slack::U456)"
                    inputRef={pairedActorsInputRef}
                  />
                  <InputFieldRow
                    focused={contentFocused && boardRoutingField === 4}
                    label="Paired handles"
                    labelWidth={labelW}
                    value={pairedHandlesText}
                    onChange={(next) => {
                      pairedHandlesTextRef.current = next;
                      setPairedHandlesText(next);
                    }}
                    placeholder="(e.g. @alice, slack::alice)"
                    inputRef={pairedHandlesInputRef}
                  />
                  <InputFieldRow
                    focused={contentFocused && boardRoutingField === 5}
                    label="Trusted principals"
                    labelWidth={labelW}
                    value={trustedPrincipalsText}
                    onChange={(next) => {
                      trustedPrincipalsTextRef.current = next;
                      setTrustedPrincipalsText(next);
                    }}
                    placeholder="(e.g. slack-sync-bot)"
                    inputRef={trustedPrincipalsInputRef}
                  />
                  <InputFieldRow
                    focused={contentFocused && boardRoutingField === 6}
                    label="Slack-synced ch"
                    labelWidth={labelW}
                    value={slackChannelsText}
                    onChange={(next) => {
                      slackChannelsTextRef.current = next;
                      setSlackChannelsText(next);
                    }}
                    placeholder="(comma-separated Board channels)"
                    inputRef={slackChannelsInputRef}
                  />

                  <box marginTop={1} flexDirection="column" flexShrink={0}>
                    <Note
                      width={contentW}
                      text="Preserve exact <principal>::<actor> entries for external Slack/bridge human identities."
                    />
                  </box>

                  <StatusLine text={statusMsg} width={contentW} />
                  <ErrorLine text={error} />

                  <box flexGrow={1} />
                  <DialogFooter
                    width={contentW}
                    busy={saving}
                    busyLabel="Saving…"
                    hints={[
                      { key: "↑↓", label: "field", priority: 3 },
                      { key: "←→", label: "change", priority: 2 },
                      { key: "Ctrl+T", label: "connection", priority: 2 },
                      { key: "↵", label: "save", priority: 4 },
                      { key: "esc", label: "sections", priority: 1 },
                    ]}
                  />
                </DialogFrame>
              )}
            </box>
          ) : activeSection === "templates" ? (
            <TemplatesModal
              width={contentW}
              data={props.templates}
              repoRoot={props.repoRoot}
              height={innerH}
              embedded={true}
              active={contentFocused}
              onEdit={props.onEditTemplate}
              onReset={props.onResetTemplate}
              onRefresh={props.onRefreshTemplates}
              onClose={() => updateFocusPane("nav")}
            />
          ) : activeSection === "plugins" ? (
            <box flexDirection="column" width={contentW} height={innerH} flexShrink={0}>
              <box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0} marginBottom={1}>
                <text wrapMode="none" height={1}>
                  <span fg={pluginsSubTab === "installed" ? T.focus : T.muted}>
                    {pluginsSubTab === "installed" ? <b>{"▸ Installed"}</b> : "  Installed"}
                  </span>
                  <span fg={T.faint}>{"   "}</span>
                  <span fg={pluginsSubTab === "integrations" ? T.focus : T.muted}>
                    {pluginsSubTab === "integrations" ? <b>{"▸ Approvals & Slack"}</b> : "  Approvals & Slack"}
                  </span>
                </text>
                <text fg={T.muted} wrapMode="none" height={1}>
                  {"Ctrl+T switch"}
                </text>
              </box>
              {pluginsSubTab === "installed" ? (
                <PluginModal
                  width={contentW}
                  plugins={props.plugins}
                  embedded={true}
                  active={contentFocused && pluginsSubTab === "installed"}
                  height={Math.max(10, innerH - 2)}
                  onToggle={props.onTogglePlugin}
                  onRemove={props.onRemovePlugin}
                  onInstall={props.onInstallPlugin}
                  onClose={() => updateFocusPane("nav")}
                />
              ) : (
                <DialogFrame embedded title="Plugin Approvals & Slack" embeddedAside="config.json + plugin" width={contentW}>
                  <FieldRow focused={contentFocused && integrationsField === 0} label="Plugin approvals" labelWidth={labelW}>
                    <ToggleValue
                      on={pluginApprovalsOn}
                      note="live master switch for Slack / phone approvals"
                      width={valueW}
                    />
                  </FieldRow>
                  <FieldRow focused={contentFocused && integrationsField === 1} label="Team scope" labelWidth={labelW}>
                    <CycleValue
                      value={approvalScopeMode === "all" ? "all teams" : "allowlist"}
                      note="which teams can approve via plugins"
                      focused={contentFocused && integrationsField === 1}
                      width={valueW}
                    />
                  </FieldRow>
                  <InputFieldRow
                    focused={contentFocused && integrationsField === 2}
                    label="Allowed team IDs"
                    labelWidth={labelW}
                    value={approvalTeamsText}
                    onChange={(next) => {
                      approvalTeamsTextRef.current = next;
                      setApprovalTeamsText(next);
                    }}
                    placeholder={
                      approvalScopeMode === "all"
                        ? "(ignored while scope is all teams)"
                        : "(comma-separated team IDs)"
                    }
                    inputRef={approvalTeamsInputRef}
                  />
                  {slackPlugin ? (
                    <>
                      <InputFieldRow
                        focused={contentFocused && integrationsField === 3}
                        label="Slack user ID"
                        labelWidth={labelW}
                        value={slackUserText}
                        onChange={(next) => {
                          slackUserTextRef.current = next;
                          setSlackUserText(next);
                        }}
                        placeholder="(e.g. U01234567)"
                        inputRef={slackUserInputRef}
                      />
                      <InputFieldRow
                        focused={contentFocused && integrationsField === 4}
                        label="Slack digest"
                        labelWidth={labelW}
                        value={slackDigestText}
                        onChange={(next) => {
                          slackDigestTextRef.current = next;
                          setSlackDigestText(next);
                        }}
                        placeholder="HH:MM or off"
                        inputRef={slackDigestInputRef}
                      />
                      <InputFieldRow
                        focused={contentFocused && integrationsField === 5}
                        label="Slack mappings"
                        labelWidth={labelW}
                        value={slackMapsText}
                        onChange={(next) => {
                          slackMapsTextRef.current = next;
                          setSlackMapsText(next);
                        }}
                        placeholder="(#slack=board/channel, ...)"
                        inputRef={slackMapsInputRef}
                      />
                    </>
                  ) : (
                    <box marginTop={1} flexShrink={0}>
                      <Note width={contentW} text="Slack plugin not installed/enabled — install it in Installed tab to configure Slack settings here." />
                    </box>
                  )}

                  <box marginTop={1} flexDirection="column" flexShrink={0}>
                    <Note
                      width={contentW}
                      text={
                        slackPlugin
                          ? `Slack tokens: bot ${slackStatus?.botToken ?? "checking…"} · app ${slackStatus?.appToken ?? "checking…"} (Keychain/0600 untouched).`
                          : "Approval scope and switch persist to config.json."
                      }
                    />
                  </box>

                  <StatusLine text={statusMsg} width={contentW} />
                  <ErrorLine text={error} />

                  <box flexGrow={1} />
                  <DialogFooter
                    width={contentW}
                    busy={saving}
                    busyLabel="Saving…"
                    hints={[
                      { key: "↑↓", label: "field", priority: 3 },
                      { key: "←→", label: "change", priority: 2 },
                      { key: "Ctrl+T", label: "installed", priority: 2 },
                      { key: "↵", label: "save", priority: 4 },
                      { key: "esc", label: "sections", priority: 1 },
                    ]}
                  />
                </DialogFrame>
              )}
            </box>
          ) : (
            <HostModal
              width={contentW}
              hosts={props.hosts}
              embedded={true}
              active={contentFocused}
              height={innerH}
              onAddHost={props.onAddHost}
              onRemoveHost={props.onRemoveHost}
              onClose={() => updateFocusPane("nav")}
            />
          )}
        </box>
      </box>
    </DialogFrame>
  );
}
