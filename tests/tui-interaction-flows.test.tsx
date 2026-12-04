/**
 * Interaction-flow regressions found in review (rendered at 80x24 / 120x32 with inert data):
 * height-bounded request cards, palette actions from a full-screen conversation, the Assistant in
 * the attention list, stale input owners across views, scroll math, and the quiet overlay footer.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  PendingInteraction,
  SessionPlanState,
  SessionTranscriptSnapshot,
} from "../src/shared/protocol.js";
import { APPROVAL_ARM_MS, Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import { resolveDisplayedRequest } from "../src/tui/shell/active-request.js";
import { getAttentionItems } from "../src/tui/shell/attention.js";
import { layoutFooter } from "../src/tui/shell/AppFooter.js";
import { footerMode, resolveKeyboardOwner, type KeyboardOwnerInput } from "../src/tui/shell/hints.js";
import { type RenderedTui, renderTui } from "./helpers/tui.js";

const ARM_WAIT_MS = APPROVAL_ARM_MS + 80;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ESC = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const PGUP = "\x1b[5~";
const CTRL_O = "\x0f";
const CTRL_RBRACKET = "\x1d";

async function keys(tui: RenderedTui, ...seq: string[]) {
  for (const s of seq) {
    tui.stdin.write(s);
    await tui.settle();
  }
}

/** Runs a palette command by typing its title. */
async function palette(tui: RenderedTui, query: string) {
  await keys(tui, CTRL_O);
  for (const ch of query) await keys(tui, ch);
  await sleep(20);
  await keys(tui, "\r");
}

function frameLines(tui: RenderedTui, rows: number): string[] {
  const lines = tui.lastFrame().split("\n");
  while (lines.length < rows) lines.push("");
  return lines;
}

const footerOf = (tui: RenderedTui, rows: number) => frameLines(tui, rows)[rows - 1]!;

function agent(id: string, name: string, opts: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    settings: {},
    cwd: `/repo/${name}`,
    tmuxSession: `hq2-${name}`,
    runtimeMode: "protocol",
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

function baseSnapshot(sessions: AgentSession[], extra: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions,
    teams: [],
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "eng-board",
    pluginViews: [],
    plugins: [],
    ...extra,
  } as DaemonSnapshot;
}

function makeBackend(
  snapshot: DaemonSnapshot,
  overrides: Partial<Hq2TuiBackend> = {},
): Hq2TuiBackend & { emit(evt: DaemonEvent): void } {
  let listeners: Array<(evt: DaemonEvent) => void> = [];
  return {
    getSnapshot: async () => snapshot,
    subscribe: (l) => {
      listeners.push(l);
      return () => {
        listeners = listeners.filter((x) => x !== l);
      };
    },
    emit(evt: DaemonEvent) {
      for (const l of listeners) l(evt);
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
    ...overrides,
  };
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 13-line detail + 10 short options: digits only reach 1–9. */
const bigQuestion = (): PendingInteraction => ({
  id: "q-big",
  kind: "question",
  title: "Pick the rollout region",
  detail: Array.from({ length: 13 }, (_, i) => `DETAIL-${pad2(i + 1)} context for the decision`).join("\n"),
  options: Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, label: `Opt-${pad2(i + 1)}` })),
  requestedAt: "2026-11-28T10:00:00Z",
});

const sixStepPlan: SessionPlanState = {
  explanation: "Roll out the billing change",
  steps: Array.from({ length: 6 }, (_, i) => ({
    step: `STEP-${i + 1} do the thing`,
    status: i < 2 ? ("completed" as const) : i === 2 ? ("in_progress" as const) : ("pending" as const),
  })),
};

const transcriptOf = (
  sessionId: string,
  count: number,
  extra: Partial<SessionTranscriptSnapshot> = {},
): SessionTranscriptSnapshot => ({
  sessionId,
  items: Array.from({ length: count }, (_, i) => ({ id: `a-${i}`, kind: "assistant" as const, text: `T-LINE ${i + 1}` })),
  queuedMessages: [],
  ...extra,
});

// ─── Finding 1: height-bounded request cards (combined scene) ──────────────────────────────────

type Surface = "preview" | "full-screen" | "assistant";

async function mountScene(surface: Surface, columns: number, rows: number) {
  const respondInteraction = vi.fn(async () => ({ ok: true }));
  const transcript = transcriptOf("s-1", 40, { plan: sixStepPlan, pendingInteraction: bigQuestion() });
  const atlas = agent("s-1", "atlas", { status: "waiting_for_input" });
  const assistantSession = agent("asst-1", "assistant", { kind: "assistant", status: "waiting_for_input" } as Partial<AgentSession>);
  const snap =
    surface === "assistant"
      ? baseSnapshot([], {
          assistant: {
            config: { harness: "claude", enabled: true },
            bugReportRepo: "owner/repo",
            session: assistantSession,
          },
        } as Partial<DaemonSnapshot>)
      : baseSnapshot([atlas]);
  const backend = makeBackend(snap, {
    respondInteraction,
    getTranscript: async (id) => ({ ...transcript, sessionId: id }),
    getAssistantTranscript: async () => ({ ...transcript, sessionId: "asst-1" }),
  });
  const tui = await renderTui(
    <Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
    { columns, rows },
  );
  await tui.settle();
  // Land in keys / reader mode on the surface (the composer would own `↑` / `↓` / Enter).
  if (surface === "preview") await keys(tui, RIGHT, ESC);
  else if (surface === "full-screen") await keys(tui, "\r", ESC);
  else await keys(tui, "s", ESC);
  return { tui, respondInteraction };
}

function expectBoundedScene(lines: string[], rows: number, surface: Surface, label: string) {
  // Footer is the last row; the composer's bottom border sits right above it (nothing below the
  // footer, the composer frame complete).
  expect(lines[rows - 1], `${label}: footer`).toMatch(/^\s{1,2}(READER|KEYS)\s/);
  expect(lines[rows - 2], `${label}: composer bottom border`).toMatch(/╰─+╯\s*$/);
  const title = surface === "assistant" ? "hq2 Assistant" : "atlas";
  expect(
    lines.some((l) => l.includes("╭") && /(Message|Queue →) /.test(l) && l.includes(title)),
    `${label}: composer title row`,
  ).toBe(true);
  // At least three transcript viewport rows stay visible above the plan strip / card (items are
  // separated by spacer rows, so ≥ 2 of them carry text).
  const hairline = lines.findIndex((l, i) => i > 0 && /─{20,}\s*$/.test(l) && !l.includes("╭") && !l.includes("╰"));
  const planIdx = lines.findIndex((l) => l.includes("Plan 2/6"));
  expect(hairline, `${label}: header hairline`).toBeGreaterThan(0);
  expect(planIdx - hairline - 1, `${label}: transcript viewport rows`).toBeGreaterThanOrEqual(3);
  expect(lines.filter((l) => /T-LINE \d+/.test(l)).length, `${label}: transcript text rows`).toBeGreaterThanOrEqual(2);
  // The card is on screen with its option position indicator and the plan strip (collapsed or not).
  const frame = lines.join("\n");
  expect(frame).toContain("AGENT QUESTION");
  expect(frame).toContain("Plan 2/6");
}

describe("request cards are height-bounded by the viewport budget (combined scene)", () => {
  for (const [columns, rows] of [
    [80, 24],
    [120, 32],
  ] as Array<[number, number]>) {
    for (const surface of ["preview", "full-screen", "assistant"] as Surface[]) {
      for (const verbose of [false, true]) {
        const label = `${surface} ${columns}x${rows}${verbose ? " verbose plan" : ""}`;
        it(`${label}: composer + ≥3 transcript rows stay visible; every option and detail line is reachable; option 10 via ↓…Enter`, async () => {
          const { tui, respondInteraction } = await mountScene(surface, columns, rows);
          if (verbose) await keys(tui, "v");
          let lines = frameLines(tui, rows);
          expectBoundedScene(lines, rows, surface, label);
          expect(lines.join("\n")).toContain("option 1/10");
          expect(lines.join("\n")).toContain("DETAIL-01");

          // Every option is reachable with ↓ (highlight only — nothing is answered).
          for (let k = 2; k <= 10; k++) {
            await keys(tui, DOWN);
            lines = frameLines(tui, rows);
            expect(lines.join("\n"), `${label}: option ${k}`).toContain(`option ${k}/10`);
            expect(
              lines.some((l) => l.includes("▸") && l.includes(`Opt-${pad2(k)}`)),
              `${label}: Opt-${pad2(k)} highlighted`,
            ).toBe(true);
            expectBoundedScene(lines, rows, surface, `${label} after ↓×${k - 1}`);
          }
          expect(respondInteraction).not.toHaveBeenCalled();

          // Hidden detail is reachable by scrolling it with `}`.
          for (let i = 0; i < 13 && !tui.lastFrame().includes("DETAIL-13"); i++) await keys(tui, "}");
          lines = frameLines(tui, rows);
          expect(lines.join("\n"), `${label}: last detail line`).toContain("DETAIL-13");
          expect(lines.join("\n")).toMatch(/detail \d+-13\/13/);
          expectBoundedScene(lines, rows, surface, `${label} after detail scroll`);

          // Enter answers the highlighted option (option 10) once armed.
          await sleep(ARM_WAIT_MS);
          await keys(tui, "\r");
          expect(respondInteraction).toHaveBeenCalledTimes(1);
          expect(respondInteraction).toHaveBeenCalledWith(
            expect.objectContaining({ interactionId: "q-big", optionId: "o9" }),
          );
          await tui.unmount();
        });
      }
    }
  }

  it("the highlight resets when the request changes, and a digit still answers directly", async () => {
    const { tui, respondInteraction } = await mountScene("full-screen", 120, 32);
    await keys(tui, DOWN, DOWN);
    expect(tui.lastFrame()).toContain("option 3/10");
    await sleep(ARM_WAIT_MS);
    await keys(tui, "4");
    expect(respondInteraction).toHaveBeenCalledWith(expect.objectContaining({ optionId: "o3" }));
    await tui.unmount();
  });

  it("in the Agents sidebar ↑ / ↓ keep moving the selection; the card says how to focus it", async () => {
    const atlas = agent("s-1", "atlas", { status: "waiting_for_input", lastActivityAt: "2026-11-28T10:00:00Z" });
    const birch = agent("s-2", "birch");
    const snap = baseSnapshot([atlas, birch]);
    const backend = makeBackend(snap, {
      respondInteraction: vi.fn(async () => ({ ok: true })),
      getTranscript: async (id) =>
        id === "s-1" ? transcriptOf(id, 5, { pendingInteraction: bigQuestion() }) : transcriptOf(id, 5),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />, {
      columns: 120,
      rows: 32,
    });
    await tui.settle();
    expect(tui.lastFrame()).toContain("→ esc then ↑↓ select");
    await keys(tui, DOWN);
    expect(tui.lastFrame()).not.toContain("AGENT QUESTION"); // selection moved to birch
    await tui.unmount();
  });
});

// ─── Finding 5: one viewport height per view ──────────────────────────────────────────────────

describe("key scrolling uses the rendered viewport height", () => {
  it("full screen, 70-line transcript + verbose 6-step plan: one ↑ in the composer scrolls exactly one line, PgUp one page", async () => {
    const atlas = agent("s-1", "atlas");
    const snap = baseSnapshot([atlas]);
    const backend = makeBackend(snap, {
      getTranscript: async (id) => transcriptOf(id, 70, { plan: sixStepPlan }),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />, {
      columns: 120,
      rows: 40,
    });
    await tui.settle();
    await keys(tui, "\r", ESC, "v", "r"); // full screen → reader → verbose → composer
    expect(tui.lastFrame()).toContain("STEP-6"); // verbose plan drawn
    const badge = () => {
      const m = /(\d+)-(\d+)\/(\d+) \(\d+%\)/.exec(tui.lastFrame());
      expect(m, "scroll badge").toBeTruthy();
      return { first: Number(m![1]), last: Number(m![2]), total: Number(m![3]) };
    };
    await keys(tui, UP);
    const one = badge();
    expect(one.last).toBe(one.total - 1);
    const visible = one.last - one.first + 1;
    // The badge range is exactly what the viewport shows (rendered transcript rows).
    expect(tui.lastFrame()).not.toContain(`T-LINE 70`);
    await keys(tui, PGUP);
    const paged = badge();
    expect(paged.first).toBe(one.first - (visible - 1));
    await tui.unmount();
  });
});

// ─── Finding 2: palette actions leave their target visible and owning the keyboard ─────────────

describe("palette actions from a full-screen conversation", () => {
  for (const [columns, rows] of [
    [80, 24],
    [120, 32],
  ] as Array<[number, number]>) {
    it(`Filter agents (${columns}x${rows}) closes the full-screen view and shows the filter + results`, async () => {
      const snap = baseSnapshot([agent("s-1", "atlas"), agent("s-2", "birch")]);
      const backend = makeBackend(snap, { getTranscript: async (id) => transcriptOf(id, 3) });
      const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />, {
        columns,
        rows,
      });
      await tui.settle();
      await keys(tui, "\r"); // full screen (composer focused)
      expect(frameLines(tui, rows)[1]).not.toMatch(/^ Agents/);
      await palette(tui, "Filter agents");
      await keys(tui, "b", "i", "r");
      const lines = frameLines(tui, rows);
      expect(lines.some((l) => /^ \/ bir/.test(l)), "filter input visible").toBe(true);
      expect(lines.some((l) => l.includes("birch")), "results visible").toBe(true);
      expect(lines.some((l) => /\batlas\b/.test(l) && !l.includes("Message")), "atlas filtered out").toBe(false);
      expect(footerOf(tui, rows)).toMatch(/^\s{1,2}TYPING\s/);
      expect(footerOf(tui, rows)).toContain("apply");
      await tui.unmount();
    });
  }

  it("verbose / follow are only offered while a conversation they affect is shown", async () => {
    const snap = baseSnapshot([agent("s-1", "atlas")]);
    const backend = makeBackend(snap, { getTranscript: async (id) => transcriptOf(id, 3) });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    await tui.settle();
    await keys(tui, CTRL_O, ..."verbose".split(""));
    expect(tui.lastFrame()).toContain("Show verbose transcript");
    await keys(tui, ESC, "b");
    await sleep(30);
    await keys(tui, ESC); // board: keys mode on the feed (no thread open)
    await keys(tui, CTRL_O, ..."verbose".split(""));
    expect(tui.lastFrame()).not.toContain("verbose transcript");
    await keys(tui, ESC, CTRL_O, ..."follow".split(""));
    expect(tui.lastFrame()).not.toContain("Toggle follow");
    await tui.unmount();
  });
});

// ─── Finding 3: the Assistant's own question is in the attention list ──────────────────────────

describe("attention list includes the Assistant waiting on a question", () => {
  const asstSession = agent("asst-1", "assistant", { kind: "assistant", status: "waiting_for_input" } as Partial<AgentSession>);
  const config = { harness: "claude", enabled: true };

  it("getAttentionItems: one Assistant item at most (approval wins), waiting / pending interaction counted", () => {
    const waiting = getAttentionItems({
      sessions: [],
      assistant: { config, bugReportRepo: "o/r", session: asstSession } as DaemonSnapshot["assistant"],
    });
    expect(waiting).toEqual([expect.objectContaining({ kind: "assistant", reason: "waiting" })]);

    const both = getAttentionItems({
      sessions: [],
      assistant: {
        config,
        bugReportRepo: "o/r",
        session: asstSession,
        pendingCodeEditRequest: { id: "c1", reason: "x", sourceRepoPath: "/r", requestedAt: "2026-11-28T10:00:00Z" },
      } as DaemonSnapshot["assistant"],
    });
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({ kind: "assistant", reason: "code-edit" });

    const idle = { ...asstSession, status: "completed" as const };
    expect(
      getAttentionItems({ sessions: [], assistant: { config, bugReportRepo: "o/r", session: idle } as DaemonSnapshot["assistant"] }),
    ).toEqual([]);
    expect(
      getAttentionItems(
        { sessions: [], assistant: { config, bugReportRepo: "o/r", session: idle } as DaemonSnapshot["assistant"] },
        undefined,
        { assistantInteractionPending: true },
      ),
    ).toEqual([expect.objectContaining({ kind: "assistant", reason: "waiting" })]);
    // Not configured → nothing to answer.
    expect(
      getAttentionItems({
        sessions: [],
        assistant: { config: { enabled: false }, bugReportRepo: "o/r", session: asstSession } as DaemonSnapshot["assistant"],
      }),
    ).toEqual([]);
  });

  it("header chip counts it and Ctrl+] jumps to the Assistant (keys mode, card answerable)", async () => {
    const snap = baseSnapshot([agent("s-1", "atlas")], {
      assistant: { config, bugReportRepo: "o/r", session: asstSession },
    } as Partial<DaemonSnapshot>);
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const question: PendingInteraction = {
      id: "aq-1",
      kind: "question",
      title: "Which template?",
      options: [
        { id: "a", label: "jam" },
        { id: "b", label: "delivery" },
      ],
      requestedAt: "2026-11-28T10:00:00Z",
    };
    const backend = makeBackend(snap, {
      respondInteraction,
      getTranscript: async (id) => transcriptOf(id, 2),
      getAssistantTranscript: async () => transcriptOf("asst-1", 2, { pendingInteraction: question }),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    await tui.settle();
    expect(frameLines(tui, 32)[0]).toContain("▲ 1 need you");
    await keys(tui, CTRL_RBRACKET);
    const frame = tui.lastFrame();
    expect(frame).not.toContain("Nothing needs you");
    expect(frame).toContain("Which template?");
    expect(footerOf(tui, 32)).toMatch(/^\s{1,2}KEYS\s/);
    await sleep(ARM_WAIT_MS);
    await keys(tui, "2");
    expect(respondInteraction).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "asst-1", optionId: "b" }));
    await tui.unmount();
  });
});

// ─── Finding 4: no stale input owner across views ─────────────────────────────────────────────

const boardThread = (): { summary: BoardThreadSummary; root: BoardMessage } => {
  const root: BoardMessage = {
    id: "th-1",
    channel: "general",
    text: "Rollup fix is in",
    createdAt: "2026-11-28T10:00:00Z",
  };
  return {
    root,
    summary: {
      id: "th-1",
      channel: "general",
      title: "Rollup fix is in",
      preview: "Rollup fix is in",
      authorLabel: "@miles",
      isHuman: false,
      labels: {},
      replyCount: 0,
      createdAt: root.createdAt,
      updatedAt: root.createdAt,
    },
  };
};

describe("cross-view navigation closes the source view's transient prompts", () => {
  const mount = async () => {
    const { summary, root } = boardThread();
    const snap = baseSnapshot([agent("s-1", "atlas")]);
    const backend = makeBackend(snap, {
      getTranscript: async (id) => transcriptOf(id, 5),
      listBoardThreads: async () => [summary],
      readBoardThread: async () => ({ root, replies: [] }),
      postBoardMessage: vi.fn(async () => null) as unknown as Hq2TuiBackend["postBoardMessage"],
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    await tui.settle();
    return tui;
  };

  it("agents → board: a conversation search prompt does not survive “Go to Board”; H types into the post", async () => {
    const tui = await mount();
    await keys(tui, RIGHT, ESC, "/"); // preview reader → `/` search prompt
    expect(footerOf(tui, 32)).toMatch(/^\s{1,2}TYPING\s/);
    await palette(tui, "Go to Board");
    await sleep(30);
    await tui.settle();
    expect(footerOf(tui, 32)).toMatch(/^\s{1,2}TYPING\s/);
    await keys(tui, "H", "e", "y");
    const frame = tui.lastFrame();
    expect(frame).not.toContain("Settings ·"); // `H` did NOT open Hosts settings
    expect(frame).toContain("Hey");
    await tui.unmount();
  });

  it("board → agents: a thread search prompt does not survive “Go to Agents”; H types into the message", async () => {
    const tui = await mount();
    await keys(tui, "b");
    await sleep(30);
    await keys(tui, ESC, "\r"); // feed (keys) → open thread drawer (reader)
    await sleep(30);
    await tui.settle();
    await keys(tui, "/");
    expect(footerOf(tui, 32)).toMatch(/^\s{1,2}TYPING\s/);
    await palette(tui, "Go to Agents");
    expect(footerOf(tui, 32)).toMatch(/^\s{1,2}KEYS\s/);
    await keys(tui, RIGHT); // focus the agent composer
    expect(footerOf(tui, 32)).toMatch(/^\s{1,2}TYPING\s/);
    await keys(tui, "H", "i");
    const frame = tui.lastFrame();
    expect(frame).not.toContain("Settings ·");
    expect(frame).toContain("Hi");
    await tui.unmount();
  });

  it("composer drafts survive the navigation", async () => {
    const tui = await mount();
    await keys(tui, RIGHT, "d", "r", "a", "f", "t", ESC, "/");
    await palette(tui, "Go to Board");
    await palette(tui, "Go to Agents");
    expect(tui.lastFrame()).toContain("draft");
    await tui.unmount();
  });
});

describe("the footer pill is derived from the effective keyboard owner", () => {
  const base: KeyboardOwnerInput = {
    overlayOpen: false,
    filterMode: false,
    tab: "board",
    composerAvailable: true,
    composerFocused: true,
    moveMode: false,
    threadPromptOpen: false,
    boardFocus: "messages",
    boardThreadOpen: false,
    convPromptOpen: false,
    conversationFocused: false,
  };

  it("a prompt only owns keys on the tab / pane that draws it", () => {
    expect(resolveKeyboardOwner({ ...base, convPromptOpen: true })).toBe("composer");
    expect(resolveKeyboardOwner({ ...base, tab: "agents", convPromptOpen: true })).toBe("conv-prompt");
    expect(resolveKeyboardOwner({ ...base, threadPromptOpen: true })).toBe("composer");
    expect(resolveKeyboardOwner({ ...base, threadPromptOpen: true, boardFocus: "thread" })).toBe("thread-prompt");
    expect(resolveKeyboardOwner({ ...base, overlayOpen: true })).toBe("overlay");
    expect(resolveKeyboardOwner({ ...base, tab: "agents", composerFocused: false, conversationFocused: true })).toBe(
      "conv-reader",
    );
  });

  it("an overlay gives a quiet one-row footer: DIALOG pill, no background hints", () => {
    const ctx = { tab: "agents" as const, owner: "overlay" as const, composerFocused: false };
    expect(footerMode(ctx)).toBe("DIALOG");
    const layout = layoutFooter({ columns: 100, context: ctx, pendingAttachLabel: null, moveTargetLabel: null });
    expect(layout.pill).toBe("DIALOG");
    expect(layout.hints).toEqual([]);
    expect(layout.global).toEqual([]);
  });

  it("palette open over the agents list: the rendered footer is quiet", async () => {
    const snap = baseSnapshot([agent("s-1", "atlas")]);
    const tui = await renderTui(
      <Hq2App backend={makeBackend(snap)} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
    );
    await keys(tui, CTRL_O);
    expect(footerOf(tui, 32)).toMatch(/^\s{1,2}DIALOG\s*$/);
    await keys(tui, ESC);
    expect(footerOf(tui, 32)).toMatch(/^\s{1,2}KEYS\s/);
    await tui.unmount();
  });
});

// ─── Finding 3 (cont.): header chip, Assistant tab badge, Ctrl+] and sidebar all agree ────────────

describe("one attention list drives the chip, the Assistant tab badge and Ctrl+]", () => {
  const config = { harness: "claude", enabled: true };
  const asstQuestion: PendingInteraction = {
    id: "aq-1",
    kind: "question",
    title: "Which template?",
    options: [
      { id: "a", label: "jam" },
      { id: "b", label: "delivery" },
    ],
    requestedAt: "2026-11-28T10:00:00Z",
  };
  const scenarios = [
    {
      name: "assistant question only",
      sessions: [agent("s-1", "atlas")],
      assistant: { config, bugReportRepo: "o/r", session: agent("asst-1", "assistant", { kind: "assistant", status: "waiting_for_input" } as Partial<AgentSession>) },
      count: 1,
      targets: ["assistant"],
    },
    {
      name: "assistant code-edit only",
      sessions: [agent("s-1", "atlas")],
      assistant: {
        config,
        bugReportRepo: "o/r",
        session: agent("asst-1", "assistant", { kind: "assistant" } as Partial<AgentSession>),
        pendingCodeEditRequest: { id: "c1", reason: "Add a hotkey", sourceRepoPath: "/r", requestedAt: "2026-11-28T10:00:00Z" },
      },
      count: 1,
      targets: ["assistant"],
    },
    {
      name: "one waiting agent + assistant question",
      sessions: [agent("s-1", "atlas", { status: "waiting_for_input", statusDetail: "Push?" }), agent("s-2", "birch")],
      assistant: { config, bugReportRepo: "o/r", session: agent("asst-1", "assistant", { kind: "assistant", status: "waiting_for_input" } as Partial<AgentSession>) },
      count: 2,
      targets: ["assistant", "atlas"],
    },
  ];

  const assistantTab = (header: string) => /s (Assistant|Asst) ▲/.test(header);
  const activeTabOf = (header: string) => (/▸ s (Assistant|Asst)/.test(header) ? "assistant" : /▸ a Agents/.test(header) ? "agents" : "?");

  for (const sc of scenarios) {
    it(sc.name, async () => {
      const snap = baseSnapshot(sc.sessions, { assistant: sc.assistant } as Partial<DaemonSnapshot>);
      const backend = makeBackend(snap, {
        getTranscript: async (id) => transcriptOf(id, 2),
        getAssistantTranscript: async () =>
          transcriptOf("asst-1", 2, sc.assistant.session.status === "waiting_for_input" ? { pendingInteraction: asstQuestion } : {}),
      });
      const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
      await tui.settle();
      const header = frameLines(tui, 32)[0]!;
      expect(header).toContain(`▲ ${sc.count} need you`);
      expect(assistantTab(header), `Assistant tab badge: ${header}`).toBe(true);
      // Sidebar counts agents only and never shows a contradicting "0 need you".
      const body = frameLines(tui, 32).slice(1).join("\n");
      expect(body).not.toMatch(/\b0 need you/);
      const waitingAgents = sc.sessions.filter((s) => s.status === "waiting_for_input").length;
      if (waitingAgents === 0) expect(body).not.toContain("need you");
      else expect(body).toContain(`${waitingAgents} need you`);

      // Ctrl+] visits exactly the items the chip counts (Assistant first, then agents).
      const visited: string[] = [];
      for (let i = 0; i < sc.count; i++) {
        await keys(tui, CTRL_RBRACKET);
        expect(tui.lastFrame()).not.toContain("Nothing needs you");
        const h = frameLines(tui, 32)[0]!;
        const tab = activeTabOf(h);
        visited.push(tab === "assistant" ? "assistant" : tui.lastFrame().includes("Push?") ? "atlas" : tab);
        expect(frameLines(tui, 32)[0]).toContain(`▲ ${sc.count} need you`);
        expect(assistantTab(frameLines(tui, 32)[0]!)).toBe(true);
      }
      expect(new Set(visited)).toEqual(new Set(sc.targets));
      await tui.unmount();
    });
  }

  it("no Assistant item → no Assistant badge", async () => {
    const snap = baseSnapshot([agent("s-1", "atlas", { status: "waiting_for_input" })], {
      assistant: { config, bugReportRepo: "o/r", session: agent("asst-1", "assistant", { kind: "assistant" } as Partial<AgentSession>) },
    } as Partial<DaemonSnapshot>);
    const tui = await renderTui(
      <Hq2App backend={makeBackend(snap, { getTranscript: async (id) => transcriptOf(id, 2) })} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
    );
    await tui.settle();
    const header = frameLines(tui, 32)[0]!;
    expect(header).toContain("▲ 1 need you");
    expect(assistantTab(header)).toBe(false);
    await tui.unmount();
  });
});

// ─── Re-review 1: a live request only comes from a transcript of the SAME session ──────────────


describe("transcript ↔ session id matching (defence in depth)", () => {
  const q = (id: string): PendingInteraction => ({
    id,
    kind: "question",
    title: "Which template?",
    options: [
      { id: "a", label: "jam" },
      { id: "b", label: "delivery" },
    ],
    requestedAt: "2026-11-28T10:00:00Z",
  });
  const atlas = agent("s-1", "atlas");

  it("resolver refuses an agent interaction from another session's transcript (or with no id)", () => {
    const input = (interactionSessionId: string | null | undefined) =>
      resolveDisplayedRequest({
        activeTab: "agents",
        agents: {
          fullScreenSession: null,
          selectedSession: atlas,
          narrowLayout: false,
          paneFocus: "conversation",
          interaction: q("i-1"),
          interactionSessionId,
          notificationAuthRequests: [],
        },
      });
    expect(input("s-1")?.kind).toBe("interaction");
    expect(input("s-other")).toBeNull();
    expect(input(null)).toBeNull();
    expect(input(undefined)).toBeNull();
  });

  it("resolver refuses an Assistant interaction from the replaced session's transcript", () => {
    const input = (interactionSessionId: string | null) =>
      resolveDisplayedRequest({
        activeTab: "assistant",
        assistant: {
          configured: true,
          session: agent("asst-2", "assistant"),
          codeEdit: null,
          bugReport: null,
          interaction: q("old"),
          interactionSessionId,
        },
      });
    expect(input("asst-2")?.kind).toBe("interaction");
    expect(input("asst-1")).toBeNull();
    expect(input(null)).toBeNull();
  });

  it("Assistant replaced while the new transcript read is pending: the old question is not rendered, counted or answerable; the new one needs a fresh arm", async () => {
    const config = { harness: "claude", enabled: true };
    const oldSession = agent("asst-1", "assistant", { kind: "assistant", status: "waiting_for_input" } as Partial<AgentSession>);
    const newSession = agent("asst-2", "assistant", { kind: "assistant", status: "completed" } as Partial<AgentSession>);
    const snap = baseSnapshot([agent("s-1", "atlas")], {
      assistant: { config, bugReportRepo: "o/r", session: oldSession },
    } as Partial<DaemonSnapshot>);
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    let resolveNew: ((t: SessionTranscriptSnapshot) => void) | null = null;
    let phase: "old" | "new" = "old";
    const backend = makeBackend(snap, {
      respondInteraction,
      getTranscript: async (id) => transcriptOf(id, 2),
      getAssistantTranscript: () =>
        phase === "old"
          ? Promise.resolve({ ...transcriptOf("asst-1", 3), pendingInteraction: q("old-q"), plan: sixStepPlan })
          : new Promise<SessionTranscriptSnapshot>((r) => {
              resolveNew = r;
            }),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    await tui.settle();
    await keys(tui, "s", ESC);
    expect(tui.lastFrame()).toContain("Which template?");
    expect(frameLines(tui, 32)[0]).toContain("▲ 1 need you");

    // The daemon replaces the Assistant session; its transcript read is still in flight.
    phase = "new";
    const replaced = { ...snap, assistant: { config, bugReportRepo: "o/r", session: newSession } } as DaemonSnapshot;
    backend.emit({ type: "snapshot", snapshot: replaced });
    await tui.settle();
    let frame = tui.lastFrame();
    expect(frame).toContain("T-LINE 1"); // history text may stay…
    expect(frame).not.toContain("Which template?"); // …but not the old question
    expect(frame).not.toContain("Plan 2/6"); // nor its live plan
    expect(frameLines(tui, 32)[0]).not.toContain("need you");
    await sleep(ARM_WAIT_MS);
    await keys(tui, "2");
    expect(respondInteraction).not.toHaveBeenCalled();

    // The new session's own transcript arrives with its own question: fresh arm required.
    expect(resolveNew).toBeTruthy();
    resolveNew!({ ...transcriptOf("asst-2", 1), pendingInteraction: { ...q("new-q"), title: "Fresh question?" } });
    await tui.settle();
    expect(tui.lastFrame()).toContain("Fresh question?");
    await keys(tui, "2");
    expect(respondInteraction).not.toHaveBeenCalled();
    await sleep(ARM_WAIT_MS);
    await keys(tui, "2");
    expect(respondInteraction).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "asst-2", interactionId: "new-q", optionId: "b" }),
    );
    await tui.unmount();
  });
});

// ─── Re-review 2: no success toast / lost draft before the backend confirms ─────────────────────

describe("failed responses keep the request answerable and the draft intact", () => {
  const question: PendingInteraction = {
    id: "q-1",
    kind: "question",
    title: "Ship it?",
    options: [
      { id: "yes", label: "yes" },
      { id: "no", label: "no" },
    ],
    requestedAt: "2026-11-28T10:00:00Z",
  };
  const failures = [
    { name: "rejecting", impl: () => Promise.reject(new Error("daemon unreachable")), reason: "daemon unreachable" },
    { name: "ok: false", impl: () => Promise.resolve({ ok: false }), reason: "did not accept" },
  ];

  for (const f of failures) {
    it(`interaction answer (${f.name}): error toast, card stays, the next press answers`, async () => {
      const snap = baseSnapshot([agent("s-1", "atlas", { status: "waiting_for_input" })]);
      const respondInteraction = vi.fn(f.impl as () => Promise<{ ok: boolean }>);
      const backend = makeBackend(snap, {
        respondInteraction,
        getTranscript: async (id) => transcriptOf(id, 2, { pendingInteraction: question }),
      });
      const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
      await tui.settle();
      await sleep(ARM_WAIT_MS);
      await keys(tui, "1");
      await sleep(20);
      await tui.settle();
      let frame = tui.lastFrame();
      expect(frame).toContain("Could not send");
      expect(frame).toContain(f.reason);
      expect(frame).not.toContain('Selected "yes"');
      expect(frame).toContain("Ship it?");
      respondInteraction.mockImplementation(async () => ({ ok: true }));
      await keys(tui, "1");
      await sleep(20);
      await tui.settle();
      frame = tui.lastFrame();
      expect(respondInteraction).toHaveBeenCalledTimes(2);
      expect(frame).toContain('Selected "yes"');
      await tui.unmount();
    });

    it(`note + Enter (${f.name}): the typed note is kept in the composer`, async () => {
      const snap = baseSnapshot([agent("s-1", "atlas", { status: "waiting_for_input" })]);
      const respondInteraction = vi.fn(f.impl as () => Promise<{ ok: boolean }>);
      const backend = makeBackend(snap, {
        respondInteraction,
        getTranscript: async (id) => transcriptOf(id, 2, { pendingInteraction: question }),
      });
      const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
      await tui.settle();
      await keys(tui, RIGHT, ..."ship-note".split(""));
      await sleep(ARM_WAIT_MS);
      await keys(tui, "\r");
      await sleep(20);
      await tui.settle();
      const frame = tui.lastFrame();
      expect(respondInteraction).toHaveBeenCalledWith(expect.objectContaining({ comment: "ship-note" }));
      expect(frame).toContain("Could not send your answer");
      expect(frame).not.toContain("Sent answer");
      expect(frame).toContain("› ship-note");
      expect(frame).toContain("Ship it?");
      await tui.unmount();
    });

    it(`composer send (${f.name}): no success toast and the draft comes back`, async () => {
      const snap = baseSnapshot([agent("s-1", "atlas")]);
      const sendInput = vi.fn(f.impl as unknown as Hq2TuiBackend["sendInput"]);
      const backend = makeBackend(snap, { sendInput, getTranscript: async (id) => transcriptOf(id, 2) });
      const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
      await tui.settle();
      await keys(tui, RIGHT, ..."hello-there".split(""), "\r");
      await sleep(20);
      await tui.settle();
      const frame = tui.lastFrame();
      expect(sendInput).toHaveBeenCalledWith("s-1", "hello-there", expect.anything());
      expect(frame).toContain("Could not send your message");
      expect(frame).not.toContain("Sent message to atlas");
      expect(frame).toContain("› hello-there");
      await tui.unmount();
    });
  }
});

// ─── Board: replying to a post that is still sending never loses text or calls the backend ─────

describe("Board: a post that is still sending has no thread to reply to yet", () => {
  it("pending post: Enter / → / r don't open it (calm notice, no reply call, draft intact); once delivered the reply goes through", async () => {
    const snap = baseSnapshot([agent("s-1", "atlas")]);
    let deliver: ((m: BoardMessage) => void) | null = null;
    let delivered = false;
    const real: BoardMessage = { id: "th-real", channel: "general", text: "first post", createdAt: "2026-11-28T10:00:00Z" };
    const summary: BoardThreadSummary = {
      id: "th-real",
      channel: "general",
      title: "first post",
      preview: "first post",
      authorLabel: "you",
      isHuman: true,
      labels: {},
      replyCount: 0,
      createdAt: real.createdAt,
      updatedAt: real.createdAt,
    };
    const replyBoardThread = vi.fn(async () => null);
    const postBoardMessage = vi.fn(
      () =>
        new Promise<BoardMessage>((r) => {
          deliver = (m) => {
            delivered = true;
            r(m);
          };
        }),
    );
    const backend = makeBackend(snap, {
      postBoardMessage: postBoardMessage as unknown as Hq2TuiBackend["postBoardMessage"],
      replyBoardThread: replyBoardThread as unknown as Hq2TuiBackend["replyBoardThread"],
      listBoardThreads: async () => (delivered ? [summary] : []),
      readBoardThread: async () => (delivered ? { root: real, replies: [] } : null),
      getTranscript: async (id) => transcriptOf(id, 2),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    await tui.settle();
    await keys(tui, "b");
    await sleep(30);
    await tui.settle();
    await keys(tui, ..."first post".split(""), "\r");
    expect(postBoardMessage).toHaveBeenCalledTimes(1);
    expect(tui.lastFrame()).toContain("first post");

    // An unsent draft in the composer while the post is pending.
    await keys(tui, ..."half-typed".split(""));
    await keys(tui, ESC); // keys mode on the feed
    expect(footerOf(tui, 32)).not.toContain("r reply");
    for (const k of ["\r", RIGHT, "r"]) {
      await keys(tui, k);
      expect(tui.lastFrame(), `after ${JSON.stringify(k)}`).toContain("Still sending the post");
      expect(tui.lastFrame()).not.toMatch(/Reply to|Reply in/);
    }
    expect(replyBoardThread).not.toHaveBeenCalled();
    await keys(tui, "p"); // back to the post composer: the draft survived
    expect(tui.lastFrame()).toContain("half-typed");

    // Delivered → the thread opens and a reply is sent to the REAL thread id.
    deliver!(real);
    await sleep(40);
    await tui.settle();
    await keys(tui, ESC, "\r");
    await sleep(30);
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Still sending the post");
    await keys(tui, "r", ..."my reply".split(""), "\r");
    await sleep(20);
    expect(replyBoardThread).toHaveBeenCalledWith("th-real", "my reply");
    await tui.unmount();
  });
});
