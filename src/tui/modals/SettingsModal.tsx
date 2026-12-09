import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useMemo, useRef, useState } from "react";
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
  type PluginApprovalConfig,
  type QuotaConfig,
  type RenderedSystemPromptPreview,
  type RestartAgentsForPromptResult,
  type SetPluginApprovalsParams,
  type Team,
  type UpdateHq2ConfigParams,
} from "../../shared/protocol.js";
import { getAnalyticsStatus, parseAnalyticsEnvOverride } from "../../shared/analytics.js";
import { isPreviewHq2Home } from "../../shared/paths.js";
import type { AllTemplatesResult } from "../../shared/templates.js";
import {
  collectDisconnectedHosts,
  DEFAULT_POINT_PERSON_RANKING,
  normalizeCriteriaOrder,
  resolveConversationPointPersonDetails,
  type ModelFamily,
  type PointPersonCriterion,
  type PointPersonRankingConfig,
} from "../../shared/workspace.js";
import {
  readOperatorViewerSurface,
  writeOperatorViewerSurface,
  type ViewerSurface,
  type ViewerSurfaceSource,
} from "../../daemon/viewer-pref.js";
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
const VIEWER_SURFACE_OPTIONS: ViewerSurface[] = ["viewer", "browser"];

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
  /** Slack-synced Board channels (`snapshot.slackSyncedChannels`). */
  slackSyncedChannels?: string[];
  /** Saves live phone / plugin approvals toggle (`config.setPluginApprovals`). */
  onSetPluginApprovals?: (params: SetPluginApprovalsParams) => Promise<PluginApprovalConfig | void>;
  /** True when running in preview mode (disables operator viewer preference writes). */
  previewMode?: boolean;
  /** Optional custom viewer-surface reader/writer for isolated tests. */
  viewerSurfaceInfo?: { surface: ViewerSurface; source: ViewerSurfaceSource };
  onChangeViewerSurface?: (next: ViewerSurface) => void;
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

const APPEARANCE_FIELD_COUNT = 5;
const POINT_PERSON_FIELD_COUNT = 2;
const QUOTA_FIELD_COUNT = 5;
const NOTIFICATIONS_FIELD_COUNT = 4;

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
} {
  const out: {
    theme?: string;
    mouse?: string;
    reducedMotion?: string;
    analytics?: string;
    viewerSurface?: string;
  } = {};
  if (env.HQ2_THEME?.trim()) out.theme = "HQ2_THEME";
  if (envFlagSet(env.HQ2_MOUSE)) out.mouse = "HQ2_MOUSE";
  if (envFlagSet(env.HQ2_REDUCED_MOTION)) out.reducedMotion = "HQ2_REDUCED_MOTION";
  if (parseAnalyticsEnvOverride(env).set) out.analytics = "HQ2_ANALYTICS";
  if (env.HQ2_VIEWER_SURFACE?.trim()) out.viewerSurface = "HQ2_VIEWER_SURFACE";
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
  const [assistantField, setAssistantField] = useState(0);
  const assistantFieldRef = useRef(0);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ASSISTANT_FIELD_COUNT = 8;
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

  const saveAssistantSettings = () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    const chosenHarness = harnessOptions[assistantHarnessIdxRef.current] ?? null;
    const chosenEffort = EFFORT_CYCLE[effortIdxRef.current];
    const chosenPolicy = POLICY_CYCLE[policyIdxRef.current] ?? "ask";
    const chosenDefaultHarness = defaultHarnessOptions[defaultHarnessIdxRef.current] ?? null;

    void props
      .onUpdateConfig({
        defaultHarness: chosenDefaultHarness,
        agyAutoApproveHq2Tools: agyAutoApproveOnRef.current,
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
  const initialAgyAutoApprove = props.agyAutoApproveHq2Tools !== false;
  const [agyAutoApproveOn, setAgyAutoApproveOn] = useState(initialAgyAutoApprove);
  const agyAutoApproveOnRef = useRef(initialAgyAutoApprove);
  const initialViewerInfo = useMemo(
    () => props.viewerSurfaceInfo ?? readOperatorViewerSurface(),
    [],
  );
  const [viewerSurface, setViewerSurface] = useState<ViewerSurface>(initialViewerInfo.surface);
  const viewerSurfaceRef = useRef<ViewerSurface>(initialViewerInfo.surface);
  const viewerSurfacePinnedBy =
    envPins.viewerSurface ?? (initialViewerInfo.source === "env" ? "HQ2_VIEWER_SURFACE" : undefined);
  const [appearanceField, setAppearanceField] = useState(0);
  const appearanceFieldRef = useRef(0);

  const updateAppearanceField = (next: number) => {
    const norm = ((next % APPEARANCE_FIELD_COUNT) + APPEARANCE_FIELD_COUNT) % APPEARANCE_FIELD_COUNT;
    appearanceFieldRef.current = norm;
    setAppearanceField(norm);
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
  const [ppField, setPpField] = useState(0);
  const ppFieldRef = useRef(0);

  const updatePpField = (next: number) => {
    const norm = ((next % POINT_PERSON_FIELD_COUNT) + POINT_PERSON_FIELD_COUNT) % POINT_PERSON_FIELD_COUNT;
    ppFieldRef.current = norm;
    setPpField(norm);
  };

  const buildDraftPointPersonRanking = (): PointPersonRankingConfig => {
    const criteriaOrder = CRITERIA_PRESETS[ppCriteriaIdxRef.current] ?? CRITERIA_PRESETS[0]!;
    return {
      primaryOrder: criteriaOrder[0] === "size" ? "size-first" : "family-first",
      criteriaOrder: [...criteriaOrder],
      familyOrder: [...ppFamilyOrderRef.current],
      smallModelPatterns: [...baseRanking.smallModelPatterns],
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

  // ── Notifications & Phone / Plugin Approvals ──────────────────────────────────────────────────
  const initNotifEnabled = props.notificationsConfig?.enabled !== false;
  const initNotifMacos = props.notificationsConfig?.macosBanner !== false;
  const initNotifMaxPerHour = props.notificationsConfig?.maxPerHour ?? 5;
  const initPluginApprovals = props.pluginApprovalsEnabled !== false;
  const [notifEnabled, setNotifEnabled] = useState(initNotifEnabled);
  const notifEnabledRef = useRef(initNotifEnabled);
  const [notifMacos, setNotifMacos] = useState(initNotifMacos);
  const notifMacosRef = useRef(initNotifMacos);
  const [notifMaxPerHour, setNotifMaxPerHour] = useState(initNotifMaxPerHour);
  const notifMaxPerHourRef = useRef(initNotifMaxPerHour);
  const [pluginApprovalsOn, setPluginApprovalsOn] = useState(initPluginApprovals);
  const pluginApprovalsOnRef = useRef(initPluginApprovals);
  const [notifField, setNotifField] = useState(0);
  const notifFieldRef = useRef(0);

  const updateNotifField = (next: number) => {
    const norm = ((next % NOTIFICATIONS_FIELD_COUNT) + NOTIFICATIONS_FIELD_COUNT) % NOTIFICATIONS_FIELD_COUNT;
    notifFieldRef.current = norm;
    setNotifField(norm);
  };

  const togglePluginApprovalsLive = () => {
    const prev = pluginApprovalsOnRef.current;
    const next = !prev;
    pluginApprovalsOnRef.current = next;
    setPluginApprovalsOn(next);
    setError(null);
    setStatusMsg(null);
    if (!props.onSetPluginApprovals) {
      setStatusMsg(`Phone / plugin approvals ${next ? "on" : "off"}`);
      return;
    }
    void props
      .onSetPluginApprovals({ enabled: next })
      .then(() => {
        setStatusMsg(`Saved phone / plugin approvals ${next ? "on" : "off"}`);
      })
      .catch((err) => {
        pluginApprovalsOnRef.current = prev;
        setPluginApprovalsOn(prev);
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  const saveNotificationsSettings = () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    void props
      .onUpdateConfig({
        notifications: {
          enabled: notifEnabledRef.current,
          macosBanner: notifMacosRef.current,
          rateLimit: { maxPerHour: notifMaxPerHourRef.current },
        },
      })
      .then(() => {
        setStatusMsg(
          `Saved notifications (${notifEnabledRef.current ? "on" : "off"}, max ${notifMaxPerHourRef.current}/hr)`,
        );
        setSaving(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      });
  };

  // ── Teams (opens the existing Team Settings dialog) ───────────────────────────────────────────
  const [teamIdx, setTeamIdx] = useState(0);
  const teamIdxRef = useRef(0);
  const updateTeamIdx = (next: number) => {
    const n = teams.length;
    const norm = n === 0 ? 0 : ((next % n) + n) % n;
    teamIdxRef.current = norm;
    setTeamIdx(norm);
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
    } else {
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
      const curIdx = VIEWER_SURFACE_OPTIONS.indexOf(viewerSurfaceRef.current);
      const next =
        VIEWER_SURFACE_OPTIONS[
          ((curIdx < 0 ? 0 : curIdx) + delta + VIEWER_SURFACE_OPTIONS.length) %
            VIEWER_SURFACE_OPTIONS.length
        ]!;
      try {
        if (props.onChangeViewerSurface) {
          props.onChangeViewerSurface(next);
        } else {
          writeOperatorViewerSurface(next);
        }
        viewerSurfaceRef.current = next;
        setViewerSurface(next);
        setError(null);
        setStatusMsg(`Saved review viewer ${next} (next open)`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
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
    }
  };

  useTextPaste((raw) => {
    if (
      modelInputRef.current?.focused ||
      sourcePathInputRef.current?.focused ||
      bugRepoInputRef.current?.focused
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

    // Built-in `point-person` section: ↑/↓ field · ←/→/Space change · ↵/Ctrl+S save.
    if (curSec === "point-person") {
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
      if (key.name === "up" || key.sequence === "k") {
        key.preventDefault();
        updatePpField(ppFieldRef.current - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || key.sequence === "j") {
        key.preventDefault();
        updatePpField(ppFieldRef.current + 1);
        return;
      }
      if (key.name === "left" || key.sequence === "h" || key.name === "right" || key.name === "space" || key.sequence === "l") {
        key.preventDefault();
        const dir: 1 | -1 = key.name === "left" || key.sequence === "h" ? -1 : 1;
        if (ppFieldRef.current === 0) {
          const next = (ppCriteriaIdxRef.current + dir + CRITERIA_PRESETS.length) % CRITERIA_PRESETS.length;
          ppCriteriaIdxRef.current = next;
          setPpCriteriaIdx(next);
        } else {
          const cur = ppFamilyOrderRef.current;
          const next =
            cur.length > 1
              ? dir > 0
                ? [...cur.slice(1), cur[0]!]
                : [cur[cur.length - 1]!, ...cur.slice(0, -1)]
              : cur;
          ppFamilyOrderRef.current = next;
          setPpFamilyOrder(next);
        }
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        savePointPersonSettings();
        return;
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
      if (key.name === "up" || key.sequence === "k") {
        key.preventDefault();
        updateNotifField(notifFieldRef.current - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || key.sequence === "j") {
        key.preventDefault();
        updateNotifField(notifFieldRef.current + 1);
        return;
      }
      if (key.name === "left" || key.sequence === "h" || key.name === "right" || key.name === "space" || key.sequence === "l") {
        key.preventDefault();
        const dir: 1 | -1 = key.name === "left" || key.sequence === "h" ? -1 : 1;
        const f = notifFieldRef.current;
        if (f === 0) {
          const next = !notifEnabledRef.current;
          notifEnabledRef.current = next;
          setNotifEnabled(next);
        } else if (f === 1) {
          const next = !notifMacosRef.current;
          notifMacosRef.current = next;
          setNotifMacos(next);
        } else if (f === 2) {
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
        } else if (f === 3) {
          togglePluginApprovalsLive();
        }
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        if (notifFieldRef.current === 3) {
          togglePluginApprovalsLive();
        } else {
          saveNotificationsSettings();
        }
        return;
      }
      return;
    }

    // Built-in `appearance` section: ↑/↓ field · ←/→/Space/Enter change (applied + saved immediately).
    if (curSec === "appearance") {
      if (key.name === "escape") {
        key.preventDefault();
        updateFocusPane("nav");
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        key.preventDefault();
        updateAppearanceField(appearanceFieldRef.current - 1);
        return;
      }
      if (key.name === "down" || key.name === "tab" || key.sequence === "j") {
        key.preventDefault();
        updateAppearanceField(appearanceFieldRef.current + 1);
        return;
      }
      if (key.name === "left" || key.sequence === "h") {
        key.preventDefault();
        changeAppearance(appearanceFieldRef.current, -1);
        return;
      }
      if (key.name === "right" || key.name === "space" || key.name === "return" || key.sequence === "l") {
        key.preventDefault();
        changeAppearance(appearanceFieldRef.current, 1);
        return;
      }
      return;
    }

    // Built-in `teams` section: ↑/↓ team · ↵ opens that team's Team Settings.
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
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        const team = teams[Math.min(teamIdxRef.current, teams.length - 1)];
        if (team) props.onOpenTeamSettings?.(team);
        return;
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
  const clampedTeamIdx = Math.min(teamIdx, Math.max(0, teams.length - 1));
  // Embedded title (2) + footer (2); each team row is 2 lines tall.
  const teamViewport = Math.max(1, Math.floor((innerH - 4) / 2));
  const teamStart = windowStart(teams.length, teamViewport, clampedTeamIdx);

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

              <box marginTop={1} flexDirection="column" flexShrink={0}>
                <Note
                  width={contentW}
                  text="Board replies, posts, messages and artifacts by Antigravity & Grok. Everything else still asks."
                />
                <Note width={contentW} text="Changing the harness starts a fresh Assistant conversation (linked to the prior transcript)." />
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
                  { key: "←→", label: "cycle", priority: 2 },
                  { key: "↵", label: "save", priority: 4 },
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
              const draftRanking: PointPersonRankingConfig = {
                primaryOrder: criteriaOrder[0] === "size" ? "size-first" : "family-first",
                criteriaOrder,
                familyOrder: ppFamilyOrder,
                smallModelPatterns: baseRanking.smallModelPatterns,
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
                    <FieldRow focused={contentFocused && ppField === 1} label="Family priority" labelWidth={labelW}>
                      <CycleValue
                        value={ppFamilyOrder.join(" → ")}
                        focused={contentFocused && ppField === 1}
                        width={valueW}
                      />
                    </FieldRow>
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
                    <Note
                      width={contentW}
                      text={`Small-model tokens: ${baseRanking.smallModelPatterns.join(", ")}`}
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
              const ntfyTopic = props.notificationsConfig?.ntfyTopic;
              const ntfyServer = props.notificationsConfig?.ntfyServer || "https://ntfy.sh";
              const ntfySummary = ntfyTopic
                ? `ntfy: ${ntfyServer} / ${ntfyTopic}${props.notificationsConfig?.hasToken ? " (token set)" : ""}`
                : "ntfy: not configured (run `hq2 notify setup`)";
              const allowlistSummary =
                props.pluginApprovalTeamIds === undefined
                  ? "Team allowlist: all teams"
                  : props.pluginApprovalTeamIds.length === 0
                    ? "Team allowlist: none"
                    : `Team allowlist: ${props.pluginApprovalTeamIds.join(", ")}`;
              const pairedCount =
                (props.pairedHumanActorIds?.length ?? 0) + (props.pairedHumanHandles?.length ?? 0);
              const slackCount = props.slackSyncedChannels?.length ?? 0;
              return (
                <DialogFrame
                  embedded
                  title="Notifications & Phone Approvals"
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
                  <FieldRow focused={contentFocused && notifField === 3} label="Phone approvals" labelWidth={labelW}>
                    <ToggleValue
                      on={pluginApprovalsOn}
                      note="live switch for Slack / plugin approvals"
                      width={valueW}
                    />
                  </FieldRow>

                  <box marginTop={1} flexDirection="column" flexShrink={0}>
                    <Note width={contentW} text={ntfySummary} />
                    <Note width={contentW} text={allowlistSummary} />
                    <Note
                      width={contentW}
                      text={`Paired humans: ${pairedCount} · Slack synced channels: ${slackCount}`}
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
              );
            })()
          ) : activeSection === "appearance" ? (
            <DialogFrame embedded title="Appearance" embeddedAside="saved to tui.json" width={contentW}>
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
                  value={viewerSurface}
                  note={
                    viewerSurfacePinnedBy
                      ? `pinned by ${viewerSurfacePinnedBy}`
                      : viewerSurface === "viewer"
                        ? "docked macOS window (viewer.json)"
                        : "default browser (viewer.json)"
                  }
                  focused={contentFocused && appearanceField === 4}
                  width={valueW}
                />
              </FieldRow>

              <box marginTop={1} flexDirection="column" flexShrink={0}>
                <Note width={contentW} text="Drag across text and release to copy it." />
                <Note width={contentW} text="For terminal selection, hold Shift or Option while dragging." />
                <Note width={contentW} text="Environment overrides (HQ2_THEME, HQ2_MOUSE, HQ2_REDUCED_MOTION, HQ2_ANALYTICS) always win." />
              </box>

              <StatusLine text={statusMsg} width={contentW} />
              <ErrorLine text={error} />

              <box flexGrow={1} />
              <DialogFooter
                width={contentW}
                hints={[
                  { key: "↑↓", label: "field", priority: 3 },
                  { key: "←→", label: "change", priority: 4 },
                  { key: "space", label: "toggle", priority: 2 },
                  { key: "esc", label: "sections", priority: 1 },
                ]}
              />
            </DialogFrame>
          ) : activeSection === "teams" ? (
            <DialogFrame
              embedded
              title="Teams"
              embeddedAside={`${teams.length} team${teams.length === 1 ? "" : "s"}`}
              width={contentW}
            >
              {teams.length === 0 ? (
                <Note width={contentW} text="No teams yet. Create one with /team." />
              ) : (
                teams.slice(teamStart, teamStart + teamViewport).map((team, i) => {
                  const idx = teamStart + i;
                  const sel = contentFocused && idx === clampedTeamIdx;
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
                })
              )}

              <box flexGrow={1} />
              <DialogFooter
                width={contentW}
                hints={
                  teams.length > 0
                    ? [
                        { key: "↑↓", label: "team", priority: 3 },
                        { key: "↵", label: "team settings", priority: 4 },
                        { key: "esc", label: "sections", priority: 1 },
                      ]
                    : [{ key: "esc", label: "sections", priority: 1 }]
                }
              />
            </DialogFrame>
          ) : activeSection === "board" ? (
            <BoardSetupModal
              width={contentW}
              cwd={props.cwd}
              initialStatus={props.boardAuth}
              embedded={true}
              active={contentFocused}
              loadStatus={props.loadBoardStatus}
              onRunVercelLogin={props.onRunVercelLogin}
              onConfigure={props.onConfigureBoard}
              onClose={() => updateFocusPane("nav")}
            />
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
            <PluginModal
              width={contentW}
              plugins={props.plugins}
              embedded={true}
              active={contentFocused}
              height={innerH}
              onToggle={props.onTogglePlugin}
              onRemove={props.onRemovePlugin}
              onInstall={props.onInstallPlugin}
              onClose={() => updateFocusPane("nav")}
            />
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
