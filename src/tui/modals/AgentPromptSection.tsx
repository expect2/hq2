import { useKeyboard } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentSession,
  RenderedSystemPromptPreview,
  RestartAgentsForPromptResult,
  Team,
} from "../../shared/protocol.js";
import {
  type AllTemplatesResult,
  validateAgentSystemPromptTemplate,
} from "../../shared/templates.js";
import { displayWidth, truncateToWidth, wrapTextLines } from "../text-wrap.js";
import { T } from "../tokens.js";
import { Scrollbar } from "../ui/Feedback.js";
import { DialogFooter, DialogFrame } from "./dialog.js";

export interface AgentPromptSectionProps {
  width: number;
  height: number;
  active: boolean;
  repoRoot?: string;
  templates: AllTemplatesResult;
  sessions: AgentSession[];
  teams: Team[];
  loadPreview?: (sessionId: string) => Promise<RenderedSystemPromptPreview>;
  onEdit(params: { kind: "team" | "system"; name: string; scope: "user" | "repo"; repoRoot?: string }): Promise<void>;
  onReset(params: { kind: "team" | "system"; name: string; scope: "user" | "repo"; repoRoot?: string }): Promise<void>;
  onRefreshTemplates(): Promise<void>;
  onRestartAgents?: () => Promise<RestartAgentsForPromptResult>;
  onClose(): void;
}

interface PreviewDisplayLine {
  kind: "header" | "body" | "safeguard-header" | "safeguard-body" | "blank";
  text: string;
}

function sourceTone(source: string): string {
  if (source === "repo") return T.focus;
  if (source === "user") return T.ink;
  return T.muted;
}

export function AgentPromptSection(props: AgentPromptSectionProps) {
  const persistentAgents = useMemo(
    () => props.sessions.filter((s) => s.kind !== "work" && s.kind !== "assistant"),
    [props.sessions],
  );
  const teamById = useMemo(() => {
    const map = new Map<string, Team>();
    for (const t of props.teams) map.set(t.id, t);
    return map;
  }, [props.teams]);

  const promptTpl = useMemo(
    () => props.templates.system.find((t) => t.name === "agent-system-prompt"),
    [props.templates.system],
  );

  const templateValidation = useMemo(
    () => (promptTpl ? validateAgentSystemPromptTemplate(promptTpl.rawContent) : null),
    [promptTpl?.rawContent],
  );

  const [agentIdx, setAgentIdx] = useState(0);
  const agentIdxRef = useRef(0);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [preview, setPreview] = useState<RenderedSystemPromptPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState("Working…");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clampedAgentIdx =
    persistentAgents.length === 0 ? 0 : Math.min(agentIdx, persistentAgents.length - 1);
  const selectedAgent = persistentAgents[clampedAgentIdx];

  useEffect(() => {
    agentIdxRef.current = clampedAgentIdx;
  }, [clampedAgentIdx]);

  useEffect(() => {
    if (!selectedAgent || !props.loadPreview) {
      setPreview(null);
      setLoadingPreview(false);
      return;
    }
    let cancelled = false;
    setLoadingPreview(true);
    void props
      .loadPreview(selectedAgent.id)
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
        setLoadingPreview(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setPreview(null);
        setLoadingPreview(false);
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAgent?.id, props.loadPreview, reloadTick, promptTpl?.rawContent]);

  const activePreview =
    selectedAgent && preview?.sessionId === selectedAgent.id ? preview : null;
  const isRemoteAgent = Boolean(selectedAgent?.host && selectedAgent.host !== "local");
  const remoteHostLabel = isRemoteAgent ? selectedAgent!.host : null;
  const effectiveRepoRoot = selectedAgent
    ? (activePreview?.repoRoot ?? selectedAgent.repoRoot)
    : props.repoRoot;

  // Row budget inside embedded DialogFrame (height = innerH):
  // title + marginBottom (2) + source row (1) + applies note (1) + agent selector (1)
  // + preview marginTop (1) + previewViewport + status/warning row (1) + footer (1) = height
  const previewViewport = Math.max(3, props.height - 8);
  const previewTextW = Math.max(12, props.width - 3);

  const previewLines = useMemo<PreviewDisplayLine[]>(() => {
    const out: PreviewDisplayLine[] = [];
    if (loadingPreview && !activePreview) {
      return [{ kind: "body", text: "Loading rendered system prompt…" }];
    }
    if (activePreview && activePreview.sections.length > 0) {
      activePreview.sections.forEach((sec, idx) => {
        if (idx > 0) out.push({ kind: "blank", text: "" });
        const isSafeguard = sec.id === "routing-safeguard";
        const header = `── ${sec.label} (${sec.source}) ──`;
        out.push({
          kind: isSafeguard ? "safeguard-header" : "header",
          text: truncateToWidth(header, previewTextW),
        });
        for (const line of wrapTextLines(sec.content, previewTextW)) {
          out.push({
            kind: isSafeguard ? "safeguard-body" : "body",
            text: truncateToWidth(line, previewTextW),
          });
        }
      });
      return out;
    }
    if (promptTpl) {
      out.push({
        kind: "header",
        text: truncateToWidth(`── IDENTITY & RULES (${promptTpl.source}) ──`, previewTextW),
      });
      for (const line of wrapTextLines(promptTpl.body, previewTextW)) {
        out.push({ kind: "body", text: truncateToWidth(line, previewTextW) });
      }
      return out;
    }
    return [{ kind: "body", text: "No agent-system-prompt template loaded." }];
  }, [loadingPreview, activePreview, promptTpl, previewTextW]);

  const maxScroll = Math.max(0, previewLines.length - previewViewport);
  const clampedScroll = Math.min(scrollOffset, maxScroll);
  const visibleLines = previewLines.slice(clampedScroll, clampedScroll + previewViewport);

  const cycleAgent = (delta: 1 | -1) => {
    if (persistentAgents.length === 0) return;
    const next =
      (agentIdxRef.current + delta + persistentAgents.length) % persistentAgents.length;
    agentIdxRef.current = next;
    setAgentIdx(next);
    setScrollOffset(0);
    setError(null);
    setStatusMsg(null);
  };

  const runEdit = (scope: "user" | "repo") => {
    if (busy) return;
    if (isRemoteAgent) {
      setStatusMsg(null);
      setError(
        `Remote prompt on "${remoteHostLabel}" is read-only here — edit overrides directly on host ${remoteHostLabel}.`,
      );
      return;
    }
    if (scope === "repo" && !effectiveRepoRoot) {
      setError(
        selectedAgent
          ? "Selected agent is not in a git repository — press e to edit the user override."
          : "Not inside a git repository — press e to edit the user override.",
      );
      return;
    }
    setBusy(true);
    setBusyLabel("Opening editor…");
    setError(null);
    setStatusMsg(null);
    void props
      .onEdit({
        kind: "system",
        name: "agent-system-prompt",
        scope,
        repoRoot: scope === "repo" ? effectiveRepoRoot : undefined,
      })
      .then(() => props.onRefreshTemplates())
      .then(() => {
        setReloadTick((t) => t + 1);
        setStatusMsg(`Saved ${scope} agent-system-prompt override. Takes effect on next launch.`);
        setBusy(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setBusy(false);
      });
  };

  const runReset = () => {
    if (busy) return;
    if (isRemoteAgent) {
      setStatusMsg(null);
      setError(
        `Remote prompt on "${remoteHostLabel}" is read-only here — reset overrides directly on host ${remoteHostLabel}.`,
      );
      return;
    }
    if (selectedAgent && !activePreview) {
      setError("Still loading selected agent's prompt — try again in a moment.");
      return;
    }
    const src = selectedAgent ? activePreview?.templateSource : promptTpl?.source;
    if (src !== "user" && src !== "repo") {
      setStatusMsg(`Already using ${src ?? "builtin"} default.`);
      setError(null);
      return;
    }
    if (src === "repo" && !effectiveRepoRoot) {
      setError("Cannot reset repo override: selected agent is not in a git repository.");
      return;
    }
    setBusy(true);
    setBusyLabel("Resetting override…");
    setError(null);
    setStatusMsg(null);
    void props
      .onReset({
        kind: "system",
        name: "agent-system-prompt",
        scope: src,
        repoRoot: src === "repo" ? effectiveRepoRoot : undefined,
      })
      .then(() => props.onRefreshTemplates())
      .then(() => {
        setReloadTick((t) => t + 1);
        setStatusMsg(`Reset ${src} override back to default.`);
        setBusy(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setBusy(false);
      });
  };

  const runRestartAgents = () => {
    if (busy) return;
    if (!props.onRestartAgents) {
      setError("Restarting agents is unavailable in this backend.");
      return;
    }
    setBusy(true);
    setBusyLabel("Restarting agents…");
    setError(null);
    setStatusMsg(null);
    void props
      .onRestartAgents()
      .then((res) => {
        const skippedCount = res.skipped?.length ?? 0;
        const skippedNote =
          skippedCount > 0
            ? `; skipped ${skippedCount} busy/queued/attached (will apply on next launch)`
            : "";
        if (res.restarted.length === 0 && skippedCount === 0 && res.failed.length === 0) {
          setStatusMsg("No running persistent agents to restart.");
        } else if (res.failed.length > 0) {
          setError(
            `Restarted ${res.restarted.length}${skippedNote}, failed ${res.failed.length}: ${res.failed[0]!.name} (${res.failed[0]!.error})`,
          );
        } else if (res.restarted.length === 0 && skippedCount > 0) {
          setStatusMsg(
            `Skipped ${skippedCount} busy/queued/attached agent${skippedCount === 1 ? "" : "s"} (will apply on next launch).`,
          );
        } else {
          setStatusMsg(
            `Restarted ${res.restarted.length} agent${res.restarted.length === 1 ? "" : "s"} to apply prompt${skippedNote}.`,
          );
        }
        setBusy(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setBusy(false);
      });
  };

  useKeyboard((key) => {
    if (!props.active || busy) return;

    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    if (key.name === "left" || key.sequence === "[" || key.sequence === "h") {
      key.preventDefault();
      cycleAgent(-1);
      return;
    }
    if (key.name === "right" || key.sequence === "]" || key.sequence === "l") {
      key.preventDefault();
      cycleAgent(1);
      return;
    }
    if (key.name === "up" || key.sequence === "k") {
      key.preventDefault();
      setScrollOffset((s) => Math.max(0, s - 1));
      return;
    }
    if (key.name === "down" || key.sequence === "j") {
      key.preventDefault();
      setScrollOffset((s) => Math.min(maxScroll, s + 1));
      return;
    }
    if (key.name === "pageup" || key.sequence === "K") {
      key.preventDefault();
      setScrollOffset((s) => Math.max(0, s - 5));
      return;
    }
    if (key.name === "pagedown" || key.sequence === "J") {
      key.preventDefault();
      setScrollOffset((s) => Math.min(maxScroll, s + 5));
      return;
    }
    if (key.sequence === "e") {
      key.preventDefault();
      runEdit("user");
      return;
    }
    if (key.sequence === "E") {
      key.preventDefault();
      runEdit("repo");
      return;
    }
    if (key.sequence === "x") {
      key.preventDefault();
      runReset();
      return;
    }
    if (key.sequence === "R") {
      key.preventDefault();
      runRestartAgents();
      return;
    }
  });

  const activeSource = activePreview?.templateSource ?? promptTpl?.source ?? "builtin";
  const activePath = activePreview?.templatePath ?? promptTpl?.filePath ?? "";
  const appliesNote = isRemoteAgent
    ? `Read-only preview from host ${remoteHostLabel} (edit overrides directly on ${remoteHostLabel}).`
    : (activePreview?.appliesNote ?? "Takes effect at each agent's next launch.");

  const selectedAgentLabel = useMemo(() => {
    if (!selectedAgent) return "";
    const team = selectedAgent.teamId ? teamById.get(selectedAgent.teamId) : undefined;
    const base = team
      ? `${team.name}/${selectedAgent.name}`
      : selectedAgent.title?.trim() || selectedAgent.name;
    const rolePart = selectedAgent.role ? ` (${selectedAgent.role})` : "";
    const hostPart =
      selectedAgent.host && selectedAgent.host !== "local" ? ` @${selectedAgent.host}` : "";
    return `${base}${rolePart} · ${selectedAgent.harness}${hostPart}`;
  }, [selectedAgent, teamById]);

  const routingWarning = activePreview
    ? activePreview.routingSafeguardApplied
      ? "Routing safeguard auto-appended: restore @hq2/<profile> & {{agent.profile}}."
      : null
    : templateValidation && !templateValidation.valid
      ? `Missing required routing: ${templateValidation.missing.join(", ")} (runtime safeguard active).`
      : null;

  const feedbackText = error ?? routingWarning ?? statusMsg;
  const feedbackColor = error ? T.danger : routingWarning ? T.warn : T.working;
  const feedbackPrefix = error ? "✕ " : routingWarning ? "! " : statusMsg ? "✓ " : "";

  const sourcePrefix = `Source: ${activeSource}`;
  const pathBudget = Math.max(0, props.width - displayWidth(sourcePrefix) - 3);
  const agentCounter =
    persistentAgents.length > 0 ? ` (${clampedAgentIdx + 1}/${persistentAgents.length})` : "";
  const agentBudget = Math.max(8, props.width - 14 - displayWidth(agentCounter));

  return (
    <DialogFrame
      embedded
      title="Agent System Prompt"
      embeddedAside={isRemoteAgent ? `${activeSource} · ${remoteHostLabel}` : activeSource}
      width={props.width}
    >
      {/* Source + path */}
      <box flexDirection="row" height={1} flexShrink={0}>
        <text wrapMode="none" height={1}>
          <span fg={T.dim}>{"Source: "}</span>
          <span fg={sourceTone(activeSource)}>
            <b>{activeSource}</b>
          </span>
          {activePath && pathBudget > 4 ? (
            <span fg={T.muted}>{` · ${truncateToWidth(activePath, pathBudget)}`}</span>
          ) : null}
        </text>
      </box>

      {/* Takes effect note */}
      <text fg={T.muted} wrapMode="none" height={1} flexShrink={0}>
        {truncateToWidth(appliesNote, props.width)}
      </text>

      {/* Live Agent selector */}
      <box flexDirection="row" height={1} flexShrink={0}>
        {selectedAgent ? (
          <text wrapMode="none" height={1}>
            <span fg={T.dim}>{"Agent: "}</span>
            <span fg={props.active ? T.focus : T.faint}>{"‹ "}</span>
            <span fg={T.ink}>
              <b>{truncateToWidth(selectedAgentLabel, agentBudget)}</b>
            </span>
            <span fg={props.active ? T.focus : T.faint}>{" ›"}</span>
            <span fg={T.muted}>{agentCounter}</span>
          </text>
        ) : (
          <text fg={T.muted} wrapMode="none" height={1}>
            {truncateToWidth("Agent: none running — previewing default template", props.width)}
          </text>
        )}
      </box>

      {/* Scrollable rendered prompt */}
      <box
        flexDirection="row"
        height={previewViewport}
        marginTop={1}
        backgroundColor={T.paper}
        flexShrink={0}
      >
        <box flexDirection="column" flexGrow={1} paddingLeft={1}>
          {visibleLines.map((line, i) => {
            const key = clampedScroll + i;
            if (line.kind === "blank") {
              return <box key={key} height={1} />;
            }
            if (line.kind === "header" || line.kind === "safeguard-header") {
              return (
                <text
                  key={key}
                  fg={line.kind === "safeguard-header" ? T.warn : T.ink}
                  wrapMode="none"
                  height={1}
                >
                  <b>{line.text}</b>
                </text>
              );
            }
            return (
              <text
                key={key}
                fg={line.kind === "safeguard-body" ? T.warn : T.dim}
                wrapMode="none"
                height={1}
              >
                {line.text}
              </text>
            );
          })}
        </box>
        <Scrollbar
          total={previewLines.length}
          visible={previewViewport}
          offset={clampedScroll}
          height={previewViewport}
        />
      </box>

      {/* Status / warning / error line */}
      <box height={1} flexShrink={0}>
        {feedbackText ? (
          <text fg={feedbackColor} wrapMode="none" height={1}>
            {truncateToWidth(`${feedbackPrefix}${feedbackText}`, props.width)}
          </text>
        ) : (
          <text fg={T.muted} wrapMode="none" height={1}>
            {truncateToWidth(
              `Lines ${Math.min(previewLines.length, clampedScroll + 1)}–${Math.min(previewLines.length, clampedScroll + previewViewport)} of ${previewLines.length}`,
              props.width,
            )}
          </text>
        )}
      </box>

      {/* Footer hints (two-tone, never bracketed) */}
      <DialogFooter
        width={props.width}
        marginTop={0}
        busy={busy}
        busyLabel={busyLabel}
        hints={
          isRemoteAgent
            ? [
                { key: "R", label: "restart", priority: 6 },
                { key: "←→", label: "agent", priority: 5 },
                { key: "j/k", label: "scroll", priority: 3 },
                { key: "esc", label: "back", priority: 4 },
              ]
            : [
                { key: "e", label: "edit", priority: 7 },
                { key: "E", label: "repo", priority: 3 },
                { key: "x", label: "reset", priority: 4 },
                { key: "R", label: "restart", priority: 6 },
                { key: "←→", label: "agent", priority: 5 },
                { key: "j/k", label: "scroll", priority: 1 },
                { key: "esc", label: "back", priority: 2 },
              ]
        }
      />
    </DialogFrame>
  );
}
