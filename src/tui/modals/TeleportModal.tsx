import type { InputRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useMemo, useRef, useState } from "react";
import type {
  AgentSession,
  HarnessId,
  HostRuntimeState,
  Team,
  TeleportGitMode,
  TeleportSessionParams,
  TeleportSessionResult,
} from "../../shared/protocol.js";
import { sanitizePastedText } from "../clipboard.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { truncateToWidth } from "../text-wrap.js";
import { insertTextAtCursor } from "../TextInputBox.js";
import { T } from "../tokens.js";
import {
  CycleValue,
  DIALOG_CHROME_COLS,
  DialogFooter,
  DialogFrame,
  dialogWidth,
  ErrorLine,
  FieldRow,
  InputFieldRow,
  Note,
  ToggleValue,
} from "./dialog.js";

export type TeleportModalTarget =
  | { kind: "session"; session: AgentSession }
  | { kind: "team"; team: Team; memberCount: number; harnesses: HarnessId[] };

export interface TeleportModalProps {
  target: TeleportModalTarget;
  hosts: HostRuntimeState[];
  initialHost?: string;
  onSubmit: (params: TeleportSessionParams) => Promise<TeleportSessionResult>;
  onClose: () => void;
}

const GIT_MODES: TeleportGitMode[] = ["patch", "wip-commit", "branch", "none"];

const GIT_MODE_NOTES: Record<TeleportGitMode, string> = {
  patch: "staged/unstaged diff + untracked (no wip commit)",
  "wip-commit": "commit dirty changes & push branch",
  branch: "push committed branch only (clean tree)",
  none: "session & transcript only",
};

type FieldId = "host" | "path" | "gitMode" | "busyPolicy" | "syncMemory" | "handoff";

function buildCandidateHosts(
  hosts: HostRuntimeState[],
  target: TeleportModalTarget,
): HostRuntimeState[] {
  const byAlias = new Map<string, HostRuntimeState>();
  const existingLocal = hosts.find((h) => h.alias === "local");
  byAlias.set(
    "local",
    existingLocal ?? {
      alias: "local",
      target: "local",
      status: "connected",
      rttMs: 0,
      harnesses: [],
    },
  );
  for (const h of hosts) {
    if (!h.alias || byAlias.has(h.alias)) continue;
    byAlias.set(h.alias, h);
  }
  const all = [...byAlias.values()];
  if (target.kind === "session") {
    return all.filter((h) => h.alias !== target.session.host);
  }
  return all;
}

function formatHostLabel(host: HostRuntimeState): string {
  const rtt = host.rttMs !== undefined ? ` · ${host.rttMs}ms` : "";
  return `${host.alias} · ${host.status}${rtt}`;
}

function computeHostWarning(
  selectedHost: HostRuntimeState | undefined,
  requiredHarnesses: HarnessId[],
): string | null {
  if (!selectedHost) {
    return "No destination hosts available. Add an SSH host in Settings → Hosts first.";
  }
  if (selectedHost.status !== "connected") {
    const reason = selectedHost.lastError ? ` (${selectedHost.lastError})` : "";
    return `Target host ${selectedHost.alias} is ${selectedHost.status}${reason} — teleport requires a connected host.`;
  }
  if (selectedHost.harnesses.length > 0 && requiredHarnesses.length > 0) {
    const missing = requiredHarnesses.filter(
      (req) => !selectedHost.harnesses.some((probe) => probe.id === req && probe.available),
    );
    if (missing.length > 0) {
      return `Target host ${selectedHost.alias} is missing required harness: ${missing.join(", ")}.`;
    }
  }
  return null;
}

/**
 * Teleport dialog: moves a persistent agent or team between `local` and configured SSH hosts.
 * Uses pure-black / semantic `T.*` tokens exclusively and guards submission with a synchronous lock.
 */
export function TeleportModal(props: TeleportModalProps) {
  const app = useApp();
  const { columns } = useWindowSize();

  const candidateHosts = useMemo(
    () => buildCandidateHosts(props.hosts, props.target),
    [props.hosts, props.target],
  );

  const requiredHarnesses = useMemo<HarnessId[]>(() => {
    if (props.target.kind === "session") return [props.target.session.harness];
    return [...new Set(props.target.harnesses)];
  }, [props.target]);

  const isBusy = props.target.kind === "session" && props.target.session.status === "working";
  const hasClaude = requiredHarnesses.includes("claude");

  const fields = useMemo<FieldId[]>(() => {
    const list: FieldId[] = ["host", "path", "gitMode"];
    if (isBusy) list.push("busyPolicy");
    if (hasClaude) list.push("syncMemory");
    list.push("handoff");
    return list;
  }, [isBusy, hasClaude]);

  const initialHostIdx = useMemo(() => {
    if (candidateHosts.length === 0) return 0;
    const req = props.initialHost?.trim().toLowerCase();
    if (req) {
      const exact = candidateHosts.findIndex((h) => h.alias.toLowerCase() === req);
      if (exact >= 0) return exact;
    }
    if (props.target.kind === "team") {
      const firstConnectedRemote = candidateHosts.findIndex(
        (h) => h.alias !== "local" && h.status === "connected",
      );
      if (firstConnectedRemote >= 0) return firstConnectedRemote;
    }
    const firstConnected = candidateHosts.findIndex((h) => h.status === "connected");
    return firstConnected >= 0 ? firstConnected : 0;
  }, [candidateHosts, props.initialHost, props.target.kind]);

  const [focusedIdx, setFocusedIdx] = useState(0);
  const focusedIdxRef = useRef(0);

  const [hostIdx, setHostIdx] = useState(initialHostIdx);
  const hostIdxRef = useRef(initialHostIdx);

  const [destPath, setDestPath] = useState("");
  const destPathRef = useRef("");
  const pathInputRef = useRef<InputRenderable | null>(null);

  const [gitModeIdx, setGitModeIdx] = useState(0);
  const gitModeIdxRef = useRef(0);

  const [interruptIfBusy, setInterruptIfBusy] = useState(false);
  const interruptRef = useRef(false);

  const [syncMemory, setSyncMemory] = useState(true);
  const syncMemoryRef = useRef(true);

  const [allowHandoff, setAllowHandoff] = useState(false);
  const allowHandoffRef = useRef(false);

  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const updateDestPath = (next: string) => {
    destPathRef.current = next;
    setDestPath(next);
  };

  const getLivePath = (): string =>
    pathInputRef.current && !pathInputRef.current.isDestroyed && pathInputRef.current.focused
      ? pathInputRef.current.value
      : destPathRef.current;

  const currentField: FieldId = fields[Math.min(focusedIdx, fields.length - 1)] ?? "host";
  const clampedHostIdx =
    candidateHosts.length > 0 ? ((hostIdx % candidateHosts.length) + candidateHosts.length) % candidateHosts.length : 0;
  const selectedHost = candidateHosts[clampedHostIdx];
  const hostWarning = computeHostWarning(selectedHost, requiredHarnesses);

  const applyPaste = (raw: string) => {
    if (submittingRef.current) return;
    const field = fields[Math.min(focusedIdxRef.current, fields.length - 1)] ?? "host";
    if (field !== "path") return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (!clean) return;
    if (!insertTextAtCursor(pathInputRef.current, clean)) {
      updateDestPath(`${destPathRef.current}${clean}`);
    }
  };

  useTextPaste((raw) => {
    if (pathInputRef.current?.focused) return;
    applyPaste(raw);
  });

  const moveFocus = (delta: number) => {
    const n = fields.length;
    const next = ((focusedIdxRef.current + delta) % n + n) % n;
    focusedIdxRef.current = next;
    setFocusedIdx(next);
  };

  const cycleHost = (delta: number) => {
    if (candidateHosts.length === 0) return;
    const n = candidateHosts.length;
    const next = ((hostIdxRef.current + delta) % n + n) % n;
    hostIdxRef.current = next;
    setHostIdx(next);
    setError(null);
  };

  const cycleGitMode = (delta: number) => {
    const n = GIT_MODES.length;
    const next = ((gitModeIdxRef.current + delta) % n + n) % n;
    gitModeIdxRef.current = next;
    setGitModeIdx(next);
  };

  const handleSubmit = () => {
    if (submittingRef.current) return;
    const liveHost =
      candidateHosts.length > 0
        ? candidateHosts[((hostIdxRef.current % candidateHosts.length) + candidateHosts.length) % candidateHosts.length]
        : undefined;
    if (!liveHost) {
      setError("No destination host available.");
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    const livePath = getLivePath().trim();
    const gitMode = GIT_MODES[gitModeIdxRef.current] ?? "patch";
    const params: TeleportSessionParams = {
      target: props.target.kind === "session" ? props.target.session.id : props.target.team.id,
      targetKind: props.target.kind,
      toHost: liveHost.alias,
      ...(livePath ? { toCwd: livePath } : {}),
      gitMode,
      ...(isBusy ? { interruptIfBusy: interruptRef.current } : {}),
      ...(hasClaude ? { syncMemory: syncMemoryRef.current } : {}),
      allowContextHandoffFallback: allowHandoffRef.current,
    };

    void props
      .onSubmit(params)
      .then((res) => {
        if (!res.ok) {
          const detail = res.failed?.map((f) => `${f.sessionName}: ${f.error}`).join("; ");
          submittingRef.current = false;
          setSubmitting(false);
          setError(detail || "Teleport failed.");
          return;
        }
        props.onClose();
      })
      .catch((err) => {
        submittingRef.current = false;
        setSubmitting(false);
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  useKeyboard((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      if (!submittingRef.current) {
        props.onClose();
      }
      return;
    }

    if (submittingRef.current) {
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
      }
      return;
    }

    const field = fields[Math.min(focusedIdxRef.current, fields.length - 1)] ?? "host";

    if (key.name === "return" || key.name === "kpenter") {
      key.preventDefault();
      handleSubmit();
      return;
    }

    if (key.name === "up" || (field !== "path" && key.sequence === "k")) {
      key.preventDefault();
      moveFocus(-1);
      return;
    }

    if (key.name === "down" || key.name === "tab" || (field !== "path" && key.sequence === "j")) {
      key.preventDefault();
      moveFocus(1);
      return;
    }

    if (field === "path") {
      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPaste(clip);
        return;
      }
      if (!pathInputRef.current?.focused) {
        if (key.name === "backspace") {
          key.preventDefault();
          updateDestPath(destPathRef.current.slice(0, -1));
        } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          key.preventDefault();
          updateDestPath(`${destPathRef.current}${key.sequence}`);
        }
      }
      return;
    }

    const isLeft = key.name === "left";
    const isRightOrSpace = key.name === "right" || key.name === "space";
    if (!isLeft && !isRightOrSpace) return;
    key.preventDefault();
    const delta = isLeft ? -1 : 1;

    if (field === "host") {
      cycleHost(delta);
    } else if (field === "gitMode") {
      cycleGitMode(delta);
    } else if (field === "busyPolicy") {
      const next = !interruptRef.current;
      interruptRef.current = next;
      setInterruptIfBusy(next);
    } else if (field === "syncMemory") {
      const next = !syncMemoryRef.current;
      syncMemoryRef.current = next;
      setSyncMemory(next);
    } else if (field === "handoff") {
      const next = !allowHandoffRef.current;
      allowHandoffRef.current = next;
      setAllowHandoff(next);
    }
  });

  const frameW = dialogWidth(columns, 92, 54);
  const innerW = frameW - DIALOG_CHROME_COLS;
  const labelW = 24;
  const valueW = Math.max(12, innerW - labelW - 2);

  const title =
    props.target.kind === "session"
      ? `Teleport → ${props.target.session.name}`
      : `Teleport → #${props.target.team.name}`;

  const sourceSummary =
    props.target.kind === "session"
      ? [
          props.target.session.name,
          props.target.session.model
            ? `${props.target.session.harness} (${props.target.session.model})`
            : props.target.session.harness,
          props.target.session.host,
          props.target.session.cwd,
        ].join(" · ")
      : [
          `#${props.target.team.name}`,
          `${props.target.memberCount} ${props.target.memberCount === 1 ? "agent" : "agents"}`,
          ...(requiredHarnesses.length > 0 ? [requiredHarnesses.join(", ")] : []),
        ].join(" · ");

  const gitMode = GIT_MODES[gitModeIdx] ?? "patch";

  return (
    <DialogFrame title={title} width={frameW}>
      <box marginBottom={1} height={1} flexShrink={0}>
        <text fg={T.dim} wrapMode="none" height={1}>
          {truncateToWidth(sourceSummary, innerW)}
        </text>
      </box>

      <FieldRow label="Target host" labelWidth={labelW} focused={currentField === "host"}>
        {selectedHost ? (
          <CycleValue
            value={formatHostLabel(selectedHost)}
            focused={currentField === "host"}
            width={valueW}
          />
        ) : (
          <text fg={T.warn} height={1} wrapMode="none">
            {truncateToWidth("(no destination hosts)", valueW)}
          </text>
        )}
      </FieldRow>

      {hostWarning ? (
        <box marginBottom={1} flexShrink={0}>
          <Note text={`⚠ ${hostWarning}`} width={innerW} color={T.warn} />
        </box>
      ) : null}

      <InputFieldRow
        label="Destination path"
        labelWidth={labelW}
        focused={!submitting && currentField === "path"}
        value={destPath}
        onChange={updateDestPath}
        placeholder="auto-mapped from $HOME"
        inputRef={pathInputRef}
      />

      <FieldRow label="Working tree sync" labelWidth={labelW} focused={currentField === "gitMode"}>
        <CycleValue
          value={gitMode}
          note={GIT_MODE_NOTES[gitMode]}
          focused={currentField === "gitMode"}
          width={valueW}
        />
      </FieldRow>

      {isBusy ? (
        <FieldRow label="Active turn" labelWidth={labelW} focused={currentField === "busyPolicy"}>
          <ToggleValue
            on={interruptIfBusy}
            onLabel="interrupt & teleport"
            offLabel="wait for turn"
            width={valueW}
          />
        </FieldRow>
      ) : null}

      {hasClaude ? (
        <FieldRow label="Sync Claude memory" labelWidth={labelW} focused={currentField === "syncMemory"}>
          <ToggleValue
            on={syncMemory}
            onLabel="on"
            offLabel="off"
            note="~/.claude/projects/<key>/memory/"
            width={valueW}
          />
        </FieldRow>
      ) : null}

      <FieldRow label="Context handoff" labelWidth={labelW} focused={currentField === "handoff"}>
        <ToggleValue
          on={allowHandoff}
          onLabel="on"
          offLabel="off"
          note="fallback only if native state unavailable"
          width={valueW}
        />
      </FieldRow>

      <box marginTop={1} flexShrink={0}>
        <Note
          text="Context handoff fallback is off by default and only used if native session state is unavailable — never silently starts over."
          width={innerW}
        />
      </box>

      <ErrorLine text={error} />

      <DialogFooter
        width={innerW}
        busy={submitting}
        busyLabel="Teleporting…"
        hints={[
          { key: "↑↓", label: "move", priority: 2 },
          { key: "←→", label: "change", priority: 3 },
          { key: "↵", label: "teleport", priority: 4 },
          { key: "esc", label: "cancel", priority: 1 },
        ]}
      />
    </DialogFrame>
  );
}
