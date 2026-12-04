import { describe, expect, it } from "vitest";
import type {
  AgentSession,
  BoardThreadSummary,
  DaemonSnapshot,
  PendingInteraction,
  SessionPlanState,
  SessionTranscriptSnapshot,
  Team,
} from "../src/shared/protocol.js";
import { Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import type { LeftRow } from "../src/tui/shell/left-rows.js";
import { buildLeftRows } from "../src/tui/shell/left-rows.js";
import {
  agentRowLayoutWidth,
  buildSidebarLines,
  formatSidebarAge,
  computeSidebarWindow,
  layoutAgentRow,
  layoutTeamRow,
  NEEDS_YOU_LABEL,
  STANDALONE_LABEL,
} from "../src/tui/shell/sidebar-layout.js";
import { displayWidth } from "../src/tui/text-wrap.js";
import { QUOTA_GLYPH } from "../src/tui/tokens.js";
import { renderTui } from "./helpers/tui.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

// Relative to the real clock so the App (which uses `Date.now()`) renders stable ages.
const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

function mkTeam(id: string, name: string, over: Partial<Team> = {}): Team {
  return { id, name, boardChannel: `hq/${name}`, createdAt: ago(600), ...over };
}

function mkSession(id: string, name: string, over: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    settings: {},
    model: "claude-opus-5-5",
    cwd: "/repo",
    tmuxSession: `hq2-${id}`,
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: ago(600),
    lastActivityAt: ago(30),
    ...over,
  } as AgentSession;
}

function fleetFixture() {
  const billing = mkTeam("t-billing", "billing-v2", {
    templateName: "jam",
    task: "Add metered Stripe billing with hourly rollups",
    context: "Use the v2 API.\nNever touch prod keys.\nKeep PRs small.\nPair on migrations.\nDocument webhooks.",
  });
  const docs = mkTeam("t-docs", "docs-site", { templateName: "spotlight" });
  const sessions: AgentSession[] = [
    mkSession("s-lead", "lead", {
      teamId: billing.id,
      role: "lead",
      status: "working",
      statusDetail: "Bash · vitest run",
      lastActivityAt: ago(2),
    }),
    mkSession("s-miles", "miles", {
      teamId: billing.id,
      role: "reviewer",
      host: "mini",
      harness: "codex",
      model: "gpt-6.2-astra",
      status: "waiting_for_input",
      statusDetail: "git push -u origin hq/billing-v2/miles",
      lastActivityAt: ago(4),
    }),
    mkSession("s-ella", "ella", { teamId: docs.id, role: "writer", lastActivityAt: ago(120) }),
    mkSession("s-kenny", "kenny", { teamId: docs.id, lastActivityAt: ago(3 * 24 * 60) }),
    mkSession("s-scout", "scout", {
      status: "working",
      statusDetail: "Edit src/app.ts",
      lastActivityAt: ago(1),
    }),
    mkSession("s-arch", "archivist", { status: "stopped", lastActivityAt: ago(5 * 24 * 60) }),
    mkSession("s-quota", "quota-q", {
      status: "quota_limited",
      statusDetail: "resets 14:00",
      quotaLimitedUntil: new Date(NOW + 90 * 60_000).toISOString(),
    }),
  ];
  return { teams: [billing, docs], sessions };
}

function snapshotOf(teams: Team[], sessions: AgentSession[]): DaemonSnapshot {
  return {
    daemonPid: 1,
    hostAlias: "local",
    teams,
    sessions,
    hosts: [
      { alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] },
      { alias: "mini", target: "dev@mini", status: "connected", rttMs: 9, harnesses: [] },
    ],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "eng-board",
    pluginViews: [],
    plugins: [],
  };
}

const LAST_LINE = "LAST-LINE-MARKER the final reply";

type Scenario = { interaction?: boolean; plan?: boolean };

function transcriptFor(sessionId: string, scenario: Scenario): SessionTranscriptSnapshot {
  const items: SessionTranscriptSnapshot["items"] = [];
  for (let i = 0; i < 30; i++) {
    items.push({ id: `u${i}`, kind: "user", text: `question number ${i}` });
    items.push({ id: `a${i}`, kind: "assistant", text: `answer number ${i}` });
  }
  items.push({ id: "last", kind: "assistant", text: LAST_LINE });
  const interaction: PendingInteraction = {
    id: "int-1",
    kind: "permission",
    toolName: "Bash",
    title: "Run command",
    detail: "npm publish --access public",
    options: [
      { id: "o1", label: "Allow once", decision: "allow" },
      { id: "o2", label: "Always allow", decision: "allow_always" },
      { id: "o3", label: "Deny", decision: "deny" },
    ],
    requestedAt: ago(1),
  };
  const plan: SessionPlanState = {
    steps: [
      { step: "Read the code", status: "completed" },
      { step: "Write the fix", status: "in_progress" },
      { step: "Run the tests", status: "pending" },
    ],
  };
  return {
    sessionId,
    items,
    queuedMessages: [],
    ...(scenario.interaction ? { pendingInteraction: interaction } : {}),
    ...(scenario.plan ? { plan } : {}),
    availableCommands: [
      { name: "compact", description: "Compact the context" },
      { name: "clear", description: "Clear the conversation" },
      { name: "cost", description: "Show the cost" },
    ],
  };
}

function backendFor(snapshot: DaemonSnapshot, scenario: Scenario = {}, threads: BoardThreadSummary[] = []): Hq2TuiBackend {
  return {
    getSnapshot: async () => snapshot,
    subscribe: () => () => {},
    capturePane: async () => "",
    getTranscript: async (id) => transcriptFor(id, scenario),
    sendInput: async () => {},
    createSession: async () => snapshot.sessions[0]!,
    createTeam: async () => ({ team: snapshot.teams[0]!, sessions: [] }),
    addTeamMember: async () => snapshot.sessions[0]!,
    stopSession: async () => {},
    startSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    discoverExternalSessions: async () => [],
    importSession: async () => snapshot.sessions[0]!,
    listTemplates: async () => [],
    listBoardThreads: async () => threads,
    readBoardThread: async () => null,
    replyBoardThread: async () => {},
    postBoardMessage: async () => {},
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    invokePluginRpc: async () => ({}),
    attachSession: async () => {},
    openInIde2: async () => {},
  };
}

async function renderApp(size: { columns: number; rows: number }, scenario: Scenario = {}, threads: BoardThreadSummary[] = []) {
  const fx = fleetFixture();
  const snapshot = snapshotOf(fx.teams, fx.sessions);
  const tui = await renderTui(
    <Hq2App backend={backendFor(snapshot, scenario, threads)} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />,
    size,
  );
  await tui.settle();
  return tui;
}

const SIZES = [
  { columns: 80, rows: 24 },
  { columns: 100, rows: 30 },
  { columns: 120, rows: 32 },
  { columns: 160, rows: 45 },
];

// ---------------------------------------------------------------------------------------------
// sidebar-layout (pure)
// ---------------------------------------------------------------------------------------------

function rowsFor(teams: Team[], sessions: AgentSession[]): LeftRow[] {
  return buildLeftRows({ teams, sessions, filterQuery: "", moveMode: null });
}

describe("sidebar-layout", () => {
  it("adds NEEDS YOU / STANDALONE labels and one spacer between groups; rowIdx maps back to LeftRow[]", () => {
    const fx = fleetFixture();
    const rows = rowsFor(fx.teams, fx.sessions);
    const lines = buildSidebarLines(rows);
    const shape = lines.map((l) =>
      l.kind === "label" ? `L:${l.label}:${l.count}` : l.kind === "spacer" ? "_" : l.row.kind === "team" ? `T:${l.row.team.name}` : `A:${l.row.session.name}`,
    );
    expect(shape).toEqual([
      `L:${NEEDS_YOU_LABEL}:1`,
      "A:miles",
      "_",
      "T:billing-v2",
      "A:lead",
      "_",
      "T:docs-site",
      "A:ella",
      "A:kenny",
      "_",
      `L:${STANDALONE_LABEL}:3`,
      "A:scout",
      "A:quota-q",
      "A:archivist",
    ]);
    for (const l of lines) {
      if (l.kind === "row") expect(rows[l.rowIdx]).toBe(l.row);
    }
    // Every row index appears exactly once; labels / spacers are never selectable.
    expect(lines.filter((l) => l.kind === "row").map((l) => (l.kind === "row" ? l.rowIdx : -1))).toEqual(rows.map((_, i) => i));
    const needsYou = lines.find((l) => l.kind === "label" && l.label === NEEDS_YOU_LABEL);
    expect(needsYou && needsYou.kind === "label" ? needsYou.tone : "").toBe("warn");
  });

  it("omits NEEDS YOU when nobody is waiting and STANDALONE when there are no solo agents", () => {
    const fx = fleetFixture();
    const calm = fx.sessions
      .filter((s) => s.teamId)
      .map((s) => (s.status === "waiting_for_input" ? { ...s, status: "completed" as const, statusDetail: undefined } : s));
    const lines = buildSidebarLines(rowsFor(fx.teams, calm));
    expect(lines.some((l) => l.kind === "label")).toBe(false);
    expect(lines[0]?.kind === "row" && lines[0].row.kind === "team").toBe(true);
    expect(lines.filter((l) => l.kind === "spacer")).toHaveLength(1);
  });

  it("keeps the selection (and its group label when it fits) visible for long fleets", () => {
    const teams = Array.from({ length: 4 }, (_, t) => mkTeam(`t${t}`, `team-${t}`));
    const sessions: AgentSession[] = [];
    teams.forEach((team, t) => {
      for (let m = 0; m < 6; m++) sessions.push(mkSession(`s${t}-${m}`, `m${t}${m}`, { teamId: team.id, lastActivityAt: ago(t * 10 + m) }));
    });
    for (let i = 0; i < 10; i++) sessions.push(mkSession(`solo${i}`, `solo-${i}`, { lastActivityAt: ago(100 + i) }));
    sessions[3] = { ...sessions[3]!, status: "waiting_for_input" };
    const rows = rowsFor(teams, sessions);
    const lines = buildSidebarLines(rows);
    const height = 12;
    expect(lines.length).toBeGreaterThan(height);
    for (let sel = 0; sel < rows.length; sel++) {
      const win = computeSidebarWindow(lines, sel, height);
      expect(win.lines.length).toBe(height);
      const selLine = lines.findIndex((l) => l.kind === "row" && l.rowIdx === sel);
      expect(selLine).toBeGreaterThanOrEqual(win.start);
      expect(selLine).toBeLessThan(win.start + height);
      const l = lines[selLine]!;
      if (l.kind === "row" && selLine - l.groupStart < height) {
        expect(l.groupStart).toBeGreaterThanOrEqual(win.start);
      }
    }
    // The last solo agent: the STANDALONE label stays in view.
    const last = computeSidebarWindow(lines, rows.length - 1, height);
    expect(last.lines.some((l) => l.kind === "label" && l.label === STANDALONE_LABEL)).toBe(true);
  });

  it("fits agent rows exactly, truncating activity first, then the role, never the name below 8 cols", () => {
    const input = {
      indent: 2,
      glyph: "●",
      name: "miles",
      suffix: "reviewer",
      activity: "Bash · npm run test -- --coverage --reporter=verbose",
      right: "4m",
    };
    // Sidebar content width for a 48-col / 34-col rail: width − hairline(1) − rail(1) − space(1) − pad(1).
    const wide = layoutAgentRow(input, 44);
    expect(agentRowLayoutWidth(wide)).toBe(44);
    expect(wide.name).toBe("miles");
    expect(wide.suffix).toBe(" reviewer");
    expect(wide.activity.endsWith("…")).toBe(true);
    expect(wide.right).toBe("4m");

    const narrow = layoutAgentRow(input, 30);
    expect(agentRowLayoutWidth(narrow)).toBe(30);
    expect(narrow.name).toBe("miles");
    expect(narrow.right).toBe("4m");
    // Activity only stays while it has room for at least a few columns; the role survives longer.
    expect(narrow.suffix).toBe(" reviewer");
    expect(displayWidth(narrow.activity)).toBeLessThanOrEqual(30);

    const tight = layoutAgentRow({ ...input, suffix: "principal-reviewer", activity: "x".repeat(40) }, 22);
    expect(agentRowLayoutWidth(tight)).toBe(22);
    expect(tight.activity).toBe("");
    expect(tight.name).toBe("miles");

    const longName = layoutAgentRow({ ...input, name: "billing-v2/a-very-long-agent-name" }, 16);
    expect(displayWidth(longName.name)).toBeGreaterThanOrEqual(8);
    expect(agentRowLayoutWidth(longName)).toBe(16);
  });

  it("fits team header rows and drops the cooperation mode before the counts", () => {
    const t = layoutTeamRow({ name: "billing-v2", mode: "red-team", memberCount: 3, waitingCount: 1, workingCount: 1 }, 44);
    expect(`${t.name}${t.mode}${t.gap}${t.members}${t.waiting}${t.working}`).toHaveLength(44);
    expect(t.mode).toBe(" red-team");
    const n = layoutTeamRow({ name: "billing-v2", mode: "red-team", memberCount: 3, waitingCount: 1, workingCount: 1 }, 30);
    expect(displayWidth(`${n.name}${n.mode}${n.gap}${n.members}${n.waiting}${n.working}`)).toBe(30);
    expect(n.mode).toBe("");
    expect(n.name).toBe("billing-v2");
  });

  it("formats compact relative ages", () => {
    const now = Date.parse("2026-12-04T12:00:00Z");
    expect(formatSidebarAge(new Date(now - 20_000).toISOString(), now)).toBe("now");
    expect(formatSidebarAge(new Date(now - 4 * 60_000).toISOString(), now)).toBe("4m");
    expect(formatSidebarAge(new Date(now - 2 * 3_600_000).toISOString(), now)).toBe("2h");
    expect(formatSidebarAge(new Date(now - 3 * 86_400_000).toISOString(), now)).toBe("3d");
    expect(formatSidebarAge(new Date(now - 21 * 86_400_000).toISOString(), now)).toBe("3w");
    expect(formatSidebarAge("garbage", now)).toBe("");
  });
});

// ---------------------------------------------------------------------------------------------
// App-level frames
// ---------------------------------------------------------------------------------------------

/** Text of the sidebar part of every body row (everything before the first `│`). */
function sidebarText(frame: string): string[] {
  return frame
    .split("\n")
    .slice(1, -1)
    .map((l) => l.split("│")[0] ?? "");
}

function rightPane(line: string, narrow: boolean): string {
  if (narrow) return line;
  const i = line.indexOf("│");
  return i >= 0 ? line.slice(i + 1) : line;
}

/** Last transcript line visible, directly followed by chrome (no blank gap); composer bottom border on rows − 2. */
function expectPreviewFits(frame: string, rows: number, narrow: boolean) {
  const lines = frame.split("\n");
  const markerIdx = lines.findIndex((l) => l.includes("LAST-LINE-MARKER"));
  expect(markerIdx, frame).toBeGreaterThan(0);
  const next = rightPane(lines[markerIdx + 1] ?? "", narrow);
  expect(next.trim().length, frame).toBeGreaterThan(0);
  expect(next).toMatch(/╭|Plan|search/);
  let lastBorder = -1;
  lines.forEach((l, i) => {
    if (rightPane(l, narrow).includes("╰")) lastBorder = i;
  });
  expect(lastBorder, frame).toBe(rows - 2);
}

function expectNoOverflow(frame: string, columns: number) {
  for (const line of frame.split("\n")) {
    expect(displayWidth(line), line).toBeLessThanOrEqual(columns);
  }
}

function expectNoBracketHints(frame: string) {
  const body = frame.split("\n").slice(1, -1).join("\n");
  expect(body).not.toMatch(/\[[^\]\n]{1,12}\]/);
}

async function step(tui: Awaited<ReturnType<typeof renderApp>>, keys: string[]) {
  for (const k of keys) {
    tui.stdin.write(k);
    await tui.settle();
  }
}

const DOWN = "j";
const RIGHT = "\x1b[C";
const ESC = "\x1b";

describe("Agents tab panes", () => {
  for (const size of SIZES) {
    const narrow = size.columns < 96;
    const label = `${size.columns}x${size.rows}`;

    it(`sidebar: grouped rows with activity + age, no model, nothing wider than the terminal (${label})`, async () => {
      const tui = await renderApp(size);
      const frame = tui.lastFrame();
      expectNoOverflow(frame, size.columns);
      expectNoBracketHints(frame);
      const side = sidebarText(frame).join("\n");
      expect(side).toContain(NEEDS_YOU_LABEL);
      expect(side).toContain(STANDALONE_LABEL);
      expect(side).toContain("billing-v2/miles");
      expect(side).toContain("Edit src/app.ts");
      expect(side).toMatch(/archivist +stopped +5d/);
      expect(side).toMatch(/ella writer +completed +2h/);
      expect(side).toContain(QUOTA_GLYPH);
      expect(side).not.toContain("opus-5.5");
      expect(side).not.toContain("gpt-6.2-astra");
      await tui.unmount();
    });

    it(`preview: viewport fills the pane exactly for every card / overlay (${label})`, async () => {
      // Waiting card (row 0 = miles in NEEDS YOU).
      let tui = await renderApp(size);
      if (narrow) await step(tui, [RIGHT, ESC]);
      expect(tui.lastFrame()).toContain("WAITING FOR INPUT");
      expectPreviewFits(tui.lastFrame(), size.rows, narrow);
      expectNoOverflow(tui.lastFrame(), size.columns);
      expectNoBracketHints(tui.lastFrame());
      await tui.unmount();

      // No card: ella (completed) — rows: miles, billing, lead, docs, ella.
      tui = await renderApp(size);
      await step(tui, [DOWN, DOWN, DOWN, DOWN]);
      if (narrow) await step(tui, [RIGHT]);
      expect(tui.lastFrame()).toContain("Message ella");
      expect(tui.lastFrame()).not.toContain("WAITING FOR INPUT");
      expectPreviewFits(tui.lastFrame(), size.rows, narrow);
      expectNoBracketHints(tui.lastFrame());

      // Autocomplete open.
      if (!narrow) await step(tui, [RIGHT]);
      await step(tui, ["/"]);
      expect(tui.lastFrame()).toContain("Slash commands");
      expectPreviewFits(tui.lastFrame(), size.rows, narrow);

      // `less` search prompt open (reader → `/`).
      await step(tui, ["\x7f", ESC, "/"]);
      expect(tui.lastFrame()).toMatch(/\/ search/);
      expectPreviewFits(tui.lastFrame(), size.rows, narrow);
      expectNoOverflow(tui.lastFrame(), size.columns);
      await tui.unmount();

      // Interaction card + plan strip.
      tui = await renderApp(size, { interaction: true, plan: true });
      if (narrow) await step(tui, [RIGHT, ESC]);
      expect(tui.lastFrame()).toContain("PERMISSION REQUIRED");
      expect(tui.lastFrame()).toContain("Plan 1/3");
      expectPreviewFits(tui.lastFrame(), size.rows, narrow);
      expectNoOverflow(tui.lastFrame(), size.columns);
      await tui.unmount();
    });
  }

  it("team pane: header band, teammate status strip, goal / context blocks and board peek", async () => {
    const threads: BoardThreadSummary[] = [
      {
        id: "th-1",
        channel: "hq/billing-v2",
        title: "Hourly or daily rollups?",
        preview: "Hourly matches the webhook cadence.",
        authorLabel: "@billing-v2-lead",
        isHuman: false,
        labels: {},
        replyCount: 1,
        createdAt: ago(20),
        updatedAt: ago(10),
      },
    ];
    const tui = await renderApp({ columns: 120, rows: 32 }, {}, threads);
    await step(tui, [DOWN]);
    const frame = tui.lastFrame();
    expectNoOverflow(frame, 120);
    expectNoBracketHints(frame);
    expect(frame).toContain("billing-v2  #hq/billing-v2");
    expect(frame).toMatch(/⚠ miles {2}\S lead/);
    expect(frame).toContain("GOAL");
    expect(frame).toContain("SHARED CONTEXT");
    expect(frame).toContain("+2 more lines");
    expect(frame).toContain("TEAM BOARD");
    expect(frame).toContain("@billing-v2-lead");
    expect(frame).toContain("↳ 1 reply");
    expect(frame).toContain("Post to #hq/billing-v2");
    // Composer bottom border on the last content row.
    expect(frame.split("\n")[30]).toContain("╰");
    await tui.unmount();
  });

  for (const size of [
    { columns: 80, rows: 24 },
    { columns: 120, rows: 40 },
  ]) {
    it(`welcome state with no agents or teams (${size.columns}x${size.rows})`, async () => {
      const snapshot = snapshotOf([], []);
      const tui = await renderTui(
        <Hq2App backend={backendFor(snapshot)} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />,
        size,
      );
      await tui.settle();
      const frame = tui.lastFrame();
      expectNoOverflow(frame, size.columns);
      expectNoBracketHints(frame);
      expect(frame).toContain("new team or agent");
      expect(frame).toContain("import a session");
      expect(frame).toContain("commands");
      expect(frame).not.toContain("NEEDS YOU");
      const big = size.rows >= 26;
      expect(frame.includes("█") || frame.includes("▀▀")).toBe(big);
      await tui.unmount();
    });
  }
});
