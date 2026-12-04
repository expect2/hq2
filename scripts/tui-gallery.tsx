/**
 * Frame gallery for human review of the hq2 TUI.
 *
 *   bun run scripts/tui-gallery.tsx <outDir> [--sizes 120x32,80x24]
 *
 * Mounts `Hq2App` against a self-contained DEMO backend (fictional teams, jazz callsigns, no real
 * handles / scopes / boards) in OpenTUI's headless test renderer, drives each scene with
 * keystrokes, and writes per scene and size:
 *   - `<scene>-<size>.txt`  plain-text frame
 *   - `<scene>-<size>.html` standalone styled frame (one span per captured span)
 * plus an `index.html` linking everything.
 *
 * Never touches the real hq2 home: `HQ2_HOME` points at a temp dir for the run, `HQ2_THEME` /
 * `HQ2_MOUSE` / `HQ2_REDUCED_MOTION` are cleared, and the global theme is restored afterwards.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------------------------------------
// Isolate global state BEFORE importing the app (prefs / logs resolve the hq2 home lazily, but be
// strict anyway).
// ---------------------------------------------------------------------------------------------
const savedEnv = {
  HQ2_HOME: process.env.HQ2_HOME,
  HQ2_THEME: process.env.HQ2_THEME,
  HQ2_MOUSE: process.env.HQ2_MOUSE,
  HQ2_REDUCED_MOTION: process.env.HQ2_REDUCED_MOTION,
};
const tempHome = mkdtempSync(join(tmpdir(), "hq2-gallery-home-"));
process.env.HQ2_HOME = tempHome;
delete process.env.HQ2_THEME;
delete process.env.HQ2_MOUSE;
delete process.env.HQ2_REDUCED_MOTION;

const { TextAttributes } = await import("@opentui/core");
const { createTestRenderer } = await import("@opentui/core/testing");
const { Hq2App } = await import("../src/tui/App.js");
const { mount } = await import("../src/tui/session.js");
const { applyTheme, getActiveThemeName, T } = await import("../src/tui/tokens.js");
const { isReducedMotion, setReducedMotion } = await import("../src/tui/animations.js");

import type { RGBA } from "@opentui/core";
import type {
  AgentSession,
  AssistantStateSnapshot,
  BoardThread,
  BoardThreadSummary,
  ConversationItem,
  DaemonSnapshot,
  SessionTranscriptSnapshot,
  Team,
} from "../src/shared/protocol.js";
import type { Hq2TuiBackend } from "../src/tui/App.js";

// ---------------------------------------------------------------------------------------------
// Demo fleet
// ---------------------------------------------------------------------------------------------

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const inMin = (min: number) => new Date(NOW + min * 60_000).toISOString();

function team(id: string, name: string, over: Partial<Team> = {}): Team {
  return { id, name, boardChannel: `hq/${name}`, createdAt: ago(900), ...over } as Team;
}

function session(id: string, name: string, over: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    settings: {},
    model: "claude-opus-5-5",
    cwd: "/work/ledger",
    branch: "main",
    tmuxSession: `hq2-${id}`,
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: ago(900),
    lastActivityAt: ago(20),
    ...over,
  } as AgentSession;
}

const BILLING = team("t-billing", "billing-v2", {
  templateName: "jam",
  task: "Ship metered billing v2 with hourly usage rollups",
  context: "Use the v2 invoices API.\nNever touch production keys.\nKeep PRs small and reviewed.",
});
const SYNC = team("t-sync", "sync-protocol", {
  templateName: "red-team",
  task: "Harden the offline sync protocol against clock skew",
});

function fleetSessions(): AgentSession[] {
  return [
    session("s-parker", "Parker", {
      teamId: BILLING.id,
      role: "lead",
      status: "working",
      statusDetail: "Edit src/billing/rollup.ts",
      branch: "billing-v2/parker",
      lastActivityAt: ago(1),
    }),
    session("s-monk", "Monk", {
      teamId: BILLING.id,
      role: "builder",
      status: "working",
      statusDetail: "Bash · bun test billing",
      branch: "billing-v2/monk",
      lastActivityAt: ago(2),
    }),
    session("s-miles", "Miles", {
      teamId: BILLING.id,
      role: "driver",
      harness: "codex",
      model: "gpt-6.2",
      status: "waiting_for_input",
      statusDetail: "Bash · git push -u origin billing-v2/miles",
      branch: "billing-v2/miles",
      lastActivityAt: ago(4),
    }),
    session("s-evans", "Evans", {
      teamId: BILLING.id,
      role: "evaluator",
      status: "completed",
      statusDetail: "Reviewed rollup PR — 2 nits",
      lastActivityAt: ago(14),
    }),
    session("s-coltrane", "Coltrane", {
      teamId: BILLING.id,
      role: "breaker",
      status: "quota_limited",
      statusDetail: "resets in 1h 30m",
      quotaLimitedUntil: inMin(90),
      lastActivityAt: ago(35),
    }),
    session("s-mingus", "Mingus", {
      teamId: SYNC.id,
      role: "lead",
      host: "mini",
      harness: "codex",
      model: "gpt-6.2",
      cwd: "/srv/sync",
      status: "working",
      statusDetail: "Read docs/protocol.md",
      lastActivityAt: ago(3),
    }),
    session("s-blakey", "Blakey", {
      teamId: SYNC.id,
      role: "breaker",
      host: "mini",
      cwd: "/srv/sync",
      status: "completed",
      statusDetail: "Found a skew bug in merge()",
      lastActivityAt: ago(48),
    }),
    session("s-davis", "Davis", {
      status: "stopped",
      desiredState: "stopped",
      cwd: "/work/site",
      lastActivityAt: ago(3 * 24 * 60),
    }),
  ];
}

function snapshotOf(sessions: AgentSession[], teams: Team[], extra: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    daemonPid: 4242,
    hostAlias: "local",
    sessions,
    teams,
    hosts: [
      { alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] },
      { alias: "mini", target: "dev@mini.lan", status: "connected", rttMs: 11, harnesses: [] },
    ],
    harnesses: [
      { id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" },
      { id: "codex", name: "Codex CLI", available: true, binary: "codex", source: "builtin" },
    ],
    harnessQuotas: {
      "local:claude:opus": {
        host: "local",
        harness: "claude",
        bucket: "opus",
        state: "exhausted",
        utilizationPct: 100,
        resetsAt: inMin(90),
        detectedAt: ago(35),
      },
    },
    boardConfigured: true,
    boardStatus: "demo-board",
    pluginViews: [],
    plugins: [],
    ...extra,
  } as DaemonSnapshot;
}

const fleetSnapshot = () => snapshotOf(fleetSessions(), [BILLING, SYNC]);

const ASSISTANT_SESSION = session("s-assistant", "assistant", { kind: "assistant", status: "completed" } as Partial<AgentSession>);

function assistantSnapshot(): DaemonSnapshot {
  const assistant: AssistantStateSnapshot = {
    config: { harness: "claude", enabled: true },
    bugReportRepo: "example-org/hq2",
    session: ASSISTANT_SESSION,
    pendingBugReportRequest: {
      id: "bug-7",
      repo: "example-org/hq2",
      title: "Board poller stalls after laptop sleep",
      body: "## Summary\nThe Board feed stops refreshing after the machine wakes from sleep.",
      filePath: "/tmp/hq2-bug-7.md",
      labels: ["bug", "board"],
      requestedAt: ago(1),
    },
  } as AssistantStateSnapshot;
  return snapshotOf(fleetSessions(), [BILLING, SYNC], { assistant });
}

// --- transcripts ------------------------------------------------------------------------------

function parkerTranscript(): SessionTranscriptSnapshot {
  const items: ConversationItem[] = [
    {
      id: "u1",
      kind: "user",
      text: "Rollups double-count usage that lands exactly on the hour boundary. Can you fix `bucketFor()`?",
      source: { kind: "peer", label: "Monk" },
      timestamp: ago(9),
    },
    {
      id: "th1",
      kind: "thinking",
      text: "The bucket key is computed with an inclusive upper bound, so 10:00:00 lands in both the 09:00 and 10:00 buckets.",
      durationMs: 4200,
    },
    {
      id: "t1",
      kind: "tool",
      name: "Read",
      category: "read",
      target: "src/billing/rollup.ts",
      status: "ok",
      outputLines: [],
      totalOutputLines: 212,
      durationMs: 40,
    },
    {
      id: "t2",
      kind: "tool",
      name: "Edit",
      category: "edit",
      target: "src/billing/rollup.ts",
      status: "ok",
      outputLines: [],
      totalOutputLines: 0,
      diff: {
        added: 2,
        removed: 1,
        lines: [
          { kind: "ctx", text: "export function bucketFor(ts: number): number {" },
          { kind: "del", text: "  return Math.floor(ts / HOUR) * HOUR + (ts % HOUR === 0 ? HOUR : 0);" },
          { kind: "add", text: "  // Half-open buckets: [start, start + HOUR)" },
          { kind: "add", text: "  return Math.floor(ts / HOUR) * HOUR;" },
          { kind: "ctx", text: "}" },
        ],
      },
      durationMs: 120,
    },
    {
      id: "t3",
      kind: "tool",
      name: "Bash",
      category: "bash",
      target: "bun test billing",
      status: "ok",
      exitCode: 0,
      outputLines: [" ✓ rollup › boundary usage lands in exactly one bucket", " ✓ rollup › 24 buckets per day", " 18 pass · 0 fail"],
      totalOutputLines: 3,
      durationMs: 2300,
    },
    {
      id: "a1",
      kind: "assistant",
      text: [
        "Fixed. Buckets are now **half-open** intervals, so a reading at `10:00:00` belongs only to the 10:00 bucket.",
        "",
        "- `bucketFor()` drops the inclusive upper bound",
        "- added a boundary regression test",
        "- no schema change needed",
        "",
        "```ts",
        "const HOUR = 3_600_000;",
        "bucketFor(Date.UTC(2026, 0, 1, 10)); // → 10:00 bucket",
        "```",
        "",
        "| bucket | before | after |",
        "| ------ | ------ | ----- |",
        "| 09:00  | 61     | 60    |",
        "| 10:00  | 60     | 60    |",
      ].join("\n"),
      timestamp: ago(3),
    },
    {
      id: "u2",
      kind: "user",
      text: "Great — now backfill the last 7 days and post the diff on the Board.",
      source: { kind: "human" },
      timestamp: ago(2),
    },
    {
      id: "t4",
      kind: "tool",
      name: "Bash",
      category: "bash",
      target: "bun run scripts/backfill.ts --days 7",
      status: "running",
      outputLines: ["backfilling 2026-11-27 … 168 buckets"],
      totalOutputLines: 1,
    },
  ];
  return {
    sessionId: "s-parker",
    items,
    queuedMessages: [],
    activeAction: "Running bun run scripts/backfill.ts --days 7",
    turnStartedAt: ago(1),
    model: "claude-opus-5-5",
    plan: {
      steps: [
        { step: "Reproduce the double count", status: "completed" },
        { step: "Fix bucketFor()", status: "completed" },
        { step: "Backfill the last 7 days", status: "in_progress" },
        { step: "Post the diff on the Board", status: "pending" },
      ],
    },
    availableCommands: [
      { name: "compact", description: "Compact the conversation context" },
      { name: "clear", description: "Start a fresh conversation" },
      { name: "cost", description: "Show token usage and cost" },
      { name: "review", description: "Review the current diff" },
    ],
    supportsInterrupt: true,
    supportsSteer: true,
  } as SessionTranscriptSnapshot;
}

function milesTranscript(): SessionTranscriptSnapshot {
  return {
    sessionId: "s-miles",
    items: [
      { id: "u1", kind: "user", text: "Open the PR for the invoice exporter.", source: { kind: "peer", label: "Parker" } },
      { id: "a1", kind: "assistant", text: "Tests pass. I need to push the branch before opening the PR." },
    ],
    queuedMessages: [],
    pendingInteraction: {
      id: "int-1",
      kind: "permission",
      toolName: "Bash",
      title: "Run command",
      detail: "git push -u origin billing-v2/miles",
      options: [
        { id: "allow", label: "Allow once", decision: "allow" },
        { id: "always", label: "Always allow", decision: "allow_always" },
        { id: "deny", label: "Deny", decision: "deny" },
      ],
      allowComment: true,
      requestedAt: ago(4),
    },
  } as SessionTranscriptSnapshot;
}

function genericTranscript(id: string): SessionTranscriptSnapshot {
  return {
    sessionId: id,
    items: [
      { id: "u1", kind: "user", text: "Status?", source: { kind: "human" } },
      { id: "a1", kind: "assistant", text: "Working through the checklist — I'll post on the Board when done." },
    ],
    queuedMessages: [],
  } as SessionTranscriptSnapshot;
}

function transcriptFor(id: string): SessionTranscriptSnapshot {
  if (id === "s-parker") return parkerTranscript();
  if (id === "s-miles") return milesTranscript();
  return genericTranscript(id);
}

function assistantTranscript(): SessionTranscriptSnapshot {
  return {
    sessionId: "s-assistant",
    items: [
      { id: "u1", kind: "user", text: "The Board feed stopped updating after my laptop slept.", source: { kind: "human" } },
      {
        id: "a1",
        kind: "assistant",
        text: "I found repeated `ETIMEDOUT` entries in the daemon log after resume. I drafted a bug report — review it below.",
      },
    ],
    queuedMessages: [],
  } as SessionTranscriptSnapshot;
}

// --- board ------------------------------------------------------------------------------------

const THREADS: BoardThreadSummary[] = [
  {
    id: "th-1",
    channel: "billing-v2",
    title: "Rollup boundary fix is in",
    preview: "Half-open buckets; regression test added. Backfill running.",
    authorLabel: "@parker",
    isHuman: false,
    labels: { status: "verified" },
    replyCount: 2,
    createdAt: ago(40),
    updatedAt: ago(6),
  },
  {
    id: "th-2",
    channel: "billing-v2",
    title: "Decision: keep usage rows for 13 months or 25?",
    preview: "Storage grows ~4 GB/month. Finance wants 25 for YoY comparisons.",
    authorLabel: "@evans",
    isHuman: false,
    labels: { status: "open", blocks: "merge" },
    replyCount: 1,
    createdAt: ago(30),
    updatedAt: ago(12),
  },
  {
    id: "th-3",
    channel: "sync-protocol",
    title: "Clock-skew repro on two devices",
    preview: "merge() trusts wall clocks; a 3 s skew reorders edits.",
    authorLabel: "@blakey",
    isHuman: false,
    labels: { team: "sync-protocol" },
    replyCount: 0,
    createdAt: ago(50),
    updatedAt: ago(48),
  },
  {
    id: "th-4",
    channel: "general",
    title: "Reminder: freeze on Friday",
    preview: "Only fixes after Thursday noon.",
    authorLabel: "you",
    isHuman: true,
    labels: {},
    replyCount: 0,
    createdAt: ago(120),
    updatedAt: ago(120),
  },
];

function readThread(id: string): BoardThread | null {
  const s = THREADS.find((t) => t.id === id);
  if (!s) return null;
  if (id === "th-1") {
    return {
      root: {
        id,
        channel: s.channel,
        text: "**Rollup boundary fix is in.**\n\nBuckets are now half-open, so `10:00:00` lands in exactly one bucket.\n\n- regression test added\n- backfill of the last 7 days is running",
        createdAt: s.createdAt,
        by: { profile: "parker" },
        labels: s.labels,
      },
      replies: [
        {
          id: "r1",
          channel: s.channel,
          parentId: id,
          text: "Verified on staging:\n\n```\n09:00  60\n10:00  60\n```",
          createdAt: ago(20),
          by: { profile: "evans" },
        },
        { id: "r2", channel: s.channel, parentId: id, text: "Nice. Ship it after the backfill.", createdAt: ago(6), by: { handle: "you" } },
      ],
    } as BoardThread;
  }
  return { root: { id, channel: s.channel, text: `${s.title}\n\n${s.preview}`, createdAt: s.createdAt, by: s.isHuman ? { handle: s.authorLabel } : { profile: s.authorLabel.replace("@", "") } }, replies: [] } as BoardThread;
}

// --- backend ----------------------------------------------------------------------------------

function demoBackend(snapshot: DaemonSnapshot): Hq2TuiBackend {
  const noop = async () => {};
  return {
    getSnapshot: async () => snapshot,
    subscribe: () => () => {},
    capturePane: async () => "",
    getTranscript: async (id) => transcriptFor(id),
    getAssistantTranscript: async () => assistantTranscript(),
    sendInput: noop,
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
    listBoardChannels: async () => ["general", "billing-v2", "sync-protocol"],
    listBoardThreads: async (channel?: string) => (channel ? THREADS.filter((t) => t.channel === channel) : THREADS),
    readBoardThread: async (id) => readThread(id),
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
  };
}

// ---------------------------------------------------------------------------------------------
// Headless rendering
// ---------------------------------------------------------------------------------------------

interface Io {
  keys(bytes: string): Promise<void>;
  wait(ms: number): Promise<void>;
}

interface Scene {
  name: string;
  title: string;
  snapshot: () => DaemonSnapshot;
  theme?: string;
  steps?: (io: Io) => Promise<void>;
}

const ESC = "\x1b";
const RIGHT = "\x1b[C";
const ENTER = "\r";

/** Jump to an agent / team through the command palette (`:` in KEYS mode). */
const jump = async (io: Io, query: string) => {
  await io.keys(":");
  await io.keys(query);
  await io.wait(30);
  await io.keys(ENTER);
};

const SCENES: Scene[] = [
  { name: "agents-list", title: "Agents list (rich fleet, needs-you agent selected)", snapshot: fleetSnapshot },
  {
    name: "agent-preview",
    title: "Agent preview with a realistic transcript",
    snapshot: fleetSnapshot,
    steps: async (io) => jump(io, "Parker"),
  },
  {
    name: "composer-autocomplete",
    title: "Composer focused (TYPING) with / autocomplete",
    snapshot: fleetSnapshot,
    steps: async (io) => {
      await jump(io, "Parker");
      await io.keys(RIGHT);
      await io.keys("/");
    },
  },
  {
    name: "team-overview",
    title: "Team overview",
    snapshot: fleetSnapshot,
    steps: async (io) => jump(io, "billing-v2"),
  },
  {
    name: "full-screen-session",
    title: "Full-screen session",
    snapshot: fleetSnapshot,
    steps: async (io) => {
      await jump(io, "Parker");
      await io.keys(ENTER);
      await io.keys(ESC); // READER
      await io.keys("g"); // top of the transcript: peer turn, thinking, Read / Edit diff, Bash
    },
  },
  {
    name: "board-feed",
    title: "Board feed (All activity, open decision)",
    snapshot: fleetSnapshot,
    steps: async (io) => {
      await io.keys("b");
      await io.wait(60);
      await io.keys(ESC);
    },
  },
  {
    name: "board-thread",
    title: "Board thread drawer with Markdown replies",
    snapshot: fleetSnapshot,
    steps: async (io) => {
      await io.keys("b");
      await io.wait(60);
      await io.keys(ESC);
      // Newest (the open decision) is selected; one up is the fix announcement with replies.
      await io.keys("k");
      await io.keys(ENTER);
      await io.wait(80);
    },
  },
  {
    name: "assistant-bug-report",
    title: "Assistant with a pending bug-report card",
    snapshot: assistantSnapshot,
    steps: async (io) => {
      await io.keys("s");
      await io.wait(60);
    },
  },
  { name: "help", title: "Help overlay", snapshot: fleetSnapshot, steps: async (io) => io.keys("?") },
  {
    name: "settings-appearance",
    title: "Settings → Appearance",
    snapshot: fleetSnapshot,
    steps: async (io) => jump(io, "Settings: Appearance"),
  },
  {
    name: "command-palette",
    title: "Command palette with a query",
    snapshot: fleetSnapshot,
    steps: async (io) => {
      await io.keys(":");
      await io.keys("board");
    },
  },
  {
    name: "delete-confirm",
    title: "Delete confirm dialog",
    snapshot: fleetSnapshot,
    steps: async (io) => {
      await jump(io, "Davis");
      await io.keys("d");
    },
  },
  {
    name: "toast",
    title: "Toast over the agent preview (d on a running agent)",
    snapshot: fleetSnapshot,
    steps: async (io) => {
      await jump(io, "Parker");
      await io.keys("d");
    },
  },
  {
    name: "welcome",
    title: "Welcome (empty fleet)",
    snapshot: () => snapshotOf([], [], { boardConfigured: false, boardStatus: undefined }),
  },
  { name: "theme-obsidian", title: "Agents list · obsidian theme", snapshot: fleetSnapshot, theme: "obsidian" },
  { name: "theme-high-contrast", title: "Agents list · high-contrast theme", snapshot: fleetSnapshot, theme: "high-contrast" },
  { name: "theme-soft", title: "Agents list · soft theme", snapshot: fleetSnapshot, theme: "soft" },
];

interface Captured {
  text: string;
  lines: { text: string; fg: RGBA; bg: RGBA; attributes: number }[][];
  ground: string;
}

const hexOf = (c: RGBA, fallback: string): string => {
  const [r, g, b, a] = c.toInts();
  if (a === 0) return fallback;
  return `#${[r, g, b].map((v) => v!.toString(16).padStart(2, "0")).join("")}`;
};

async function renderScene(scene: Scene, columns: number, rows: number): Promise<Captured> {
  applyTheme(scene.theme ?? "obsidian");
  const setup = await createTestRenderer({ width: columns, height: rows, exitOnCtrlC: false });
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 15));
      if (!setup.renderer.isDestroyed) await setup.flush();
    }
  };
  const snapshot = scene.snapshot();
  const backend = demoBackend(snapshot);
  const mounted = await mount(<Hq2App backend={backend} cwd="/work/ledger" initialSnapshot={snapshot} captureIntervalMs={60_000} />, {
    renderer: async () => setup.renderer,
  });
  await settle();
  const io: Io = {
    async keys(bytes) {
      setup.renderer.stdin.emit("data", Buffer.from(bytes));
      const parser = (setup.renderer as unknown as { stdinParser?: { deadlineNs: bigint | null; flushTimeout(n: number): void } | null; drainStdinParser(): void });
      if (parser.stdinParser && parser.stdinParser.deadlineNs !== null) {
        parser.stdinParser.flushTimeout(Number(parser.stdinParser.deadlineNs) / 1e6);
        parser.drainStdinParser();
      }
      await settle();
    },
    async wait(ms) {
      await new Promise((r) => setTimeout(r, ms));
      await settle();
    },
  };
  await io.wait(40);
  await scene.steps?.(io);
  await io.wait(40);
  const text = setup
    .captureCharFrame()
    .split("\n")
    .map((r) => r.trimEnd())
    .join("\n")
    .replace(/\n+$/, "");
  const spans = setup.captureSpans().lines.map((line) =>
    line.spans.map((s) => ({ text: s.text, fg: s.fg, bg: s.bg, attributes: s.attributes })),
  );
  const ground = T.paper;
  mounted.unmount();
  await mounted.waitUntilExit();
  if (!setup.renderer.isDestroyed) setup.renderer.destroy();
  return { text, lines: spans, ground };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const FONT_STACK = `"JetBrains Mono", "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace`;

function toHtml(title: string, cap: Captured): string {
  const ink = T.ink;
  const body = cap.lines
    .map((line) =>
      line
        .map((s) => {
          const fg = hexOf(s.fg, ink);
          const bg = hexOf(s.bg, cap.ground);
          const bold = (s.attributes & TextAttributes.BOLD) !== 0;
          const style = `color:${fg};background:${bg};font-weight:${bold ? 700 : 400}`;
          return `<span style="${style}">${esc(s.text)}</span>`;
        })
        .join(""),
    )
    .join("\n");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{margin:0;padding:24px;background:${cap.ground};color:${ink};font-family:${FONT_STACK}}
h1{font-size:13px;font-weight:400;color:${T.muted};margin:0 0 12px}
pre{margin:0;font-family:${FONT_STACK};font-size:13px;line-height:1.25;display:inline-block;outline:1px solid ${T.border}}
a{color:${T.focus}}</style></head>
<body><h1><a href="index.html">index</a> · ${esc(title)}</h1><pre>${body}</pre></body></html>
`;
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

function parseArgs(argv: string[]): { outDir: string; sizes: Array<[number, number]> } {
  let outDir: string | undefined;
  let sizes = "120x32,80x24";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--sizes") sizes = argv[++i] ?? sizes;
    else if (a.startsWith("--sizes=")) sizes = a.slice("--sizes=".length);
    else if (!outDir) outDir = a;
  }
  if (!outDir) {
    console.error("usage: bun run scripts/tui-gallery.tsx <outDir> [--sizes 120x32,80x24]");
    process.exit(2);
  }
  const parsed = sizes.split(",").map((s) => {
    const m = /^(\d+)x(\d+)$/.exec(s.trim());
    if (!m) throw new Error(`bad size "${s}" (expected COLSxROWS)`);
    return [Number(m[1]), Number(m[2])] as [number, number];
  });
  return { outDir: resolve(outDir), sizes: parsed };
}

async function main() {
  const { outDir, sizes } = parseArgs(process.argv.slice(2));
  mkdirSync(outDir, { recursive: true });
  const prevTheme = getActiveThemeName();
  const prevMotion = isReducedMotion();
  // Deterministic frames: no shimmer offsets between runs.
  setReducedMotion(false);
  const index: string[] = [];
  try {
    for (const scene of SCENES) {
      const links: string[] = [];
      for (const [c, r] of sizes) {
        const size = `${c}x${r}`;
        const cap = await renderScene(scene, c, r);
        const base = `${scene.name}-${size}`;
        writeFileSync(join(outDir, `${base}.txt`), `${cap.text}\n`);
        writeFileSync(join(outDir, `${base}.html`), toHtml(`${scene.title} · ${size}`, cap));
        links.push(`<a href="${base}.html">${size}</a> <a class="t" href="${base}.txt">txt</a>`);
        process.stdout.write(`  ${base}\n`);
      }
      index.push(`<li><b>${esc(scene.title)}</b> — <code>${scene.name}</code> · ${links.join(" · ")}</li>`);
    }
  } finally {
    applyTheme(prevTheme);
    setReducedMotion(prevMotion);
  }
  writeFileSync(
    join(outDir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><title>hq2 TUI gallery</title>
<style>body{background:${T.paper};color:${T.ink};font-family:${FONT_STACK};padding:24px;font-size:14px;line-height:1.8}
a{color:${T.focus}}a.t{color:${T.muted}}code{color:${T.dim}}</style></head>
<body><h1 style="font-size:16px">hq2 TUI gallery</h1><p style="color:${T.muted}">Generated ${new Date().toISOString()} · demo data only</p><ul>${index.join("\n")}</ul></body></html>
`,
  );
  console.log(`gallery written to ${outDir}`);
}

try {
  await main();
} finally {
  rmSync(tempHome, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
process.exit(0);
