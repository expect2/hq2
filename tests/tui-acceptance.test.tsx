/**
 * Acceptance tests for the slick TUI shell (from the design review): one header row, one footer
 * row, no masthead jump, nothing wider than the terminal, attention flow through a filter, Help as
 * an overlay, every tab / overlay renders in bounds without bracketed key hints, and approval keys
 * never fire from a focused composer.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  BoardThread,
  BoardThreadSummary,
  DaemonSnapshot,
  SessionTranscriptSnapshot,
  Team,
} from "../src/shared/protocol.js";
import { APPROVAL_ARM_MS, Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import { HELP_SECTIONS, HELP_TITLE } from "../src/tui/modals/HelpModal.js";
import { displayWidth } from "../src/tui/text-wrap.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

/** `[k]`-style bracketed key hints (the slick UI only uses two-tone `key label`). */
const BRACKET_HINT = /\[[A-Za-z0-9?+!/^↑↓←→ ]{1,10}\]/;

const SIZES: Array<[number, number]> = [
  [80, 24],
  [80, 25],
  [80, 26],
  [100, 30],
  [120, 32],
  [200, 50],
];

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function agent(id: string, name: string, over: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    settings: {},
    model: "claude-opus-5-5",
    cwd: `/repo/${name.toLowerCase()}`,
    tmuxSession: `hq2-${id}`,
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

function snapshotOf(sessions: AgentSession[], teams: Team[] = [], extra: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions,
    teams,
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "demo-board",
    pluginViews: [],
    plugins: [],
    ...extra,
  } as DaemonSnapshot;
}

/** Design-review base fixture: two solo sessions, Board ready, no plugins. */
const baseFleet = () =>
  snapshotOf([
    agent("s-atlas", "Atlas", { status: "waiting_for_input", statusDetail: "Review deployment", lastActivityAt: ago(5) }),
    agent("s-birch", "Birch", { status: "completed", lastActivityAt: ago(40) }),
  ]);

const BILLING: Team = {
  id: "t-billing",
  name: "billing-v2",
  templateName: "jam",
  task: "Ship metered billing v2",
  context: "Use the v2 invoices API.\nKeep PRs small.",
  boardChannel: "hq/billing-v2",
  createdAt: ago(900),
} as Team;

/** Richer fleet: a team with working / waiting / quota members, a remote agent and a stopped solo. */
const richFleet = () =>
  snapshotOf(
    [
      agent("s-parker", "Parker", { teamId: BILLING.id, role: "lead", status: "working", statusDetail: "Edit src/rollup.ts", runtimeMode: "protocol", lastActivityAt: ago(1) }),
      agent("s-miles", "Miles", { teamId: BILLING.id, role: "driver", status: "waiting_for_input", statusDetail: "git push -u origin billing-v2/miles", lastActivityAt: ago(4) }),
      agent("s-coltrane", "Coltrane", { teamId: BILLING.id, role: "breaker", status: "quota_limited", quotaLimitedUntil: new Date(NOW + 90 * 60_000).toISOString() }),
      agent("s-mingus", "Mingus", { host: "mini", status: "working", statusDetail: "Read docs/protocol.md", lastActivityAt: ago(2) }),
      agent("s-davis", "Davis", { status: "stopped", desiredState: "stopped", lastActivityAt: ago(3 * 24 * 60) }),
    ],
    [BILLING],
    {
      hosts: [
        { alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] },
        { alias: "mini", target: "dev@mini", status: "connected", rttMs: 9, harnesses: [] },
      ],
      assistant: { config: { harness: "claude", enabled: true }, bugReportRepo: "example-org/hq2", session: agent("s-asst", "assistant", { kind: "assistant" } as Partial<AgentSession>) },
    } as Partial<DaemonSnapshot>,
  );

const THREADS: BoardThreadSummary[] = [
  {
    id: "th-1",
    channel: "billing-v2",
    title: "Rollup fix is in",
    preview: "Half-open buckets.",
    authorLabel: "@parker",
    isHuman: false,
    labels: { status: "verified" },
    replyCount: 1,
    createdAt: ago(40),
    updatedAt: ago(6),
  },
  {
    id: "th-2",
    channel: "billing-v2",
    title: "Decision: retention 13 or 25 months?",
    preview: "Finance wants 25.",
    authorLabel: "@evans",
    isHuman: false,
    labels: { status: "open" },
    replyCount: 0,
    createdAt: ago(30),
    updatedAt: ago(12),
  },
];

const readThread = async (id: string): Promise<BoardThread | null> => ({
  root: { id, channel: "billing-v2", text: "**Rollup fix is in.**\n\n- regression test\n- backfill running", createdAt: ago(40), by: { profile: "parker" } },
  replies: [{ id: "r1", channel: "billing-v2", parentId: id, text: "Verified on staging.", createdAt: ago(6), by: { profile: "evans" } }],
});

const permissionTranscript = (sessionId: string): SessionTranscriptSnapshot => ({
  sessionId,
  items: [
    { id: "u1", kind: "user", text: "Deploy the fix." },
    { id: "a1", kind: "assistant", text: "I need to run the deploy script." },
  ],
  queuedMessages: [],
  pendingInteraction: {
    id: "int-1",
    kind: "permission",
    toolName: "Bash",
    title: "Run command",
    detail: "bun run deploy",
    options: [
      { id: "allow", label: "Allow once", decision: "allow" },
      { id: "always", label: "Always allow", decision: "allow_always" },
      { id: "deny", label: "Deny", decision: "deny" },
    ],
    allowComment: true,
    requestedAt: new Date().toISOString(),
  },
});

const plainTranscript = (sessionId: string): SessionTranscriptSnapshot => ({
  sessionId,
  items: [
    { id: "u1", kind: "user", text: "Status?" },
    { id: "a1", kind: "assistant", text: "Working through the checklist." },
  ],
  queuedMessages: [],
});

function backendFor(snapshot: DaemonSnapshot, overrides: Partial<Hq2TuiBackend> = {}): Hq2TuiBackend {
  const noop = async () => {};
  return {
    getSnapshot: async () => snapshot,
    subscribe: () => () => {},
    capturePane: async () => "",
    getTranscript: async (id) => plainTranscript(id),
    getAssistantTranscript: async () => plainTranscript("s-asst"),
    sendInput: vi.fn(noop),
    createSession: async () => snapshot.sessions[0]!,
    createTeam: async () => ({ team: snapshot.teams[0]!, sessions: [] }),
    addTeamMember: async () => snapshot.sessions[0]!,
    stopSession: noop,
    startSession: noop,
    removeSession: noop,
    stopTeam: noop,
    startTeam: noop,
    discoverExternalSessions: async () => [],
    importSession: async () => snapshot.sessions[0]!,
    listTemplates: async () => [],
    listBoardChannels: async () => ["general", "billing-v2"],
    listBoardThreads: async () => THREADS,
    readBoardThread: readThread,
    replyBoardThread: noop,
    postBoardMessage: noop,
    addHost: noop,
    removeHost: noop,
    togglePlugin: noop,
    removePlugin: noop,
    installPlugin: noop,
    invokePluginRpc: async () => ({}),
    attachSession: noop,
    openInIde2: noop,
    ...overrides,
  };
}

async function mountApp(snapshot: DaemonSnapshot, columns: number, rows: number, overrides: Partial<Hq2TuiBackend> = {}) {
  const backend = backendFor(snapshot, overrides);
  const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />, {
    columns,
    rows,
  });
  return { tui, backend };
}

async function keys(tui: RenderedTui, ...seq: string[]) {
  for (const s of seq) {
    tui.stdin.write(s);
    await tui.settle();
  }
}

/** Select an agent / team through the command palette (`:` in KEYS mode). */
async function jumpTo(tui: RenderedTui, query: string) {
  await keys(tui, ":", query);
  await sleep(30);
  await keys(tui, "\r");
}

// ---------------------------------------------------------------------------------------------
// Frame helpers
// ---------------------------------------------------------------------------------------------

/** Full frame padded to exactly `rows` lines (the helper trims trailing blank rows). */
function frameLines(tui: RenderedTui, rows: number): string[] {
  const lines = tui.lastFrame().split("\n");
  while (lines.length < rows) lines.push("");
  return lines;
}

function expectInBounds(lines: string[], columns: number, rows: number) {
  expect(lines.length).toBe(rows);
  for (const [i, line] of lines.entries()) {
    expect(displayWidth(line), `row ${i} is wider than ${columns}: ${JSON.stringify(line)}`).toBeLessThanOrEqual(columns);
  }
}

function expectNoBracketHints(lines: string[]) {
  for (const [i, line] of lines.entries()) {
    expect(BRACKET_HINT.test(line), `row ${i} has a bracketed key hint: ${JSON.stringify(line)}`).toBe(false);
  }
}

const isFooter = (line: string) => /^\s{1,2}(KEYS|TYPING|READER|DIALOG)(\s|$)/.test(line);
/** While an overlay owns the keyboard the footer is quiet: the `DIALOG` pill and nothing else. */
const isQuietOverlayFooter = (line: string) => /^\s{1,2}DIALOG\s*$/.test(line);

// ---------------------------------------------------------------------------------------------
// Shell chrome at every size
// ---------------------------------------------------------------------------------------------

describe("acceptance: shell chrome at every size", () => {
  for (const [columns, rows] of SIZES) {
    describe(`${columns}x${rows}`, () => {
      it("header is exactly row 0 with Agents / Board / Assistant labels and the attention chip; footer is exactly the last row", async () => {
        const { tui } = await mountApp(baseFleet(), columns, rows);
        const lines = frameLines(tui, rows);
        expectInBounds(lines, columns, rows);

        const header = lines[0]!;
        expect(header).toMatch(/a Agents/);
        expect(header).toMatch(/b Board/);
        expect(header).toMatch(/s (Assistant|Asst)/);
        expect(header).toContain("▲ 1 need you");
        // The header is ONE row: row 1 already belongs to the body (sidebar title).
        expect(lines[1]).toMatch(/^ Agents\s+2/);
        expect(lines.slice(1).some((l) => l.includes("need you") && l.includes("▲"))).toBe(false);

        const footer = lines[rows - 1]!;
        expect(isFooter(footer), `footer row: ${JSON.stringify(footer)}`).toBe(true);
        expect(footer).toContain("KEYS");
        expect(BRACKET_HINT.test(footer)).toBe(false);
        expect(lines.slice(0, rows - 1).some(isFooter)).toBe(false);
        expectNoBracketHints(lines);

        // Narrow single-pane list: no stray right hairline at the last column.
        if (columns < 96) {
          for (const line of lines.slice(1, rows - 1)) expect(Array.from(line)[columns - 1]).not.toBe("│");
        }

        // No garbling: the rows we expect are intact.
        expect(lines.some((l) => l.includes("NEEDS YOU"))).toBe(true);
        expect(lines.some((l) => /⚠ Atlas\b/.test(l) && l.includes("Review deployment"))).toBe(true);
        expect(lines.some((l) => /✓ Birch\b/.test(l))).toBe(true);
        await tui.unmount();
      });

      it("`/Birch` then Ctrl+] selects Atlas, keeps the filter and the header count", async () => {
        const { tui } = await mountApp(baseFleet(), columns, rows);
        await keys(tui, "/", "Birch", "\r");
        let lines = frameLines(tui, rows);
        expect(lines.some((l) => /Atlas/.test(l))).toBe(false);

        await keys(tui, "\x1d"); // Ctrl+]
        lines = frameLines(tui, rows);
        expectInBounds(lines, columns, rows);
        const atlasRow = lines.find((l) => /⚠ Atlas\b/.test(l));
        expect(atlasRow, "Atlas is revealed in the list").toBeTruthy();
        expect(atlasRow!.startsWith("▎"), `Atlas row carries the selection rail: ${JSON.stringify(atlasRow)}`).toBe(true);
        expect(lines[0]).toContain("▲ 1 need you");
        expect(lines[1]).toMatch(/^ \/ Birch/); // filter still applied
        expect(lines.some((l) => /✓ Birch\b/.test(l))).toBe(true);
        await tui.unmount();
      });

      it("`?` opens Help as an overlay: title, first and (after G) last entry, rows inside the frame; Esc closes", async () => {
        const { tui } = await mountApp(baseFleet(), columns, rows);
        await keys(tui, "?");
        let lines = frameLines(tui, rows);
        expectInBounds(lines, columns, rows);
        expect(lines.join("\n")).toContain(HELP_TITLE);
        const [firstKey] = HELP_SECTIONS[0]!.rows[0]!;
        expect(lines.some((l) => l.includes(firstKey))).toBe(true);
        expect(isFooter(lines[rows - 1]!)).toBe(true); // overlay: the app chrome stays
        expect(isQuietOverlayFooter(lines[rows - 1]!), "no dead background hints under Help").toBe(true);
        expect(lines[0]).toContain("a Agents");
        expectHelpRowsInsideFrame(lines);

        await keys(tui, "G");
        lines = frameLines(tui, rows);
        const lastSection = HELP_SECTIONS.at(-1)!;
        const [lastKey] = lastSection.rows.at(-1)!;
        expect(lines.some((l) => l.includes(lastKey)), `last help entry "${lastKey}" visible after G`).toBe(true);
        expectHelpRowsInsideFrame(lines);

        await keys(tui, "\x1b");
        expect(tui.lastFrame()).not.toContain(HELP_TITLE);
        await tui.unmount();
      });
    });
  }

  it("growing 80x25 → 80x26 never shrinks the body (no masthead kicks in)", async () => {
    const bodyRows: number[] = [];
    for (const rows of [24, 25, 26, 27, 30]) {
      const { tui } = await mountApp(baseFleet(), 80, rows);
      const lines = frameLines(tui, rows);
      const footerIdx = lines.findIndex(isFooter);
      expect(footerIdx).toBe(rows - 1);
      expect(lines[1]).toMatch(/^ Agents/);
      bodyRows.push(footerIdx - 1);
      await tui.unmount();
    }
    for (let i = 1; i < bodyRows.length; i++) expect(bodyRows[i]!).toBeGreaterThan(bodyRows[i - 1]!);
    expect(bodyRows).toEqual([22, 23, 24, 25, 28]);
  });
});

function expectHelpRowsInsideFrame(lines: string[]) {
  const top = lines.findIndex((l) => l.includes(HELP_TITLE));
  expect(top).toBeGreaterThanOrEqual(0);
  const topChars = Array.from(lines[top]!);
  const left = topChars.indexOf("╭");
  const right = topChars.lastIndexOf("╮");
  expect(left).toBeGreaterThanOrEqual(0);
  expect(right).toBeGreaterThan(left);
  const bottom = lines.findIndex((l, i) => i > top && Array.from(l)[left] === "╰");
  expect(bottom).toBeGreaterThan(top);
  for (let i = top + 1; i < bottom; i++) {
    const chars = Array.from(lines[i]!);
    expect(chars[left], `help row ${i} left edge: ${JSON.stringify(lines[i])}`).toBe("│");
    expect(chars[right], `help row ${i} right edge: ${JSON.stringify(lines[i])}`).toBe("│");
  }
  expect(Array.from(lines[bottom]!)[right]).toBe("╯");
}

// ---------------------------------------------------------------------------------------------
// Every tab and overlay, at 80x24 and 120x32
// ---------------------------------------------------------------------------------------------

type View = {
  name: string;
  snapshot: () => DaemonSnapshot;
  steps: (tui: RenderedTui, columns: number) => Promise<void>;
  expectText: (columns: number) => string[];
  /** An overlay owns the keyboard (quiet `DIALOG` footer). */
  overlay?: boolean;
};

const VIEWS: View[] = [
  { name: "Agents list", snapshot: richFleet, steps: async () => {}, expectText: () => ["NEEDS YOU", "billing-v2", "Parker", "Davis"] },
  {
    name: "agent preview",
    snapshot: richFleet,
    steps: async (tui, columns) => {
      await jumpTo(tui, "Davis");
      if (columns < 96) await keys(tui, "\x1b[C"); // single-pane: → opens the conversation
    },
    expectText: () => ["Davis", "Working through the checklist."],
  },
  {
    name: "team overview",
    snapshot: richFleet,
    steps: async (tui) => keys(tui, "j"), // row 0 = Miles (Needs you), row 1 = the team
    expectText: (columns) => (columns < 96 ? ["billing-v2"] : ["billing-v2", "GOAL", "Ship metered billing v2"]),
  },
  {
    name: "Board feed",
    snapshot: richFleet,
    steps: async (tui) => {
      await keys(tui, "b");
      await sleep(40);
      await keys(tui, "\x1b");
    },
    expectText: () => ["Rollup fix is in", "Decision: retention 13 or 25 months?"],
  },
  {
    name: "Board thread drawer",
    snapshot: richFleet,
    steps: async (tui) => {
      await keys(tui, "b");
      await sleep(40);
      await keys(tui, "\x1b", "\r");
      await sleep(40);
      await tui.settle();
    },
    expectText: () => ["Thread", "Verified on staging."],
  },
  {
    name: "Assistant",
    snapshot: richFleet,
    steps: async (tui) => keys(tui, "s"),
    expectText: () => ["hq2 Assistant", "Ask about hq2"],
  },
  {
    name: "command palette",
    snapshot: richFleet,
    steps: async (tui) => keys(tui, ":", "board"),
    expectText: () => ["Commands", "Go to Board"],
    overlay: true,
  },
  {
    name: "delete dialog",
    snapshot: richFleet,
    steps: async (tui) => {
      await jumpTo(tui, "Davis");
      await keys(tui, "d");
    },
    expectText: () => ['Delete agent "Davis"?', "y delete"],
    overlay: true,
  },
  {
    name: "Settings → Appearance",
    snapshot: richFleet,
    steps: async (tui) => {
      await jumpTo(tui, "Settings: Appearance");
    },
    expectText: () => ["Settings · Appearance", "Theme", "obsidian"],
    overlay: true,
  },
];

describe("acceptance: every tab and overlay renders in bounds without bracketed hints", () => {
  for (const [columns, rows] of [
    [80, 24],
    [120, 32],
  ] as Array<[number, number]>) {
    for (const view of VIEWS) {
      it(`${view.name} · ${columns}x${rows}`, async () => {
        const { tui } = await mountApp(view.snapshot(), columns, rows);
        await view.steps(tui, columns);
        const lines = frameLines(tui, rows);
        expectInBounds(lines, columns, rows);
        expectNoBracketHints(lines);
        expect(isFooter(lines[rows - 1]!), `footer row: ${JSON.stringify(lines[rows - 1])}`).toBe(true);
        // Overlays (palette / dialogs / Settings) → quiet footer; views → a real mode pill.
        expect(isQuietOverlayFooter(lines[rows - 1]!), `footer row: ${JSON.stringify(lines[rows - 1])}`).toBe(
          Boolean(view.overlay),
        );
        expect(lines[0]).toContain("a Agents");
        const frame = lines.join("\n");
        for (const text of view.expectText(columns)) expect(frame, `${view.name} shows "${text}"`).toContain(text);
        await tui.unmount();
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
// TYPING never answers cards
// ---------------------------------------------------------------------------------------------

describe("acceptance: TYPING mode never answers a pending card", () => {
  for (const [columns, rows] of [
    [80, 24],
    [120, 32],
  ] as Array<[number, number]>) {
    it(`typing 1 y a n into the composer answers nothing · ${columns}x${rows}`, async () => {
      const snap = snapshotOf([
        agent("s-atlas", "Atlas", { status: "working", runtimeMode: "protocol", statusDetail: "Bash · bun run deploy" }),
        agent("s-birch", "Birch"),
      ]);
      const respondInteraction = vi.fn(async () => ({ ok: true }));
      const { tui, backend } = await mountApp(snap, columns, rows, {
        respondInteraction,
        getTranscript: async (id) => (id === "s-atlas" ? permissionTranscript(id) : plainTranscript(id)),
      });
      await keys(tui, "\x1b[C"); // → conversation, composer focused (TYPING)
      expect(tui.lastFrame()).toContain("Allow once");
      expect(frameLines(tui, rows)[rows - 1]).toContain("TYPING");
      await sleep(APPROVAL_ARM_MS + 60);
      for (const k of ["1", "y", "a", "n"]) await keys(tui, k);
      expect(respondInteraction).not.toHaveBeenCalled();
      expect(backend.sendInput).not.toHaveBeenCalled();
      const frame = tui.lastFrame();
      expect(frame).toContain("1yan");
      expect(frame).toContain("Allow once"); // the card is still pending
      await tui.unmount();
    });
  }
});
