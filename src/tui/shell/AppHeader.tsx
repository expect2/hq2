import { memo } from "react";
import type { AssistantStateSnapshot, BoardAuthStatus, PluginViewRegistration } from "../../shared/protocol.js";
import { brailleSpinner } from "../animations.js";
import { displayWidth, graphemes, truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { Hq2CompactBadge } from "../wordmark.js";
import type { ActiveTab } from "./types.js";

/** Props for the 1-row app header. */
export interface AppHeaderProps {
  /** Terminal width (layout budget). */
  columns: number;
  /** Currently selected tab (highlighted in the nav). */
  activeTab: ActiveTab;
  /** Plugin-contributed views rendered as extra tabs. */
  pluginViews: PluginViewRegistration[];
  /** Assistant state (drives the attention / spinner badge on the Assistant tab). */
  assistant: AssistantStateSnapshot | undefined;
  /** Whether a Vercel Board is configured. */
  boardConfigured: boolean;
  /** Board auth status (non-ready → `board setup  B`). */
  boardAuth: BoardAuthStatus | undefined;
  /** Total agent count. */
  sessionCount: number;
  /** Total host count. */
  hostCount: number;
  /** Size of the unified "needs you" attention list. */
  waitingCount: number;
  /**
   * The Assistant contributes an item to that SAME attention list (code-edit / bug-report approval
   * or its own question card) → `▲` on the Assistant tab.
   */
  assistantNeedsYou: boolean;
  /** Shared animation clock frame. */
  spinnerFrame: number;
}

/** `hq` + inverted `2` + 4 trail bars. */
const BADGE_WIDTH = 7;
const SEGMENT_GAP = 2;
const TAB_GAP = 1;
const TAB_MARKER = "▸ ";
const PAD = 1;

/** One header tab: dim key letter + label (plugins get the same treatment as built-ins). */
export interface HeaderTab {
  id: string;
  /** Shortcut key shown dim before the label (`a`, `b`, `s`, plugin shortcut). */
  key?: string;
  label: string;
  /** Shorter label used when the strip is tight (`Asst`). */
  shortLabel?: string;
  badge?: string;
  badgeColor?: string;
}

export interface HeaderTabCell {
  id: string;
  active: boolean;
  /** `null` once key letters are dropped for space. */
  key: string | null;
  label: string;
  badge?: string;
  badgeColor?: string;
}

export type HeaderSegmentKind = "attention" | "board" | "fleet";

export interface HeaderSegment {
  kind: HeaderSegmentKind;
  /** Primary text (gold for attention / board, muted for fleet). */
  text: string;
  /** Trailing key, rendered muted (`^]`, `B`). */
  key?: string;
}

export interface HeaderLayout {
  tabs: HeaderTabCell[];
  tabsWidth: number;
  segments: HeaderSegment[];
}

/** Visible text of a tab cell without its marker (`a Agents`, `Asst ▲`). */
export function tabCellText(c: HeaderTabCell): string {
  return `${c.key ? `${c.key} ` : ""}${c.label}${c.badge ? ` ${c.badge}` : ""}`;
}

export function segmentWidth(s: HeaderSegment): number {
  return displayWidth(s.text) + (s.key ? SEGMENT_GAP + displayWidth(s.key) : 0);
}

function segmentsWidth(segs: HeaderSegment[]): number {
  if (segs.length === 0) return 0;
  return segs.reduce((a, s) => a + segmentWidth(s), 0) + SEGMENT_GAP * (segs.length - 1);
}

function tabCellsWidth(cells: HeaderTabCell[]): number {
  if (cells.length === 0) return 0;
  return cells.reduce((a, c) => a + displayWidth(TAB_MARKER) + displayWidth(tabCellText(c)), 0) + TAB_GAP * (cells.length - 1);
}

type TabLevel = "full" | "short" | "bare";

function tabCells(tabs: HeaderTab[], activeId: string, level: TabLevel): HeaderTabCell[] {
  return tabs.map((t) => ({
    id: t.id,
    active: t.id === activeId,
    key: level === "bare" ? null : (t.key ?? null),
    label: (level === "full" ? t.label : t.shortLabel || t.label) || t.id || "?",
    badge: t.badge,
    badgeColor: t.badgeColor,
  }));
}

/**
 * Last resort: truncate the longest labels (plugin tabs first, built-ins only after plugins are down
 * to 2 columns; never below 1 visible character), then drop badges.
 */
function squeezeTabs(cells: HeaderTabCell[], width: number): HeaderTabCell[] {
  const out = cells.map((c) => ({ ...c }));
  const full = out.map((c) => c.label);
  const shrink = (eligible: (c: HeaderTabCell) => boolean, floor: number) => {
    let cap = Math.max(1, ...out.filter(eligible).map((c) => displayWidth(c.label)));
    while (tabCellsWidth(out) > width && cap > floor) {
      cap -= 1;
      out.forEach((c, i) => {
        if (!eligible(c) || displayWidth(full[i]!) <= cap) return;
        c.label = cap <= 1 ? (graphemes(full[i]!)[0] ?? "?") : truncateToWidth(full[i]!, cap);
      });
    }
  };
  shrink((c) => c.id.startsWith("plugin:"), 2);
  shrink(() => true, 1);
  if (tabCellsWidth(out) > width) for (const c of out) c.badge = undefined;
  return out;
}

export interface HeaderModel {
  tabs: HeaderTab[];
  activeId: string;
  waitingCount: number;
  boardNeedsSetup: boolean;
  sessionCount: number;
  hostCount: number;
}

/**
 * Pure 1-row header layout. Degrades in this order: tab labels shorten (`Asst`) → fleet summary
 * drops → board state drops → attention chip shortens (`▲ 2  ^]`, never disappears) → tab key
 * letters drop → labels truncate (never to empty).
 */
export function layoutHeader(model: HeaderModel, columns: number): HeaderLayout {
  const avail = Math.max(0, columns - 2 * PAD - BADGE_WIDTH - SEGMENT_GAP);
  const attnFull: HeaderSegment | null =
    model.waitingCount > 0 ? { kind: "attention", text: `▲ ${model.waitingCount} need you`, key: "^]" } : null;
  const attnShort: HeaderSegment | null =
    model.waitingCount > 0 ? { kind: "attention", text: `▲ ${model.waitingCount}`, key: "^]" } : null;
  const board: HeaderSegment | null = model.boardNeedsSetup ? { kind: "board", text: "board setup", key: "B" } : null;
  const fleetText = `${model.sessionCount} agent${model.sessionCount === 1 ? "" : "s"}${
    model.hostCount > 1 ? ` · ${model.hostCount} hosts` : ""
  }`;
  const fleet: HeaderSegment = { kind: "fleet", text: fleetText };

  const clean = (segs: (HeaderSegment | null)[]) => segs.filter((s): s is HeaderSegment => s !== null);
  const candidates: HeaderSegment[][] = [
    clean([attnFull, board, fleet]),
    clean([attnFull, board]),
    clean([attnFull]),
    clean([attnShort]),
  ];
  const budgetFor = (segs: HeaderSegment[]) =>
    Math.max(0, avail - segmentsWidth(segs) - (segs.length > 0 ? SEGMENT_GAP : 0));

  for (const segs of candidates) {
    const budget = budgetFor(segs);
    for (const level of ["full", "short"] as const) {
      const cells = tabCells(model.tabs, model.activeId, level);
      if (tabCellsWidth(cells) <= budget) return { tabs: cells, tabsWidth: budget, segments: segs };
    }
  }
  const last = candidates[candidates.length - 1]!;
  const budget = budgetFor(last);
  const bare = tabCells(model.tabs, model.activeId, "bare");
  return {
    tabs: tabCellsWidth(bare) <= budget ? bare : squeezeTabs(bare, budget),
    tabsWidth: budget,
    segments: last,
  };
}

/** Builds the header tabs (identical treatment for built-in and plugin tabs). */
export function buildHeaderTabs(
  pluginViews: PluginViewRegistration[],
  assistant: AssistantStateSnapshot | undefined,
  spinnerFrame: number,
  /** The Assistant has an item in the attention list (see `shell/attention.ts`). */
  assistantNeedsYou = false,
): HeaderTab[] {
  const asstBadge = assistantNeedsYou
      ? { badge: "▲", badgeColor: T.warn }
      : assistant?.session?.status === "working"
        ? { badge: brailleSpinner(spinnerFrame), badgeColor: T.working }
        : {};
  return [
    { id: "agents", key: "a", label: "Agents" },
    { id: "board", key: "b", label: "Board" },
    { id: "assistant", key: "s", label: "Assistant", shortLabel: "Asst", ...asstBadge },
    ...pluginViews.map((pv) => {
      const title = pv.title || pv.viewId;
      return {
        id: `plugin:${pv.pluginId}:${pv.viewId}`,
        ...(pv.shortcut ? { key: pv.shortcut } : {}),
        label: title,
        ...(displayWidth(title) > 5 ? { shortLabel: truncateToWidth(title, 5) } : {}),
      };
    }),
  ];
}

export function activeTabId(activeTab: ActiveTab): string {
  return typeof activeTab === "string" ? activeTab : `plugin:${activeTab.pluginId}:${activeTab.viewId}`;
}

/** Compact 1-row app header: brand badge · tabs · attention / board / fleet (right-aligned). */
export const AppHeader = memo(function AppHeader(props: AppHeaderProps) {
  const {
    columns,
    activeTab,
    pluginViews,
    assistant,
    boardConfigured,
    boardAuth,
    sessionCount,
    hostCount,
    waitingCount,
    assistantNeedsYou,
    spinnerFrame,
  } = props;
  const tabs = buildHeaderTabs(pluginViews, assistant, spinnerFrame, assistantNeedsYou);
  const activeId = activeTabId(activeTab);
  const layout = layoutHeader(
    {
      tabs,
      activeId,
      waitingCount,
      boardNeedsSetup: !boardConfigured || Boolean(boardAuth && boardAuth.state !== "ready"),
      sessionCount,
      hostCount,
    },
    columns,
  );
  return (
    <box flexDirection="row" backgroundColor={T.pane} paddingLeft={PAD} paddingRight={PAD} height={1}>
      <box width={BADGE_WIDTH} height={1} flexShrink={0}>
        <Hq2CompactBadge ground={T.pane} />
      </box>
      <box width={SEGMENT_GAP} height={1} flexShrink={0} />
      <text wrapMode="none" height={1} width={layout.tabsWidth} flexShrink={0}>
        {layout.tabs.map((c, i) => (
          <span key={c.id}>
            {i > 0 ? " ".repeat(TAB_GAP) : null}
            <span fg={c.active ? T.focus : T.faint}>{c.active ? TAB_MARKER : "  "}</span>
            {c.key ? <span fg={c.active ? T.dim : T.muted}>{`${c.key} `}</span> : null}
            {c.active ? (
              <span fg={T.ink}>
                <b>{c.label}</b>
              </span>
            ) : (
              <span fg={T.dim}>{c.label}</span>
            )}
            {c.badge ? <span fg={c.badgeColor ?? T.warn}>{` ${c.badge}`}</span> : null}
          </span>
        ))}
      </text>
      <box flexGrow={1} height={1} />
      {layout.segments.map((s, i) => (
        <box key={s.kind} flexDirection="row" height={1} flexShrink={0}>
          {i > 0 ? <box width={SEGMENT_GAP} height={1} /> : null}
          <text wrapMode="none" height={1} width={segmentWidth(s)}>
            {s.kind === "fleet" ? (
              <span fg={T.muted}>{s.text}</span>
            ) : (
              <span fg={T.warn}>
                <b>{s.text}</b>
              </span>
            )}
            {s.key ? <span fg={T.muted}>{`${" ".repeat(SEGMENT_GAP)}${s.key}`}</span> : null}
          </text>
        </box>
      ))}
    </box>
  );
});
