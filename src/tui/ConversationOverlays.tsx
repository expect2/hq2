import { readdirSync } from "node:fs";
import { join } from "node:path";
import type {
  ContextUsage,
  PendingInteraction,
  SessionPlanState,
  SlashCommandInfo,
} from "../shared/protocol.js";
import { wrapTextLines } from "./BoardView.js";
import { T, truncate } from "./tokens.js";

export interface AgentAutocompleteCandidate {
  kind: "command" | "file";
  insert: string;
  label: string;
  meta?: string;
}

export interface ActiveAgentAutocompleteQuery {
  kind: "command" | "file";
  startIdx: number;
  query: string;
}

const BUILTIN_AGENT_COMMANDS: SlashCommandInfo[] = [
  { name: "steer", description: "Interrupt & steer the active turn immediately" },
  { name: "interrupt", description: "Gracefully stop the active turn" },
  { name: "auto-approve", description: "Toggle always-approve permissions for this session (on/off)" },
  { name: "compact", description: "Compact conversation context" },
  { name: "plan", description: "Ask the agent to produce a plan before editing" },
  { name: "clear", description: "Clear conversation or start fresh" },
];

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
]);

const fileIndexCache = new Map<string, { at: number; files: string[] }>();

/**
 * Lightweight, short-TTL cached file scanner for `@file` autocomplete inside an agent's `cwd`.
 */
export function scanWorkspaceFilesForAutocomplete(cwd: string, maxFiles = 350): string[] {
  if (!cwd) return [];
  const now = Date.now();
  const cached = fileIndexCache.get(cwd);
  if (cached && now - cached.at < 8_000) {
    return cached.files;
  }

  const out: string[] = [];
  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (out.length >= maxFiles || depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      if (entry.name.startsWith(".") && entry.name !== ".hq2" && entry.name !== ".agents") continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };

  walk(cwd, "", 0);
  fileIndexCache.set(cwd, { at: now, files: out });
  return out;
}

/**
 * Detects an active `/command` (at start of composer) or `@file` token at the end of `text`.
 */
export function extractAgentAutocompleteQuery(text: string): ActiveAgentAutocompleteQuery | null {
  if (!text) return null;

  // `/` slash command only when composer starts with `/` and has no whitespace yet
  if (text.startsWith("/") && !/\s/.test(text)) {
    return {
      kind: "command",
      startIdx: 0,
      query: text.slice(1),
    };
  }

  // `@file` reference at end of composer (preceded by start-of-string or whitespace)
  const atMatch = /(^|\s)@([^\s@]*)$/.exec(text);
  if (atMatch) {
    const startIdx = atMatch.index + (atMatch[1]?.length ?? 0);
    return {
      kind: "file",
      startIdx,
      query: atMatch[2] ?? "",
    };
  }

  return null;
}

export function filterAgentAutocompleteCandidates(
  active: ActiveAgentAutocompleteQuery,
  options: {
    discoveredCommands?: SlashCommandInfo[];
    cwd?: string;
    filesOverride?: string[];
    limit?: number;
  },
): AgentAutocompleteCandidate[] {
  const limit = options.limit ?? 6;
  const q = active.query.trim().toLowerCase();

  if (active.kind === "command") {
    const byName = new Map<string, SlashCommandInfo>();
    for (const cmd of options.discoveredCommands ?? []) {
      const clean = cmd.name.replace(/^\//, "").trim();
      if (clean) byName.set(clean.toLowerCase(), { name: clean, description: cmd.description });
    }
    for (const cmd of BUILTIN_AGENT_COMMANDS) {
      if (!byName.has(cmd.name.toLowerCase())) {
        byName.set(cmd.name.toLowerCase(), cmd);
      }
    }
    const all = [...byName.values()];
    const scored = all
      .filter((c) => !q || c.name.toLowerCase().includes(q) || (c.description?.toLowerCase().includes(q) ?? false))
      .sort((a, b) => {
        const aStarts = q && a.name.toLowerCase().startsWith(q) ? 0 : 1;
        const bStarts = q && b.name.toLowerCase().startsWith(q) ? 0 : 1;
        if (aStarts !== bStarts) return aStarts - bStarts;
        return a.name.localeCompare(b.name);
      });
    return scored.slice(0, limit).map((c) => ({
      kind: "command",
      insert: `/${c.name}`,
      label: `/${c.name}`,
      meta: c.description,
    }));
  }

  const files = options.filesOverride ?? (options.cwd ? scanWorkspaceFilesForAutocomplete(options.cwd) : []);
  const scored = files
    .filter((f) => !q || f.toLowerCase().includes(q))
    .sort((a, b) => {
      const aBase = a.split("/").pop()?.toLowerCase() ?? a.toLowerCase();
      const bBase = b.split("/").pop()?.toLowerCase() ?? b.toLowerCase();
      const aStarts = q && aBase.startsWith(q) ? 0 : 1;
      const bStarts = q && bBase.startsWith(q) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return a.length - b.length;
    });
  return scored.slice(0, limit).map((f) => ({
    kind: "file",
    insert: `@${f}`,
    label: `@${f}`,
  }));
}

export function applyAgentAutocomplete(
  text: string,
  startIdx: number,
  chosen: AgentAutocompleteCandidate,
): string {
  const before = text.slice(0, startIdx);
  return `${before}${chosen.insert} `;
}

export function formatContextUsageBadge(
  usage?: ContextUsage | null,
): { text: string; color: string } | null {
  if (!usage) return null;
  if (usage.percentUsed !== undefined) {
    const pct = Math.max(0, Math.min(100, Math.round(usage.percentUsed)));
    const color = pct >= 90 ? T.danger : pct >= 78 ? T.warn : T.muted;
    return { text: `ctx ${pct}%`, color };
  }
  if (usage.usedTokens !== undefined && usage.usedTokens > 0) {
    const k = usage.usedTokens >= 1000 ? `${Math.round(usage.usedTokens / 1000)}k` : String(usage.usedTokens);
    return { text: `ctx ${k}`, color: T.muted };
  }
  return null;
}

export function computePlanStripRows(plan?: SessionPlanState | null, verbose = false): number {
  if (!plan || plan.steps.length === 0) return 0;
  if (!verbose) return 1;
  return Math.min(plan.steps.length, 6) + 1;
}

export function PinnedPlanStrip(props: {
  plan?: SessionPlanState | null;
  verbose?: boolean;
  width: number;
}) {
  const { plan, verbose = false, width } = props;
  if (!plan || plan.steps.length === 0) return null;

  const doneCount = plan.steps.filter((s) => s.status === "completed").length;
  const activeStep =
    plan.steps.find((s) => s.status === "in_progress") ??
    plan.steps.find((s) => s.status === "pending");

  if (!verbose) {
    const summary = activeStep
      ? `▸ ${activeStep.step}`
      : "All steps completed";
    return (
      <box
        flexDirection="row"
        justifyContent="space-between"
        backgroundColor={T.elevated}
        paddingLeft={1}
        paddingRight={1}
        height={1}
      >
        <text fg={T.ink} wrapMode="none" height={1}>
          <span fg={T.working}>
            <b>Plan {doneCount}/{plan.steps.length}</b>
          </span>
          <span fg={T.dim}> · {truncate(summary, Math.max(12, width - 26))}</span>
        </text>
        <text fg={T.muted} wrapMode="none" height={1}>
          [v] steps
        </text>
      </box>
    );
  }

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      paddingLeft={1}
      paddingRight={1}
    >
      <text fg={T.working} wrapMode="none" height={1}>
        <b>
          Plan ({doneCount}/{plan.steps.length})
        </b>
        {plan.explanation ? (
          <span fg={T.dim}> — {truncate(plan.explanation, Math.max(12, width - 22))}</span>
        ) : null}
      </text>
      {plan.steps.slice(0, 6).map((st, idx) => {
        const glyph = st.status === "completed" ? "✓" : st.status === "in_progress" ? "▸" : "○";
        const color =
          st.status === "completed" ? T.working : st.status === "in_progress" ? T.warn : T.muted;
        return (
          <text key={`plan:${idx}`} fg={st.status === "in_progress" ? T.ink : T.dim} wrapMode="none" height={1}>
            <span fg={color}>{glyph}</span> {truncate(st.step, Math.max(12, width - 6))}
          </text>
        );
      })}
    </box>
  );
}

export function computeInteractionCardRows(
  interaction?: PendingInteraction | null,
  width = 72,
): number {
  if (!interaction) return 0;
  const detailLines = interaction.detail
    ? Math.min(3, wrapTextLines(interaction.detail, Math.max(16, width - 6)).length)
    : 0;
  // marginTop(1) + border(2) + header(1) + detailLines + options(1) + hint(1)
  return 5 + detailLines;
}

export function InteractionCard(props: {
  interaction?: PendingInteraction | null;
  width: number;
}) {
  const { interaction, width } = props;
  if (!interaction) return null;

  const safeW = Math.max(20, width - 6);
  const detailLines = interaction.detail
    ? wrapTextLines(interaction.detail, safeW).slice(0, 3)
    : [];

  const optionChips = interaction.options
    .slice(0, 5)
    .map((o, idx) => `[${idx + 1}] ${o.label}`)
    .join(" · ");

  const isQuestion = interaction.kind === "question";
  const badge = isQuestion
    ? `? AGENT QUESTION — ${interaction.title}`
    : `⚠ PERMISSION REQUIRED — ${interaction.toolName ?? interaction.title}`;

  const hintText = isQuestion
    ? "Press [1..N] to answer — or type a custom reply below + Enter"
    : "Press [1..N] or [y] allow once · [a] allow always · [n] deny — or type a note + Enter to deny";

  return (
    <box
      flexDirection="column"
      marginTop={1}
      border
      borderColor={T.warn}
      backgroundColor={T.elevated}
      paddingLeft={1}
      paddingRight={1}
    >
      <text fg={T.warn} wrapMode="none" height={1}>
        <b>{truncate(badge, safeW)}</b>
      </text>
      {detailLines.map((line, idx) => (
        <text key={`int:d:${idx}`} fg={T.ink} wrapMode="none" height={1}>
          {line}
        </text>
      ))}
      {optionChips ? (
        <text fg={T.working} wrapMode="none" height={1}>
          {truncate(optionChips, safeW)}
        </text>
      ) : null}
      <text fg={T.muted} wrapMode="none" height={1}>
        {truncate(hintText, safeW)}
      </text>
    </box>
  );
}

export function AgentAutocompletePopup(props: {
  kind: "command" | "file";
  candidates: AgentAutocompleteCandidate[];
  selectedIdx: number;
  width: number;
}) {
  const { kind, candidates, selectedIdx, width } = props;
  if (candidates.length === 0) return null;
  const safeW = Math.max(20, width - 4);
  const clamped = Math.max(0, Math.min(candidates.length - 1, selectedIdx));

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderColor={T.border}
      paddingLeft={1}
      paddingRight={1}
    >
      <text fg={T.muted} wrapMode="none" height={1}>
        {kind === "command"
          ? "Slash commands (↑/↓ select · Tab/Enter insert · Esc close)"
          : "Workspace files (↑/↓ select · Tab/Enter insert · Esc close)"}
      </text>
      {candidates.map((cand, idx) => {
        const active = idx === clamped;
        const metaPart = cand.meta ? ` — ${cand.meta}` : "";
        return (
          <box
            key={`ac:${cand.insert}`}
            backgroundColor={active ? T.selection : T.elevated}
            height={1}
          >
            <text fg={active ? T.ink : T.dim} wrapMode="none" height={1}>
              {active ? "▸ " : "  "}
              <b>{truncate(cand.label, Math.max(12, Math.floor(safeW * 0.48)))}</b>
              {metaPart ? (
                <span fg={T.muted}>
                  {truncate(metaPart, Math.max(8, safeW - cand.label.length - 4))}
                </span>
              ) : null}
            </text>
          </box>
        );
      })}
    </box>
  );
}
