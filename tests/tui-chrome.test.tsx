import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  AssistantStateSnapshot,
  DaemonEvent,
  DaemonSnapshot,
  PluginViewRegistration,
} from "../src/shared/protocol.js";
import { Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import { AppFooter } from "../src/tui/shell/AppFooter.js";
import { AppHeader, buildHeaderTabs, layoutHeader, tabCellText } from "../src/tui/shell/AppHeader.js";
import {
  buildFooterHints,
  type FooterHintContext,
  footerGlobalHints,
  footerMode,
} from "../src/tui/shell/hints.js";
import type { ActiveTab } from "../src/tui/shell/types.js";
import { displayWidth } from "../src/tui/text-wrap.js";
import { renderTui } from "./helpers/tui.js";

const WIDTHS = [60, 80, 100, 120, 200] as const;

const PLUGIN_VIEWS: PluginViewRegistration[] = [
  { pluginId: "notify", viewId: "main", title: "Notifications", shortcut: "u" },
  { pluginId: "stats", viewId: "main", title: "Fleet Stats" },
] as PluginViewRegistration[];

/** Non-empty rows of a rendered frame. */
const nonEmptyRows = (frame: string) => frame.split("\n").filter((r) => r.trim().length > 0);

/**
 * Asserts `parts` appear left-to-right in `row`, each starting after the previous one ended and
 * separated by at least one space (i.e. no two segments touch or overlap).
 */
function expectInOrder(row: string, parts: string[]) {
  let from = 0;
  for (const [i, p] of parts.entries()) {
    const idx = row.indexOf(p, from);
    expect(idx, `"${p}" missing after col ${from} in ${JSON.stringify(row)}`).toBeGreaterThanOrEqual(0);
    if (i > 0) expect(row[idx - 1], `"${p}" touches the previous segment in ${JSON.stringify(row)}`).toBe(" ");
    from = idx + p.length;
  }
}

describe("AppHeader (1-row)", () => {
  const cases: { name: string; plugins: PluginViewRegistration[] }[] = [
    { name: "3 tabs", plugins: [] },
    { name: "3 tabs + 2 plugin views", plugins: PLUGIN_VIEWS },
  ];
  for (const { name, plugins } of cases) {
    for (const width of WIDTHS) {
      for (const attention of [0, 2, 12]) {
        for (const boardOk of [true, false]) {
          it(`${name} · ${width} cols · attention ${attention} · board ${boardOk ? "ok" : "setup"}`, async () => {
            const activeTab: ActiveTab = plugins.length
              ? { pluginId: "notify", viewId: "main", title: "Notifications" }
              : "agents";
            const tui = await renderTui(
              <AppHeader
                columns={width}
                activeTab={activeTab}
                pluginViews={plugins}
                assistant={undefined}
                boardConfigured={boardOk}
                boardAuth={undefined}
                sessionCount={6}
                hostCount={2}
                waitingCount={attention}
                assistantNeedsYou={false}
                spinnerFrame={0}
              />,
              { columns: width, rows: 4 },
            );
            const rows = nonEmptyRows(tui.lastFrame());
            expect(rows).toHaveLength(1);
            const row = rows[0]!;
            expect(displayWidth(row)).toBeLessThanOrEqual(width);
            expect(row.startsWith(" hq2")).toBe(true);
            expect(row).not.toMatch(/\[[a-zA-Z?]\]/);

            const layout = layoutHeader(
              {
                tabs: buildHeaderTabs(plugins, undefined, 0),
                activeId: plugins.length ? "plugin:notify:main" : "agents",
                waitingCount: attention,
                boardNeedsSetup: !boardOk,
                sessionCount: 6,
                hostCount: 2,
              },
              width,
            );
            expect(layout.tabs).toHaveLength(3 + plugins.length);
            const parts = ["hq2"];
            for (const cell of layout.tabs) {
              // Every tab keeps a non-empty label (not just its key letter).
              expect(cell.label.length).toBeGreaterThan(0);
              parts.push(tabCellText(cell));
            }
            for (const seg of layout.segments) parts.push(seg.key ? `${seg.text}  ${seg.key}` : seg.text);
            expectInOrder(row, parts);
            expect(row).toContain("Agents");
            expect(row).toContain("Board");
            expect(row).toMatch(/Assistant|Asst/);

            if (attention > 0) {
              expect(row).toContain(`▲ ${attention}`);
              expect(row).toContain("^]");
            } else {
              expect(row).not.toContain("▲");
            }
            if (width >= 100) {
              expect(row).toContain("a Agents");
              expect(row).toContain("b Board");
              if (!boardOk) expect(row).toContain("board setup  B");
            }
            if (width >= 120 && plugins.length === 0) expect(row).toContain("6 agents · 2 hosts");
            await tui.unmount();
          });
        }
      }
    }
  }

  it("omits the host count for a single host, shows nothing for a healthy board, no settings/help hints", () => {
    const layout = layoutHeader(
      {
        tabs: buildHeaderTabs([], undefined, 0),
        activeId: "agents",
        waitingCount: 0,
        boardNeedsSetup: false,
        sessionCount: 1,
        hostCount: 1,
      },
      200,
    );
    expect(layout.segments.map((s) => s.text)).toEqual(["1 agent"]);
  });

  it("shortens the attention chip (never drops it) and abbreviates Assistant when tight", () => {
    const layout = layoutHeader(
      {
        tabs: buildHeaderTabs(PLUGIN_VIEWS, undefined, 0),
        activeId: "agents",
        waitingCount: 12,
        boardNeedsSetup: true,
        sessionCount: 6,
        hostCount: 2,
      },
      60,
    );
    expect(layout.segments).toEqual([{ kind: "attention", text: "▲ 12", key: "^]" }]);
    expect(layout.tabs.every((t) => t.label.length > 0)).toBe(true);
    expect(layout.tabs.map((t) => t.label).slice(0, 3)).toEqual(["Agents", "Board", "Asst"]);
  });

  it("uses a neutral focus marker for every active tab (plugin tabs too) and badges the Assistant", async () => {
    const assistant = {
      config: { harness: "claude", enabled: true },
      pendingCodeEditRequest: { id: "r", reason: "x", requestedAt: new Date().toISOString(), sourceRepoPath: "/r" },
    } as unknown as AssistantStateSnapshot;
    const tui = await renderTui(
      <AppHeader
        columns={120}
        activeTab={{ pluginId: "notify", viewId: "main", title: "Notifications" }}
        pluginViews={PLUGIN_VIEWS}
        assistant={assistant}
        boardConfigured
        boardAuth={undefined}
        sessionCount={2}
        hostCount={1}
        waitingCount={1}
        assistantNeedsYou
        spinnerFrame={0}
      />,
      { columns: 120, rows: 3 },
    );
    const spans = tui.spans()[0]!;
    const marker = spans.find((s) => s.text.includes("▸"));
    expect(marker?.fg).not.toBe("danger");
    expect(marker?.fg).not.toBe("warn");
    expect(tui.lastFrame()).toContain("s Assistant ▲");
    expect(tui.lastFrame()).toContain("u Notifications");
    await tui.unmount();
  });
});

const CONTEXTS: { name: string; ctx: FooterHintContext; pill: string }[] = [
  {
    name: "agent list",
    pill: "KEYS",
    ctx: {
      tab: "agents",
      composerFocused: false,
      agents: { focus: "list", fullScreen: false, readerActive: false, selected: "agent", sessionStatus: "completed" },
    },
  },
  {
    name: "team row",
    pill: "KEYS",
    ctx: { tab: "agents", composerFocused: false, agents: { focus: "list", fullScreen: false, readerActive: false, selected: "team" } },
  },
  {
    name: "agent composer (busy, card pending)",
    pill: "TYPING",
    ctx: {
      tab: "agents",
      composerFocused: true,
      cardPending: true,
      agents: {
        focus: "conversation",
        fullScreen: false,
        readerActive: false,
        selected: "agent",
        sessionStatus: "working",
        runtimeMode: "protocol",
        queuedCount: 2,
      },
    },
  },
  {
    name: "conversation reader",
    pill: "READER",
    ctx: { tab: "agents", composerFocused: false, agents: { focus: "conversation", fullScreen: false, readerActive: true, selected: "agent" } },
  },
  {
    name: "board feed",
    pill: "KEYS",
    ctx: { tab: "board", composerFocused: false, board: { focus: "messages", threadOpen: false, composerMode: "board-post" } },
  },
  {
    name: "board composer",
    pill: "TYPING",
    ctx: { tab: "board", composerFocused: true, board: { focus: "messages", threadOpen: false, composerMode: "board-post" } },
  },
  {
    name: "board thread reader",
    pill: "READER",
    ctx: { tab: "board", composerFocused: false, board: { focus: "thread", threadOpen: true, composerMode: "board-reply" } },
  },
  {
    name: "board not configured",
    pill: "KEYS",
    ctx: {
      tab: "board",
      composerFocused: false,
      board: { focus: "messages", threadOpen: false, composerMode: "none", notConfigured: true, canLogin: true },
    },
  },
  {
    name: "assistant composer",
    pill: "TYPING",
    ctx: { tab: "assistant", composerFocused: true, assistant: { configured: true } },
  },
  {
    name: "move mode",
    pill: "MOVE",
    ctx: {
      tab: "agents",
      composerFocused: false,
      agents: { focus: "list", fullScreen: false, readerActive: false, selected: "agent" },
      moveMode: { restart: true },
    },
  },
  { name: "plugin view", pill: "KEYS", ctx: { tab: "plugin", composerFocused: false } },
];

describe("AppFooter (1-row)", () => {
  for (const { name, ctx, pill } of CONTEXTS) {
    for (const width of WIDTHS) {
      it(`${name} · ${width} cols`, async () => {
        const tui = await renderTui(
          <AppFooter
            columns={width}
            context={ctx}
            pendingAttachLabel={null}
            moveTargetLabel={ctx.moveMode ? "team platform" : null}
            spinnerFrame={0}
          />,
          { columns: width, rows: 3 },
        );
        const rows = nonEmptyRows(tui.lastFrame());
        expect(rows).toHaveLength(1);
        const row = rows[0]!;
        expect(displayWidth(row)).toBeLessThanOrEqual(width);
        expect(row.startsWith(`  ${pill} `), row).toBe(true);
        expect(row).not.toMatch(/[[\]]/);
        expect(row).toContain("^O commands");
        expect(row.trimEnd().endsWith(footerMode(ctx) === "TYPING" ? "^O commands" : "help")).toBe(true);
        // The top-priority contextual hint always survives.
        const top = [...buildFooterHints(ctx)].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0]!;
        expect(row).toContain(`${top.key} ${top.label}`);
        await tui.unmount();
      });
    }
  }

  it("shows the pending attach-after-turn special state with esc cancel", async () => {
    const tui = await renderTui(
      <AppFooter
        columns={100}
        context={CONTEXTS[0]!.ctx}
        pendingAttachLabel="Atlas"
        moveTargetLabel={null}
        spinnerFrame={0}
      />,
      { columns: 100, rows: 3 },
    );
    const row = nonEmptyRows(tui.lastFrame())[0]!;
    expect(row).toContain("waiting for “Atlas” to finish its turn");
    expect(row).toContain("esc cancel");
    expect(row).toContain("^O commands");
    await tui.unmount();
  });

  it("move mode shows its destination summary", async () => {
    const ctx = CONTEXTS.find((c) => c.name === "move mode")!.ctx;
    const tui = await renderTui(
      <AppFooter columns={120} context={ctx} pendingAttachLabel={null} moveTargetLabel="Standalone" spinnerFrame={0} />,
      { columns: 120, rows: 3 },
    );
    const row = nonEmptyRows(tui.lastFrame())[0]!;
    expect(row).toContain("to Standalone");
    expect(row).toContain("enter confirm");
    expect(row).toContain("r restart on");
    await tui.unmount();
  });

  it("TYPING pill uses the focus tone, KEYS / READER are neutral", async () => {
    const typing = await renderTui(
      <AppFooter columns={100} context={CONTEXTS[5]!.ctx} pendingAttachLabel={null} moveTargetLabel={null} spinnerFrame={0} />,
      { columns: 100, rows: 3 },
    );
    expect(typing.spans()[0]!.find((s) => s.text.includes("TYPING"))?.bg).toBe("accent");
    await typing.unmount();
    const keys = await renderTui(
      <AppFooter columns={100} context={CONTEXTS[0]!.ctx} pendingAttachLabel={null} moveTargetLabel={null} spinnerFrame={0} />,
      { columns: 100, rows: 3 },
    );
    expect(keys.spans()[0]!.find((s) => s.text.includes("KEYS"))?.bg).toBe("dim");
    await keys.unmount();
  });
});

const keysOf = (ctx: FooterHintContext) => buildFooterHints(ctx).map((h) => `${h.key} ${h.label}`);

describe("buildFooterHints", () => {
  const agents = (over: Partial<NonNullable<FooterHintContext["agents"]>>, ctx: Partial<FooterHintContext> = {}) =>
    ({
      tab: "agents",
      composerFocused: false,
      ...ctx,
      agents: { focus: "list", fullScreen: false, readerActive: false, selected: "agent", ...over },
    }) as FooterHintContext;
  const board = (over: Partial<NonNullable<FooterHintContext["board"]>>, ctx: Partial<FooterHintContext> = {}) =>
    ({
      tab: "board",
      composerFocused: false,
      ...ctx,
      board: { focus: "messages", threadOpen: false, composerMode: "board-post", ...over },
    }) as FooterHintContext;

  it("agent list row", () => {
    const k = keysOf(agents({ sessionStatus: "working" }));
    expect(k).toEqual(
      expect.arrayContaining(["→ message", "enter full view", "t tmux", "v verbose", "n new", "m import", "M move", "x stop", "/ filter"]),
    );
    expect(k).not.toContain("r resume");
    expect(k).not.toContain("d delete");
  });

  it("stopped agent row offers resume + delete instead of stop", () => {
    const k = keysOf(agents({ sessionStatus: "stopped" }));
    expect(k).toEqual(expect.arrayContaining(["r resume", "d delete"]));
    expect(k).not.toContain("x stop");
  });

  it("active filter is editable", () => {
    expect(keysOf(agents({ filterActive: true }))).toContain("/ edit filter");
    expect(keysOf(agents({ filterMode: true }))).toEqual(["enter apply", "esc clear"]);
    expect(footerMode(agents({ filterMode: true }))).toBe("TYPING");
  });

  it("team row", () => {
    expect(keysOf(agents({ selected: "team" }))).toEqual(
      expect.arrayContaining(["p post", "+ add teammate", "c mode", "e context", "enter board"]),
    );
  });

  it("agent composer: send vs queue, steer, editor, esc reader; esc answer card first when a card is pending", () => {
    const idle = keysOf(agents({ focus: "conversation", sessionStatus: "completed", runtimeMode: "protocol" }, { composerFocused: true }));
    expect(idle).toEqual(expect.arrayContaining(["enter send", "/ commands", "@ file", "^G steer", "^E editor", "esc reader"]));
    const busy = agents(
      { focus: "conversation", sessionStatus: "working", runtimeMode: "protocol", queuedCount: 1 },
      { composerFocused: true, cardPending: true },
    );
    const k = keysOf(busy);
    expect(k[0]).toBe("esc answer card");
    expect(k).toContain("enter queue");
    expect(k).toContain("^P edit queued");
    expect(k).not.toContain("esc reader");
    expect(footerMode(busy)).toBe("TYPING");
  });

  it("narrow single-pane layout keeps `← list` in the composer", () => {
    const ctx = agents({ focus: "conversation", narrow: true }, { composerFocused: true });
    const back = buildFooterHints(ctx).find((x) => x.key === "←")!;
    expect(back.label).toBe("list");
    expect(back.priority).toBeGreaterThan(5);
  });

  it("team composer", () => {
    expect(keysOf(agents({ focus: "conversation", selected: "team" }, { composerFocused: true }))).toEqual([
      "enter post",
      "@ mention",
      "^E editor",
      "esc list",
    ]);
  });

  it("conversation reader (preview vs full screen)", () => {
    const preview = agents({ focus: "conversation", readerActive: true });
    expect(footerMode(preview)).toBe("READER");
    expect(keysOf(preview)).toEqual(
      expect.arrayContaining(["j/k scroll", "d/u half page", "/ search", "& filter", "F follow", "r reply", "o full view", "q back"]),
    );
    expect(keysOf(agents({ fullScreen: true, readerActive: true }))).not.toContain("o full view");
    expect(keysOf(agents({ readerActive: true, promptOpen: true }))).toEqual(["enter apply", "esc cancel"]);
  });

  it("move mode", () => {
    const k = keysOf(agents({}, { moveMode: { restart: false } }));
    expect(k).toEqual(expect.arrayContaining(["↑↓ target", "enter confirm", "r restart off", "esc cancel"]));
  });

  it("board feed / channels", () => {
    expect(keysOf(board({}))).toEqual(
      expect.arrayContaining(["↑↓ select", "enter thread", "← channels", "R refresh", "p post", "r reply"]),
    );
    expect(keysOf(board({ focus: "channels" }))).toEqual(expect.arrayContaining(["↑↓ channel", "enter open", "→ feed"]));
    expect(keysOf(board({}))).not.toContain("tab channel");
  });

  it("board composer (post vs reply, channel editor)", () => {
    const post = keysOf(board({}, { composerFocused: true }));
    expect(post).toEqual(
      expect.arrayContaining(["enter send", "tab channel", "^K custom channel", "@ mention", "^E editor", "esc keys"]),
    );
    const reply = keysOf(board({ composerMode: "board-reply", threadOpen: true }, { composerFocused: true }));
    expect(reply).not.toContain("tab channel");
    expect(reply).not.toContain("^K custom channel");
    expect(keysOf(board({ editingChannel: true }, { composerFocused: true }))).toEqual(["enter set channel", "esc close"]);
  });

  it("board thread reader", () => {
    const ctx = board({ focus: "thread", threadOpen: true, composerMode: "board-reply" });
    expect(footerMode(ctx)).toBe("READER");
    expect(keysOf(ctx)).toEqual(
      expect.arrayContaining(["r reply", "/ search", "& filter", "F follow", "c copy", "q/esc close"]),
    );
    expect(keysOf(board({ focus: "thread", threadOpen: true, follow: true }))).toContain("esc stop follow");
  });

  it("board not configured", () => {
    expect(keysOf(board({ notConfigured: true, composerMode: "none", canLogin: true }))).toEqual([
      "B board setup",
      "L vercel login",
    ]);
    expect(keysOf(board({ notConfigured: true, composerMode: "none" }))).toEqual(["B board setup"]);
  });

  it("assistant: setup, composer, keys, pending approvals", () => {
    expect(keysOf({ tab: "assistant", composerFocused: false, assistant: { configured: false, hasHarnesses: true } })).toEqual(
      expect.arrayContaining(["↑↓ choose", "enter enable"]),
    );
    expect(keysOf({ tab: "assistant", composerFocused: true, assistant: { configured: true } })).toEqual(
      expect.arrayContaining(["enter send", "^E editor", "esc keys"]),
    );
    const keys = keysOf({ tab: "assistant", composerFocused: false, assistant: { configured: true } });
    expect(keys).toEqual(expect.arrayContaining(["g code-edit auth", "N new session", "t tmux", "v verbose"]));
    const pendingTyping = keysOf({
      tab: "assistant",
      composerFocused: true,
      assistant: { configured: true, pendingRequest: "code-edit" },
    });
    expect(pendingTyping[0]).toBe("esc answer card");
    expect(keysOf({ tab: "assistant", composerFocused: false, assistant: { configured: true, pendingRequest: "code-edit" } })[0]).toBe(
      "esc deny",
    );
  });

  it("global pair: `?` help is dropped while typing and becomes `h help` in readers", () => {
    expect(footerGlobalHints("TYPING").map((h) => `${h.key} ${h.label}`)).toEqual(["^O commands"]);
    expect(footerGlobalHints("KEYS").map((h) => `${h.key} ${h.label}`)).toEqual(["^O commands", "? help"]);
    expect(footerGlobalHints("READER").map((h) => `${h.key} ${h.label}`)).toEqual(["^O commands", "h help"]);
  });

  it("never emits bracketed keys", () => {
    for (const { ctx } of CONTEXTS) {
      for (const h of buildFooterHints(ctx)) expect(`${h.key}${h.label}`).not.toMatch(/[[\]]/);
    }
  });
});

// ── App-level fixture ─────────────────────────────────────────────────────────

function agent(id: string, name: string, opts: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    settings: {},
    cwd: `/repo/${name}`,
    tmuxSession: `hq2-${name}`,
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-11-28T10:00:00Z",
    lastActivityAt: "2026-11-28T10:00:00Z",
    ...opts,
  } as AgentSession;
}

function makeBackend(snapshot: DaemonSnapshot): Hq2TuiBackend {
  let listeners: Array<(evt: DaemonEvent) => void> = [];
  return {
    getSnapshot: async () => snapshot,
    subscribe: (l) => {
      listeners.push(l);
      return () => {
        listeners = listeners.filter((x) => x !== l);
      };
    },
    capturePane: async () => "",
    sendInput: vi.fn(async () => {}),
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
    listBoardThreads: async () => [],
    readBoardThread: async () => null,
    replyBoardThread: async () => {},
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    invokePluginRpc: async () => ({}),
    attachSession: async () => {},
    openInIde2: async () => {},
  } as Hq2TuiBackend;
}

describe("App header with a real fixture", () => {
  const snapshot = {
    daemonPid: 1,
    hostAlias: "local",
    sessions: [
      agent("s-atlas", "Atlas", { status: "waiting_for_input", statusDetail: "Review deployment" } as Partial<AgentSession>),
      agent("s-birch", "Birch", { status: "completed" }),
    ],
    teams: [],
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "eng-board",
    boardAuth: { state: "ready", vercelCliAvailable: true, availableTeams: [] },
    pluginViews: [],
    plugins: [],
  } as unknown as DaemonSnapshot;

  for (const [columns, rows] of [
    [80, 24],
    [80, 26],
    [120, 32],
  ] as const) {
    it(`${columns}x${rows}: tabs + attention chip in a single header row`, async () => {
      const tui = await renderTui(
        <Hq2App backend={makeBackend(snapshot)} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />,
        { columns, rows },
      );
      const lines = tui.lastFrame().split("\n");
      const header = lines[0]!;
      expect(header).toContain("Agents");
      expect(header).toContain("Board");
      expect(header).toMatch(/Assistant|Asst/);
      expect(header).toContain("▲ 1");
      expect(header).toContain("^]");
      expect(header).not.toContain("board setup");
      const footer = lines[rows - 1]!;
      expect(footer).toMatch(/^  (KEYS|TYPING|READER) /);
      expect(footer).toContain("^O commands");
      expect(footer).not.toMatch(/[[\]]/);
      await tui.unmount();
    });
  }
});
