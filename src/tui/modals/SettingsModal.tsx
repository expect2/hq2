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
  type EffortLevel,
  type HarnessId,
  type HarnessProbeResult,
  type HostConfig,
  type HostRuntimeState,
  type InstalledPluginStatus,
  type RenderedSystemPromptPreview,
  type RestartAgentsForPromptResult,
  type Team,
  type UpdateHq2ConfigParams,
} from "../../shared/protocol.js";
import { getAnalyticsStatus, parseAnalyticsEnvOverride } from "../../shared/analytics.js";
import type { AllTemplatesResult } from "../../shared/templates.js";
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
  | "appearance"
  | "board"
  | "teams"
  | "templates"
  | "plugins"
  | "hosts";

const ALL_SECTIONS: Array<{ id: SettingsSection; label: string; shortcut: string }> = [
  { id: "assistant", label: "Assistant", shortcut: "S" },
  { id: "agent-prompt", label: "Agent prompt", shortcut: "" },
  { id: "appearance", label: "Appearance", shortcut: "" },
  { id: "board", label: "Board", shortcut: "B" },
  // Shown only when the host can open Team Settings (`onOpenTeamSettings`); no single-letter shortcut.
  { id: "teams", label: "Teams", shortcut: "" },
  { id: "templates", label: "Templates", shortcut: "T" },
  { id: "plugins", label: "Plugins", shortcut: "P" },
  { id: "hosts", label: "Hosts", shortcut: "H" },
];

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

const APPEARANCE_FIELD_COUNT = 4;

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
} {
  const out: { theme?: string; mouse?: string; reducedMotion?: string; analytics?: string } = {};
  if (env.HQ2_THEME?.trim()) out.theme = "HQ2_THEME";
  if (envFlagSet(env.HQ2_MOUSE)) out.mouse = "HQ2_MOUSE";
  if (envFlagSet(env.HQ2_REDUCED_MOTION)) out.reducedMotion = "HQ2_REDUCED_MOTION";
  if (parseAnalyticsEnvOverride(env).set) out.analytics = "HQ2_ANALYTICS";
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
  const [appearanceField, setAppearanceField] = useState(0);
  const appearanceFieldRef = useRef(0);

  const updateAppearanceField = (next: number) => {
    const norm = ((next % APPEARANCE_FIELD_COUNT) + APPEARANCE_FIELD_COUNT) % APPEARANCE_FIELD_COUNT;
    appearanceFieldRef.current = norm;
    setAppearanceField(norm);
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
    } else {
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
                paddingRight={1}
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
