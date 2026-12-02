import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useRef, useState } from "react";
import type {
  AssistantCodeEditPolicy,
  AssistantStateSnapshot,
  BoardAuthStatus,
  ConfigureBoardParams,
  EffortLevel,
  HarnessId,
  HarnessProbeResult,
  HostConfig,
  HostRuntimeState,
  InstalledPluginStatus,
  UpdateHq2ConfigParams,
} from "../../shared/protocol.js";
import type { AllTemplatesResult } from "../../shared/templates.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste } from "../session.js";
import { insertTextAtCursor, SingleLineInput } from "../TextInputBox.js";
import { T, truncate } from "../tokens.js";
import { BoardSetupModal } from "./BoardSetupModal.js";
import { HostModal } from "./HostModal.js";
import { PluginModal } from "./PluginModal.js";
import { TemplatesModal } from "./TemplatesModal.js";

export type SettingsSection = "assistant" | "board" | "templates" | "plugins" | "hosts";

const SECTIONS: Array<{ id: SettingsSection; label: string; shortcut: string }> = [
  { id: "assistant", label: "Assistant", shortcut: "S" },
  { id: "board", label: "Board", shortcut: "B" },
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
  onEditTemplate(params: { kind: "team" | "system"; name: string; scope: "user" | "repo" }): Promise<void>;
  onResetTemplate(params: { kind: "team" | "system"; name: string; scope: "user" | "repo" }): Promise<void>;
  onRefreshTemplates(): Promise<void>;
  onTogglePlugin(id: string, enabled: boolean): Promise<void>;
  onRemovePlugin(id: string): Promise<void>;
  onInstallPlugin(spec: string): Promise<void>;
  onAddHost(host: HostConfig): Promise<void>;
  onRemoveHost(alias: string): Promise<void>;
  onClose(): void;
}

export function SettingsModal(props: SettingsModalProps) {
  const app = useApp();
  const initialIdx = Math.max(
    0,
    SECTIONS.findIndex((s) => s.id === (props.initialSection ?? "assistant")),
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

  const ASSISTANT_FIELD_COUNT = 7;
  const activeSection = SECTIONS[sectionIdx]?.id ?? "assistant";

  const updateSectionIdx = (next: number) => {
    const norm = ((next % SECTIONS.length) + SECTIONS.length) % SECTIONS.length;
    sectionIdxRef.current = norm;
    setSectionIdx(norm);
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

  const applyAssistantPaste = (raw: string) => {
    if (focusPaneRef.current !== "content") return;
    const curSec = SECTIONS[sectionIdxRef.current]?.id ?? "assistant";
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
    const curSec = SECTIONS[sectionIdxRef.current]?.id ?? "assistant";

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
    }
  });

  const modalHeight = Math.max(18, Math.min(34, props.height ?? 26));
  const selectedHarnessId = harnessOptions[assistantHarnessIdx] ?? null;
  const selectedHarnessProbe = selectedHarnessId
    ? installedHarnesses.find((h) => h.id === selectedHarnessId)
    : undefined;
  const harnessLabel = selectedHarnessId
    ? `◀ ${selectedHarnessId} ▶${selectedHarnessProbe?.version ? ` (${truncate(selectedHarnessProbe.version, 26)})` : ""}`
    : installedHarnesses.length === 0
      ? "◀ disabled ▶ (no harnesses installed)"
      : "◀ disabled ▶";
  const effortLabel = `◀ ${EFFORT_CYCLE[effortIdx] ?? "inherit"} ▶`;
  const policyVal = POLICY_CYCLE[policyIdx] ?? "ask";
  const policyLabel =
    policyVal === "ask"
      ? "◀ ask ▶ (explicit authorization required)"
      : "◀ read-only ▶ (never edit hq2 source)";
  const defaultHarnessLabel = `◀ ${defaultHarnessOptions[defaultHarnessIdx] ?? "auto"} ▶`;
  const autoSourceHint = props.assistant?.sourceRepoPath
    ? `(auto: ${truncate(props.assistant.sourceRepoPath, 42)})`
    : "(not detected — enter path to hq2 git repo)";

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      padding={1}
      width="94%"
      height={modalHeight}
    >
      {/* Unified Header */}
      <box flexDirection="row" justifyContent="space-between" height={1} marginBottom={1}>
        <text fg={T.ink} wrapMode="none" height={1}>
          <b>hq2 Settings</b>
          <span fg={T.dim}> · {SECTIONS[sectionIdx]?.label}</span>
        </text>
        <text fg={T.muted} wrapMode="none" height={1}>
          {focusPane === "nav"
            ? "↑/↓ section · Enter/→ edit · Esc close"
            : "Esc back to sections · [S/B/T/P/H] direct jump"}
        </text>
      </box>

      {/* 2-Pane Split */}
      <box flexDirection="row" flexGrow={1} gap={1}>
        {/* Left Navigation */}
        <box
          flexDirection="column"
          width={18}
          backgroundColor={T.pane}
          border
          borderColor={focusPane === "nav" ? T.working : T.border}
          paddingLeft={1}
          paddingRight={1}
        >
          {SECTIONS.map((sec, idx) => {
            const isSel = idx === sectionIdx;
            return (
              <box
                key={sec.id}
                flexDirection="row"
                justifyContent="space-between"
                backgroundColor={isSel ? T.selection : T.pane}
                height={1}
              >
                <text fg={isSel ? T.ink : T.dim} wrapMode="none" height={1}>
                  {isSel ? "▸ " : "  "}
                  {isSel ? <b>{sec.label}</b> : sec.label}
                </text>
                <text fg={T.muted} wrapMode="none" height={1}>
                  [{sec.shortcut}]
                </text>
              </box>
            );
          })}
        </box>

        {/* Right Active Section Pane */}
        <box
          flexDirection="column"
          flexGrow={1}
          backgroundColor={T.elevated}
          border
          borderColor={focusPane === "content" ? T.working : T.border}
          paddingLeft={1}
          paddingRight={1}
        >
          {activeSection === "assistant" ? (
            <box flexDirection="column" flexGrow={1}>
              <box flexDirection="row" justifyContent="space-between" marginBottom={1} height={1}>
                <text fg={T.ink} wrapMode="none" height={1}>
                  <b>Assistant & General Settings</b>
                </text>
                <text fg={T.dim} wrapMode="none" height={1}>
                  {installedHarnesses.length} installed harness{installedHarnesses.length === 1 ? "" : "es"}
                </text>
              </box>

              <SettingsFieldRow
                focused={focusPane === "content" && assistantField === 0}
                label="Assistant Harness"
                value={harnessLabel}
              />
              <SettingsInputFieldRow
                focused={focusPane === "content" && assistantField === 1}
                label="Assistant Model"
                value={modelText}
                onChange={(next) => {
                  modelTextRef.current = next;
                  setModelText(next);
                }}
                placeholder="(default for harness)"
                inputRef={modelInputRef}
              />
              <SettingsFieldRow
                focused={focusPane === "content" && assistantField === 2}
                label="Assistant Effort"
                value={effortLabel}
              />
              <SettingsFieldRow
                focused={focusPane === "content" && assistantField === 3}
                label="hq2 Code Edits"
                value={policyLabel}
              />
              <SettingsInputFieldRow
                focused={focusPane === "content" && assistantField === 4}
                label="hq2 Source Repo"
                value={sourcePathText}
                onChange={(next) => {
                  sourcePathTextRef.current = next;
                  setSourcePathText(next);
                }}
                placeholder={autoSourceHint}
                inputRef={sourcePathInputRef}
              />
              <SettingsInputFieldRow
                focused={focusPane === "content" && assistantField === 5}
                label="Bug Report Repo"
                value={bugRepoText}
                onChange={(next) => {
                  bugRepoTextRef.current = next;
                  setBugRepoText(next);
                }}
                placeholder={`(default: ${props.assistant?.bugReportRepo ?? "expect2/hq2"})`}
                inputRef={bugRepoInputRef}
              />
              <SettingsFieldRow
                focused={focusPane === "content" && assistantField === 6}
                label="Default Harness"
                value={defaultHarnessLabel}
              />

              <box marginTop={1} flexDirection="column">
                <text fg={T.muted}>
                  Changing the Assistant harness starts a fresh conversation on the new harness (with a pointer to the prior transcript).
                </text>
                <text fg={T.muted}>
                  Edit the assistant system prompt anytime under Templates → system/assistant.
                </text>
              </box>

              {statusMsg ? (
                <box marginTop={1}>
                  <text fg={T.working}>{statusMsg}</text>
                </box>
              ) : null}
              {error ? (
                <box marginTop={1}>
                  <text fg={T.danger}>{error}</text>
                </box>
              ) : null}

              <box flexGrow={1} />
              <box flexDirection="row" justifyContent="space-between" height={1}>
                <text fg={T.muted} wrapMode="none" height={1}>
                  ↑/↓ field · ←/→ cycle · Enter/Ctrl+S save · Esc sections
                </text>
                <text fg={saving ? T.warn : T.working} wrapMode="none" height={1}>
                  {saving ? "Saving..." : "[Enter] Save Settings"}
                </text>
              </box>
            </box>
          ) : activeSection === "board" ? (
            <BoardSetupModal
              cwd={props.cwd}
              initialStatus={props.boardAuth}
              embedded={true}
              active={focusPane === "content"}
              loadStatus={props.loadBoardStatus}
              onRunVercelLogin={props.onRunVercelLogin}
              onConfigure={props.onConfigureBoard}
              onClose={() => updateFocusPane("nav")}
            />
          ) : activeSection === "templates" ? (
            <TemplatesModal
              data={props.templates}
              repoRoot={props.repoRoot}
              height={Math.max(12, modalHeight - 4)}
              embedded={true}
              active={focusPane === "content"}
              onEdit={props.onEditTemplate}
              onReset={props.onResetTemplate}
              onRefresh={props.onRefreshTemplates}
              onClose={() => updateFocusPane("nav")}
            />
          ) : activeSection === "plugins" ? (
            <PluginModal
              plugins={props.plugins}
              embedded={true}
              active={focusPane === "content"}
              onToggle={props.onTogglePlugin}
              onRemove={props.onRemovePlugin}
              onInstall={props.onInstallPlugin}
              onClose={() => updateFocusPane("nav")}
            />
          ) : (
            <HostModal
              hosts={props.hosts}
              embedded={true}
              active={focusPane === "content"}
              onAddHost={props.onAddHost}
              onRemoveHost={props.onRemoveHost}
              onClose={() => updateFocusPane("nav")}
            />
          )}
        </box>
      </box>
    </box>
  );
}

function SettingsFieldRow(props: { focused: boolean; label: string; value: string }) {
  return (
    <box
      flexDirection="row"
      backgroundColor={props.focused ? T.selection : T.elevated}
      paddingLeft={1}
      paddingRight={1}
      height={1}
    >
      <text fg={props.focused ? T.ink : T.dim} width={22} wrapMode="none" height={1}>
        {props.focused ? "▸ " : "  "}
        {props.label}
      </text>
      <text fg={props.focused ? T.ink : T.dim} wrapMode="none" height={1}>
        {props.value}
      </text>
    </box>
  );
}

function SettingsInputFieldRow(props: {
  focused: boolean;
  label: string;
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  inputRef: React.MutableRefObject<InputRenderable | null>;
}) {
  return (
    <box
      flexDirection="row"
      backgroundColor={props.focused ? T.selection : T.elevated}
      paddingLeft={1}
      paddingRight={1}
      height={1}
    >
      <text fg={props.focused ? T.ink : T.dim} width={22} wrapMode="none" height={1}>
        {props.focused ? "▸ " : "  "}
        {props.label}
      </text>
      <SingleLineInput
        value={props.value}
        onChange={props.onChange}
        focused={props.focused}
        placeholder={props.placeholder}
        backgroundColor={T.elevated}
        focusedBackgroundColor={T.selection}
        inputRef={props.inputRef}
      />
    </box>
  );
}
