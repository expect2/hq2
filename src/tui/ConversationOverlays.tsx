import { readdirSync } from "node:fs";
import { join } from "node:path";
import type {
  ContextUsage,
  PendingInteraction,
  SessionPlanState,
  SlashCommandInfo,
} from "../shared/protocol.js";
import { CardChoicesRow, choiceColor, layoutCardChoices, type CardChoice } from "./shell/SessionCards.js";
import { displayWidth, truncateToWidth, wrapTextLines } from "./text-wrap.js";
import { T } from "./tokens.js";
import { Card, type KeyHint, KeyHints } from "./ui/index.js";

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
  { name: "quota-clear", description: "Clear quota pause for this harness/bucket & resume sessions" },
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


// ---------------------------------------------------------------------------------------------
// Pinned plan strip
// ---------------------------------------------------------------------------------------------

/** Max plan steps listed in verbose mode. */
export const PLAN_STRIP_MAX_STEPS = 6;

/** Exact rows rendered by `PinnedPlanStrip`: 0 (no plan), 1 (compact) or 1 + min(steps, 6) (verbose). */
export function computePlanStripRows(plan?: SessionPlanState | null, verbose = false): number {
  if (!plan || plan.steps.length === 0) return 0;
  if (!verbose) return 1;
  return Math.min(plan.steps.length, PLAN_STRIP_MAX_STEPS) + 1;
}

/**
 * Pinned live plan progress on a `T.pane` band: compact = `Plan 2/5 · ▸ current step    v steps`;
 * verbose = header + up to 6 steps (`✓` done, `▸` in progress in mint, `○` pending).
 */
export function PinnedPlanStrip(props: {
  plan?: SessionPlanState | null;
  verbose?: boolean;
  width: number;
}) {
  const { plan, verbose = false, width } = props;
  if (!plan || plan.steps.length === 0) return null;

  const inner = Math.max(8, width - 2);
  const doneCount = plan.steps.filter((s) => s.status === "completed").length;
  const activeStep =
    plan.steps.find((s) => s.status === "in_progress") ??
    plan.steps.find((s) => s.status === "pending");
  const label = `Plan ${doneCount}/${plan.steps.length}`;

  if (!verbose) {
    const hint = "v steps";
    const hintW = inner >= label.length + 24 ? hint.length : 0;
    const summary = activeStep ? `▸ ${activeStep.step}` : "✓ All steps completed";
    const leftW = Math.max(0, inner - hintW - (hintW ? 2 : 0));
    return (
      <box flexDirection="row" backgroundColor={T.pane} paddingLeft={1} paddingRight={1} height={1} flexShrink={0}>
        <text wrapMode="none" height={1} width={leftW} fg={T.ink}>
          <span fg={T.ink}>
            <b>{label}</b>
          </span>
          <span fg={T.dim}>{truncateToWidth(` · ${summary}`, Math.max(0, leftW - label.length))}</span>
        </text>
        {hintW ? (
          <text wrapMode="none" height={1} width={hintW + 2}>
            <span fg={T.muted}>{"  "}</span>
            <span fg={T.ink}>v</span>
            <span fg={T.muted}> steps</span>
          </text>
        ) : null}
      </box>
    );
  }

  return (
    <box flexDirection="column" backgroundColor={T.pane} paddingLeft={1} paddingRight={1} flexShrink={0}>
      <text wrapMode="none" height={1} fg={T.ink}>
        <b>{label}</b>
        {plan.explanation ? (
          <span fg={T.dim}>{truncateToWidth(` · ${plan.explanation}`, Math.max(0, inner - label.length))}</span>
        ) : null}
      </text>
      {plan.steps.slice(0, PLAN_STRIP_MAX_STEPS).map((st, idx) => {
        const glyph = st.status === "completed" ? "✓" : st.status === "in_progress" ? "▸" : "○";
        const color =
          st.status === "completed" ? T.muted : st.status === "in_progress" ? T.working : T.faint;
        return (
          <text
            key={`plan:${idx}`}
            fg={st.status === "in_progress" ? T.ink : T.dim}
            wrapMode="none"
            height={1}
          >
            <span fg={color}>{glyph}</span> {truncateToWidth(st.step, Math.max(4, inner - 2))}
          </text>
        );
      })}
    </box>
  );
}

// ---------------------------------------------------------------------------------------------
// Interaction (permission / question) card
// ---------------------------------------------------------------------------------------------

/** Detail lines shown at most (even with plenty of room); more lines scroll with `{` / `}`. */
export const INTERACTION_DETAIL_MAX_LINES = 10;
/** More options than this (digits only reach 1–9) turn the option chips into a selectable list. */
export const INTERACTION_DIGIT_OPTIONS = 9;
/** Transcript lines that always stay visible above a request card (see `budgetConversationBody`). */
export const MIN_TRANSCRIPT_ROWS = 3;
/** Smallest height an interaction card is ever budgeted (border 2 + 1 detail + 1 option + hint 1). */
export const INTERACTION_CARD_MIN_ROWS = 5;

/**
 * Keyboard navigation state of the displayed interaction card (owned by the App, reset whenever
 * `activeRequest.key` changes). Moving the highlight / scrolling the detail is never an answer.
 */
export interface InteractionCardNav {
  /** Highlighted option (list mode). */
  optionIdx: number;
  /** First visible detail line (when the detail is capped). */
  detailOffset: number;
}

/** Inner text width of an `InteractionCard` rendered at `width` (rounded border 2 + padding 2). */
function interactionInnerWidth(width: number): number {
  return Math.max(16, Math.floor(width) - 4);
}

/** All wrapped detail lines of a request (nothing is ever dropped; the card scrolls them). */
export function wrapInteractionDetail(detail: string | undefined, width: number): string[] {
  if (!detail || !detail.trim()) return [];
  return wrapTextLines(detail.replace(/\s+$/, ""), interactionInnerWidth(width));
}

function interactionChoices(interaction: PendingInteraction): CardChoice[] {
  return interaction.options.map((o, idx) => ({
    key: String(idx + 1),
    label: o.label,
    tone:
      o.decision === "deny"
        ? "danger"
        : o.decision === "allow_always" || o.decision === "allow_session"
          ? "warn"
          : o.decision
            ? "working"
            : "neutral",
  }));
}

/** Pure, exact layout of an `InteractionCard` (rows, visible detail window, option mode / window, hints). */
export interface InteractionCardLayout {
  /** Exact rows rendered (border 2 + detail rows + option rows + hint 1). */
  rows: number;
  inner: number;
  /** Every wrapped detail line. */
  detail: string[];
  /** Clamped first visible detail line. */
  detailOffset: number;
  /** Detail rows shown. */
  detailRows: number;
  /** Detail is capped: `{` / `}` scroll it and the card shows `detail a-b/N`. */
  detailScrollable: boolean;
  /** `chips` = wrapped `1 Allow  2 Deny` chips; `list` = one highlighted option per row. */
  optionMode: "chips" | "list";
  chipRows: CardChoice[][];
  choices: CardChoice[];
  /** List mode: `↑`/`↓` move the highlight, `Enter` answers it (shows `option k/N`). */
  selectable: boolean;
  /** Clamped highlighted option (list mode). */
  selectedIdx: number;
  /** List mode: first visible option and visible option rows. */
  optionStart: number;
  optionRows: number;
  hints: KeyHint[];
  /** `detail a-b/N · option k/N` position indicators (bottom border), when applicable. */
  bottomTitle?: string;
}

/**
 * Lays an interaction card out inside `maxRows` (default: unbounded, detail capped at
 * {@link INTERACTION_DETAIL_MAX_LINES}). When rows are short the detail is capped first (it stays
 * scrollable — never silently clipped), then the options become a windowed, selectable list.
 * Options beyond {@link INTERACTION_DIGIT_OPTIONS} always use the selectable list (digits stop at 9).
 *
 * `selectKeysLive` = `↑`/`↓`/`Enter` reach the card right now (reader / Assistant keys mode). In the
 * Agents sidebar they keep moving the selection, so the card tells the operator to focus it first.
 */
export function layoutInteractionCard(
  interaction: PendingInteraction,
  width: number,
  opts: { maxRows?: number; nav?: InteractionCardNav; selectKeysLive?: boolean } = {},
): InteractionCardLayout {
  const inner = interactionInnerWidth(width);
  const detail = wrapInteractionDetail(interaction.detail, width);
  const choices = interactionChoices(interaction);
  const chipRows = layoutCardChoices(choices, inner);
  const n = choices.length;
  const avail = Math.max(0, (opts.maxRows ?? Number.POSITIVE_INFINITY) - 3);
  const D = detail.length;

  let listMode = n > INTERACTION_DIGIT_OPTIONS;
  let optionRows = listMode ? n : chipRows.length;
  let detailRows = Math.min(D, INTERACTION_DETAIL_MAX_LINES);
  if (detailRows + optionRows > avail) {
    // 1) cap the detail (it scrolls), keeping at least one line of it
    detailRows = Math.max(Math.min(D, 1), Math.min(detailRows, avail - optionRows));
    if (detailRows + optionRows > avail) {
      // 2) window the options as a selectable list
      listMode = true;
      const minOpt = Math.min(n, 3);
      let room = avail - detailRows;
      if (room < minOpt) {
        detailRows = Math.max(0, Math.min(detailRows, avail - minOpt));
        room = avail - detailRows;
      }
      optionRows = Math.max(Math.min(n, 1), Math.min(n, room));
    } else if (listMode) {
      optionRows = n;
    }
  }
  if (!listMode) optionRows = chipRows.length;

  const detailScrollable = detailRows < D;
  const detailOffset = Math.max(0, Math.min(D - detailRows, Math.floor(opts.nav?.detailOffset ?? 0)));
  const selectable = listMode && n > 0;
  const selectedIdx = Math.max(0, Math.min(n - 1, Math.floor(opts.nav?.optionIdx ?? 0)));
  const optionStart = selectable
    ? Math.max(0, Math.min(n - optionRows, selectedIdx - Math.floor((optionRows - 1) / 2)))
    : 0;

  const live = opts.selectKeysLive !== false;
  const hints: KeyHint[] = [];
  if (selectable) {
    if (live) hints.push({ key: "↑↓", label: "select", priority: 5 }, { key: "↵", label: "answer", priority: 5 });
    else hints.push({ key: "→ esc", label: "then ↑↓ select", priority: 5 });
  }
  if (detailScrollable) hints.push({ key: "{ }", label: "detail", priority: 4 });
  if (interaction.kind === "question") {
    hints.push({ key: "1-9", label: "answer", priority: 2 });
    if (!selectable) hints.push({ key: "↵", label: "send a custom reply", priority: 1 });
  } else {
    if (interaction.options.some(o => o.decision === "allow")) hints.push({ key: "y", label: "allow", priority: 3 });
    hints.push(
      { key: "a", label: "always", priority: 2 },
      { key: "n", label: "deny", priority: 3 },
    );
    if (!selectable) hints.push({ key: "↵", label: "deny with typed note", priority: 1 });
  }

  const marks: string[] = [];
  if (detailScrollable) {
    marks.push(detailRows > 0 ? `detail ${detailOffset + 1}-${detailOffset + detailRows}/${D}` : `detail 0/${D}`);
  }
  if (selectable) marks.push(`option ${selectedIdx + 1}/${n}`);

  return {
    rows: 2 + detailRows + optionRows + 1,
    inner,
    detail,
    detailOffset,
    detailRows,
    detailScrollable,
    optionMode: listMode ? "list" : "chips",
    chipRows,
    choices,
    selectable,
    selectedIdx,
    optionStart,
    optionRows,
    hints,
    bottomTitle: marks.length > 0 ? marks.join(" · ") : undefined,
  };
}

/**
 * Exact rows rendered by `InteractionCard` at outer `width` within `maxRows` (see
 * {@link layoutInteractionCard}): border(2) + detail rows + option rows + hint(1).
 */
export function computeInteractionCardRows(
  interaction?: PendingInteraction | null,
  width = 72,
  maxRows?: number,
  nav?: InteractionCardNav,
): number {
  if (!interaction) return 0;
  return layoutInteractionCard(interaction, width, { maxRows, nav }).rows;
}

/** Row budget of a conversation body: plan strip + request card + transcript viewport. */
export interface ConversationBodyBudget {
  /** Rows of the plan strip as rendered (collapsed to 1 while a request is shown and rows are short). */
  planRows: number;
  /** Render the plan strip verbose (`false` once collapsed). */
  planVerbose: boolean;
  /** Max rows handed to the interaction card (undefined without one). */
  cardMaxRows: number | undefined;
  /** Exact interaction card layout (null without one). */
  cardLayout: InteractionCardLayout | null;
  /** Rows of the interaction card (0 without one). */
  cardRows: number;
  /** Exact transcript viewport rows. */
  viewportRows: number;
}

/**
 * THE vertical budget for a conversation surface (preview, full-screen, Assistant). `bodyRows` is
 * what is left after every fixed block (headers, composer frame, less bar, autocomplete, fixed-height
 * cards). The transcript keeps at least {@link MIN_TRANSCRIPT_ROWS}; when rows are short the plan
 * strip collapses to its 1-row form while a request is displayed, then the interaction card is
 * height-bounded (detail capped, then options windowed). Rendering and key handling both use this.
 */
export function budgetConversationBody(p: {
  bodyRows: number;
  plan?: SessionPlanState | null;
  verbose: boolean;
  /** Any request card (interaction or fixed-height) is displayed. */
  requestShown: boolean;
  interaction?: PendingInteraction | null;
  cardWidth: number;
  nav?: InteractionCardNav;
  selectKeysLive?: boolean;
}): ConversationBodyBudget {
  let planVerbose = p.verbose;
  let planRows = computePlanStripRows(p.plan, planVerbose);
  const natural = p.interaction ? layoutInteractionCard(p.interaction, p.cardWidth).rows : 0;
  if (p.requestShown && planVerbose && planRows > 1 && p.bodyRows - planRows - natural < MIN_TRANSCRIPT_ROWS) {
    planVerbose = false;
    planRows = computePlanStripRows(p.plan, false);
  }
  let cardLayout: InteractionCardLayout | null = null;
  let cardMaxRows: number | undefined;
  if (p.interaction) {
    cardMaxRows = Math.max(INTERACTION_CARD_MIN_ROWS, p.bodyRows - planRows - MIN_TRANSCRIPT_ROWS);
    cardLayout = layoutInteractionCard(p.interaction, p.cardWidth, {
      maxRows: cardMaxRows,
      nav: p.nav,
      selectKeysLive: p.selectKeysLive,
    });
  }
  const cardRows = cardLayout?.rows ?? 0;
  return {
    planRows,
    planVerbose,
    cardMaxRows,
    cardLayout,
    cardRows,
    viewportRows: Math.max(1, p.bodyRows - planRows - cardRows),
  };
}

/**
 * Gold card for a pending structured permission / question, height-bounded by `maxRows`. Nothing is
 * clipped silently: a capped detail scrolls (`{` / `}`, `detail a-b/N` in the bottom border) and a
 * long / windowed option list is selectable (`↑`/`↓` + `Enter`, `option k/N`); digits 1–9 still
 * answer directly. `width` is the outer width used for wrapping; the card stretches to its parent.
 */
export function InteractionCard(props: {
  interaction?: PendingInteraction | null;
  width: number;
  maxRows?: number;
  nav?: InteractionCardNav;
  selectKeysLive?: boolean;
}) {
  const { interaction, width } = props;
  if (!interaction) return null;

  const layout = layoutInteractionCard(interaction, width, {
    maxRows: props.maxRows,
    nav: props.nav,
    selectKeysLive: props.selectKeysLive,
  });
  const { inner } = layout;
  const isQuestion = interaction.kind === "question";
  const title = isQuestion
    ? `? AGENT QUESTION · ${interaction.title}`
    : `⚠ PERMISSION REQUIRED · ${interaction.toolName ?? interaction.title}`;
  const keyW = String(layout.choices.length).length;
  const visibleDetail = layout.detail.slice(layout.detailOffset, layout.detailOffset + layout.detailRows);
  const visibleOptions = layout.selectable
    ? layout.choices.slice(layout.optionStart, layout.optionStart + layout.optionRows)
    : [];

  return (
    <Card
      title={truncateToWidth(title.replace(/\s+/g, " "), Math.max(8, Math.floor(width) - 6))}
      tone="warn"
      bottomTitle={layout.bottomTitle ? truncateToWidth(layout.bottomTitle, Math.max(4, Math.floor(width) - 8)) : undefined}
    >
      {visibleDetail.map((line, idx) => (
        <text key={`int:d:${idx}`} fg={T.ink} wrapMode="none" height={1}>
          {truncateToWidth(line, inner)}
        </text>
      ))}
      {layout.selectable
        ? visibleOptions.map((choice, i) => {
            const idx = layout.optionStart + i;
            const active = idx === layout.selectedIdx;
            const key = choice.key.padStart(keyW, " ");
            return (
              <box key={`int:l:${idx}`} height={1} backgroundColor={active ? T.selection : T.elevated}>
                <text wrapMode="none" height={1}>
                  <span fg={active ? T.focus : T.faint}>{active ? "▸ " : "  "}</span>
                  <span fg={T.ink}>
                    <b>{key}</b>
                  </span>
                  <span fg={choiceColor(choice.tone)}>
                    {` ${truncateToWidth(choice.label, Math.max(1, inner - 3 - keyW))}`}
                  </span>
                </text>
              </box>
            );
          })
        : layout.chipRows.map((row, idx) => <CardChoicesRow key={`int:o:${idx}`} choices={row} width={inner} />)}
      <KeyHints hints={layout.hints} width={inner} />
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// `/command` + `@file` autocomplete popup
// ---------------------------------------------------------------------------------------------

/** Exact rows rendered by `AgentAutocompletePopup` (rounded border 2 + one row per candidate). */
export function computeAgentAutocompleteRows(candidateCount: number): number {
  return candidateCount > 0 ? candidateCount + 2 : 0;
}

/** Rounded popup listing slash-command / file candidates; the selected row sits on `T.selection`. */
export function AgentAutocompletePopup(props: {
  kind: "command" | "file";
  candidates: AgentAutocompleteCandidate[];
  selectedIdx: number;
  width: number;
}) {
  const { kind, candidates, selectedIdx, width } = props;
  if (candidates.length === 0) return null;
  const inner = Math.max(12, Math.floor(width) - 2);
  const clamped = Math.max(0, Math.min(candidates.length - 1, selectedIdx));
  const labelW = Math.min(
    Math.max(...candidates.map((c) => displayWidth(c.label))),
    Math.max(10, Math.floor(inner * 0.5)),
  );

  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderStyle="rounded"
      borderColor={T.borderStrong}
      title={kind === "command" ? " Slash commands " : " Workspace files "}
      titleColor={T.dim}
      titleAlignment="left"
      bottomTitle=" ↑↓ select · tab insert · esc close "
      bottomTitleAlignment="right"
      flexShrink={0}
    >
      {candidates.map((cand, idx) => {
        const active = idx === clamped;
        const label = truncateToWidth(cand.label, labelW);
        const pad = " ".repeat(Math.max(0, labelW - displayWidth(label)));
        const metaW = Math.max(0, inner - 2 - labelW - 2);
        return (
          <box key={`ac:${cand.insert}`} backgroundColor={active ? T.selection : T.elevated} height={1}>
            <text fg={active ? T.ink : T.dim} wrapMode="none" height={1}>
              <span fg={active ? T.focus : T.faint}>{active ? "▸ " : "  "}</span>
              {active ? <b>{label}</b> : label}
              {cand.meta && metaW > 4 ? (
                <span fg={T.muted}>{`${pad}  ${truncateToWidth(cand.meta, metaW)}`}</span>
              ) : null}
            </text>
          </box>
        );
      })}
    </box>
  );
}
