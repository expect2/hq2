import { describe, expect, it } from "vitest";
import type {
  AgentSession,
  AssistantStateSnapshot,
  PendingInteraction,
  PendingNotificationAuthRequest,
  SessionPlanState,
  SessionTranscriptSnapshot,
} from "../src/shared/protocol.js";
import { AssistantView, computeAssistantViewportRows } from "../src/tui/AssistantView.js";
import {
  AgentAutocompletePopup,
  computeAgentAutocompleteRows,
  computeInteractionCardRows,
  computePlanStripRows,
  InteractionCard,
  PinnedPlanStrip,
} from "../src/tui/ConversationOverlays.js";
import {
  buildConversationRenderLines,
  computeConversationLessBarRows,
  ConversationLessBar,
  ConversationViewport,
  type ConversationRenderLine,
} from "../src/tui/ConversationView.js";
import { computeSessionViewLayout, SessionView } from "../src/tui/SessionView.js";
import {
  ActionCard,
  computeActionCardRows,
  layoutCardChoices,
  NOTIFICATION_AUTH_CARD_ROWS,
  NotificationAuthCard,
  QUOTA_PAUSED_CARD_ROWS,
  QuotaPausedCard,
  WAITING_FOR_INPUT_CARD_ROWS,
  WaitingForInputCard,
} from "../src/tui/shell/SessionCards.js";
import {
  buildSessionHeaderChips,
  fitSessionHeaderChips,
  SESSION_HEADER_ROWS,
  SessionHeader,
} from "../src/tui/shell/SessionHeader.js";
import { T } from "../src/tui/tokens.js";
import { renderTui } from "./helpers/tui.js";

const END = "@@END@@";

/** Renders `node` followed by a sentinel row; returns the number of rows `node` occupied. */
async function measureRows(node: React.ReactNode, columns: number): Promise<{ rows: number; frame: string }> {
  const tui = await renderTui(
    <box flexDirection="column" width={columns}>
      {node}
      <text height={1} wrapMode="none">
        {END}
      </text>
    </box>,
    { columns, rows: 60 },
  );
  const frame = tui.lastFrame();
  const rows = frame.split("\n").findIndex((l) => l.includes(END));
  await tui.unmount();
  return { rows, frame };
}

function makeSession(over: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-1",
    name: "miles",
    host: "local",
    harness: "claude",
    settings: {},
    model: "claude-opus-5-5",
    cwd: "/repo",
    branch: "feature/x",
    tmuxSession: "hq2-miles",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: new Date(0).toISOString(),
    lastActivityAt: new Date(0).toISOString(),
    ...over,
  };
}

function makeLines(n: number): ConversationRenderLine[] {
  return Array.from({ length: n }, (_, i) => ({
    key: `l${i}`,
    spans: [{ text: `LINE-${String(i + 1).padStart(3, "0")}` }],
  }));
}

const permission = (detailLines: number, optionCount: number): PendingInteraction => ({
  id: "int-1",
  kind: "permission",
  toolName: "Bash",
  title: "Run command",
  detail: Array.from({ length: detailLines }, (_, i) => `detail line ${i + 1} — bun --bun vitest run`).join("\n"),
  options: Array.from({ length: optionCount }, (_, i) => ({
    id: `o${i}`,
    label: i === optionCount - 1 ? "Deny and explain" : `Option number ${i + 1}`,
    decision: i === optionCount - 1 ? ("deny" as const) : ("allow" as const),
  })),
  requestedAt: new Date(0).toISOString(),
});

const plan: SessionPlanState = {
  explanation: "Ship the slick transcript",
  steps: [
    { step: "Design header", status: "completed" },
    { step: "Build cards", status: "in_progress" },
    { step: "Write tests", status: "pending" },
  ],
};

describe("compute*Rows helpers match rendered rows", () => {
  it("InteractionCard rows match for several inputs and widths, showing all options and a scrollable capped detail", async () => {
    const cases: Array<[PendingInteraction, number]> = [
      [permission(0, 2), 60],
      [permission(3, 3), 80],
      [permission(12, 8), 50],
      [permission(25, 5), 110],
      [{ ...permission(1, 4), kind: "question", title: "Which DB?" }, 40],
    ];
    for (const [interaction, width] of cases) {
      const { rows, frame } = await measureRows(<InteractionCard interaction={interaction} width={width} />, width);
      expect(rows, `width ${width}`).toBe(computeInteractionCardRows(interaction, width));
      // Every option is visible (no silent .slice(0, 5)).
      for (let i = 0; i < interaction.options.length; i++) {
        expect(frame).toContain(`${i + 1} ${interaction.options[i]!.label}`.slice(0, 12));
      }
      expect(frame).not.toContain("[1]");
    }
    // A long detail is capped (10 lines) but never silently: it scrolls with `{` / `}` and the
    // bottom border says where you are.
    const capped = await measureRows(<InteractionCard interaction={permission(25, 2)} width={80} />, 80);
    expect(capped.frame).toContain("detail 1-10/25");
    expect(capped.frame).toContain("{ } detail");
    expect(capped.frame).toContain("detail line 10 ");
    expect(capped.frame).not.toContain("detail line 11 ");
    const scrolled = await measureRows(
      <InteractionCard interaction={permission(25, 2)} width={80} nav={{ optionIdx: 0, detailOffset: 15 }} />,
      80,
    );
    expect(scrolled.frame).toContain("detail 16-25/25");
    expect(scrolled.frame).toContain("detail line 25 ");
    expect(scrolled.frame).not.toContain("detail line 15 ");
    // Budgeted cards match `computeInteractionCardRows(…, maxRows)` exactly and never exceed it.
    for (const maxRows of [5, 7, 9, 12, 30]) {
      for (const nav of [undefined, { optionIdx: 9, detailOffset: 3 }]) {
        const interaction = permission(13, 10);
        const { rows, frame } = await measureRows(
          <InteractionCard interaction={interaction} width={76} maxRows={maxRows} nav={nav} />,
          76,
        );
        expect(rows, `maxRows ${maxRows}`).toBe(computeInteractionCardRows(interaction, 76, maxRows, nav));
        expect(rows).toBeLessThanOrEqual(maxRows);
        expect(frame).toContain("option ");
      }
    }
  });

  it("PinnedPlanStrip rows match compact + verbose", async () => {
    for (const verbose of [false, true]) {
      for (const width of [40, 100]) {
        const { rows, frame } = await measureRows(<PinnedPlanStrip plan={plan} verbose={verbose} width={width} />, width);
        expect(rows).toBe(computePlanStripRows(plan, verbose));
        expect(frame).toContain("Plan 1/3");
        expect(frame).not.toContain("[v]");
      }
    }
    expect(computePlanStripRows(null)).toBe(0);
  });

  it("ConversationLessBar rows match for prompt and status modes", async () => {
    const variants = [
      { promptMode: "search-fwd" as const },
      { promptMode: "filter" as const },
      { countPrefix: "12" },
      { statusMessage: "FOLLOW mode on" },
      { filterPattern: "error", readerActive: true },
      {},
    ];
    for (const v of variants) {
      const { rows } = await measureRows(<ConversationLessBar {...v} width={80} />, 80);
      expect(rows).toBe(computeConversationLessBarRows(v));
    }
  });

  it("AgentAutocompletePopup rows match and the popup has no bracket hints", async () => {
    const candidates = [
      { kind: "command" as const, insert: "/review", label: "/review", meta: "Review the diff" },
      { kind: "command" as const, insert: "/plan", label: "/plan", meta: "Plan first" },
      { kind: "command" as const, insert: "/compact", label: "/compact" },
    ];
    const { rows, frame } = await measureRows(
      <AgentAutocompletePopup kind="command" candidates={candidates} selectedIdx={1} width={70} />,
      70,
    );
    expect(rows).toBe(computeAgentAutocompleteRows(candidates.length));
    expect(frame).toContain("Slash commands");
    expect(frame).toContain("╭");
    expect(frame).not.toContain("[");
  });

  it("session cards render exactly their row constants", async () => {
    const req: PendingNotificationAuthRequest = {
      id: "n1",
      sessionId: "sess-1",
      agentLabel: "billing-v2/miles",
      agentName: "miles",
      title: "Deploy",
      message: "Preview is ready",
      priority: "default" as PendingNotificationAuthRequest["priority"],
      requestedAt: new Date(0).toISOString(),
    };
    for (const width of [60, 110]) {
      expect((await measureRows(<NotificationAuthCard request={req} width={width} />, width)).rows).toBe(
        NOTIFICATION_AUTH_CARD_ROWS,
      );
      const waiting = await measureRows(<WaitingForInputCard detail="git push?" width={width} />, width);
      expect(waiting.rows).toBe(WAITING_FOR_INPUT_CARD_ROWS);
      expect(waiting.frame).toContain("WAITING FOR INPUT");
      expect(waiting.frame).toContain("1 Allow");
      expect(waiting.frame).not.toContain("[1]");
      const quota = await measureRows(<QuotaPausedCard harness="claude" bucket="fable" width={width} />, width);
      expect(quota.rows).toBe(QUOTA_PAUSED_CARD_ROWS);
      expect(quota.frame).toContain("QUOTA PAUSED (claude/fable)");
    }
    const choices = Array.from({ length: 6 }, (_, i) => ({ key: String(i + 1), label: `Choice label ${i + 1}` }));
    for (const width of [30, 60, 120]) {
      const { rows } = await measureRows(
        <ActionCard title="TEST" lines={["one", "two"]} choices={choices} width={width} />,
        width,
      );
      expect(rows).toBe(computeActionCardRows(2, choices, width));
    }
    expect(layoutCardChoices(choices, 30).length).toBeGreaterThan(1);
  });
});

describe("SessionHeader", () => {
  it("is always exactly 2 rows, never wraps, and drops low-priority chips first", async () => {
    const session = makeSession({
      host: "garcia",
      queuedMessagesCount: 2,
      autoApprovePermissions: true,
      status: "working",
    });
    const chips = buildSessionHeaderChips(session, { contextUsage: { percentUsed: 37 }, verbose: true });
    for (const width of [40, 80, 160]) {
      const { rows, frame } = await measureRows(
        <SessionHeader
          width={width}
          title="billing-v2 / miles"
          titleSuffix="· reviewer"
          status={{ glyph: "●", label: "working", color: T.working }}
          badge={{ text: "FOLLOW" }}
          chips={chips}
        />,
        width,
      );
      expect(rows).toBe(SESSION_HEADER_ROWS);
      const [line1, line2] = frame.split("\n");
      expect(line1).toContain("working");
      expect(line1!.length).toBeLessThanOrEqual(width);
      expect(line2!.length).toBeLessThanOrEqual(width);
      // Highest priority chip survives at every width.
      expect(line2).toContain("auto-approve");
    }
    const fitted = fitSessionHeaderChips(chips, 30);
    expect(fitted.map((c) => c.text)).toContain("auto-approve");
    expect(fitted.map((c) => c.text)).not.toContain("verbose");
    expect(chips.map((c) => c.text)).toEqual(
      expect.arrayContaining(["opus-5.5", "garcia", "feature/x", "stream", "ctx 37%", "2 queued", "auto-approve"]),
    );
    expect(buildSessionHeaderChips(makeSession()).map((c) => c.text)).not.toContain("local");
  });
});

describe("ConversationView rhythm", () => {
  const transcript = (): SessionTranscriptSnapshot => ({
    sessionId: "sess-1",
    items: [
      { id: "u1", kind: "user", text: "Please fix the bug" },
      {
        id: "u2",
        kind: "user",
        text: "Peer says hello",
        source: { kind: "peer", label: "coltrane", channel: "billing" },
      },
      {
        id: "t1",
        kind: "tool",
        name: "Edit",
        target: "src/a.ts",
        status: "ok",
        outputLines: [],
        totalOutputLines: 0,
        diff: {
          added: 1,
          removed: 1,
          lines: [
            { kind: "del", text: "const a = 1;" },
            { kind: "add", text: "const a = 2;" },
          ],
        },
      },
      { id: "r1", kind: "tool", name: "Read", target: "a", status: "ok", outputLines: [], totalOutputLines: 0, category: "read" },
      { id: "r2", kind: "tool", name: "Grep", target: "b", status: "ok", outputLines: [], totalOutputLines: 0, category: "search" },
    ] as SessionTranscriptSnapshot["items"],
    queuedMessages: [],
  });

  it("styles user rails, provenance, diff tints and drops bracket hints", () => {
    const lines = buildConversationRenderLines(transcript(), 80);
    const user = lines.find((l) => l.key === "u1:u:0")!;
    expect(user.bg).toBe(T.userBg);
    expect(user.spans[0]).toMatchObject({ text: "┃ ", fg: T.focus });
    const prov = lines.find((l) => l.key === "u2:src")!;
    expect(prov.spans[0]!.fg).toBe(T.muted);
    expect(prov.spans.map((s) => s.text).join("")).toContain("⇄ From @coltrane via #billing");
    expect(prov.spans.some((s) => s.fg === T.code)).toBe(false);
    const add = lines.find((l) => l.spans.some((s) => s.text.startsWith("const a = 2;")))!;
    expect(add.spans.some((s) => s.bg === T.diffAddBg)).toBe(true);
    const del = lines.find((l) => l.spans.some((s) => s.text.startsWith("const a = 1;")))!;
    expect(del.spans.some((s) => s.bg === T.diffDelBg && s.text === "− ")).toBe(true);
    const all = lines.map((l) => l.spans.map((s) => s.text).join("")).join("\n");
    expect(all).toContain("Explored 2 steps");
    expect(all).toContain("v expand");
    expect(all).not.toContain("[v]");
  });

  it("keeps the static-prefix cache correct across spinner frames", () => {
    const t = transcript();
    t.items.push({
      id: "run",
      kind: "tool",
      name: "Bash",
      target: "bun test",
      category: "exec",
      status: "running",
      outputLines: [],
      totalOutputLines: 0,
    } as unknown as SessionTranscriptSnapshot["items"][number]);
    const a = buildConversationRenderLines(t, 80, { spinnerFrame: 0 });
    const b = buildConversationRenderLines(t, 80, { spinnerFrame: 3 });
    const fresh = buildConversationRenderLines({ ...t }, 80, { spinnerFrame: 3 });
    expect(b.map((l) => l.key)).toEqual(a.map((l) => l.key));
    expect(JSON.stringify(b)).toEqual(JSON.stringify(fresh));
  });

  it("ConversationViewport shows a scrollbar only when content overflows", async () => {
    const over = await renderTui(
      <box width={40} height={10} flexDirection="column">
        <ConversationViewport lines={makeLines(30)} scrollOffset={0} maxVisibleLines={10} followMode={false} />
      </box>,
      { columns: 40, rows: 10 },
    );
    expect(over.lastFrame()).toMatch(/[┃│]$/m);
    const fit = await renderTui(
      <box width={40} height={10} flexDirection="column">
        <ConversationViewport lines={makeLines(5)} scrollOffset={0} maxVisibleLines={10} />
      </box>,
      { columns: 40, rows: 10 },
    );
    expect(fit.lastFrame()).not.toMatch(/[┃│]$/m);
  });
});

/**
 * Mounts `view` between an app-header stand-in (`headerRows`) and a 1-row footer, exactly like
 * `Hq2App`, and returns the frame rows.
 */
async function mountFullScreen(view: React.ReactNode, columns: number, rows: number, headerRows: number) {
  const tui = await renderTui(
    <box flexDirection="column" width="100%" height="100%">
      <box height={headerRows} flexShrink={0}>
        <text height={1}>HEADER</text>
      </box>
      {view}
      <box height={1} flexShrink={0}>
        <text height={1} wrapMode="none">
          @@FOOTER@@
        </text>
      </box>
    </box>,
    { columns, rows },
  );
  const frame = tui.lastFrame().split("\n");
  await tui.unmount();
  return frame;
}

function expectFilledViewport(frame: string[], rows: number, headerRows: number, total: number, maxLines: number) {
  // Footer on the last row, composer bottom border right above it (nothing clipped).
  expect(frame.length).toBe(rows);
  expect(frame[rows - 1]).toContain("@@FOOTER@@");
  expect(frame[rows - 2]).toMatch(/^\s*╰/);
  // Viewport starts right under the 2-row session header + its hairline and is completely filled.
  const firstRow = headerRows + SESSION_HEADER_ROWS + 1;
  expect(frame[firstRow - 1]).toMatch(/^─+$/);
  const first = String(total - maxLines + 1).padStart(3, "0");
  const last = String(total).padStart(3, "0");
  expect(frame[firstRow]).toContain(`LINE-${first}`);
  expect(frame[firstRow + maxLines - 1]).toContain(`LINE-${last}`);
  expect(frame[firstRow + maxLines]!.trim().length).toBeGreaterThan(0);
}

describe("full-screen layout budgets", () => {
  const sizes: Array<[number, number]> = [
    [80, 24],
    [110, 32],
    [160, 45],
  ];
  const headerRows = 1;

  for (const [columns, rows] of sizes) {
    it(`SessionView fits exactly at ${columns}x${rows} with and without cards / plan / autocomplete`, async () => {
      const variants: Array<{ name: string; session: AgentSession; extra: Record<string, unknown> }> = [
        { name: "plain", session: makeSession(), extra: {} },
        { name: "waiting", session: makeSession({ status: "waiting_for_input", statusDetail: "git push?" }), extra: {} },
        { name: "quota", session: makeSession({ status: "quota_limited" }), extra: { plan } },
        {
          name: "interaction",
          session: makeSession({ status: "working" }),
          extra: { pendingInteraction: permission(4, 3), plan },
        },
        {
          name: "autocomplete",
          session: makeSession(),
          extra: {
            composerText: "/re",
            autocomplete: {
              kind: "command",
              selectedIdx: 0,
              candidates: [
                { kind: "command", insert: "/review", label: "/review", meta: "Review" },
                { kind: "command", insert: "/reset", label: "/reset" },
              ],
            },
          },
        },
        { name: "attach", session: makeSession({ status: "working" }), extra: { pendingAttachAfterTurn: true } },
        { name: "less", session: makeSession(), extra: { composerFocused: false, lessPromptMode: "search-fwd" } },
      ];
      for (const v of variants) {
        const lines = makeLines(120);
        const props = {
          session: v.session,
          lines,
          scrollOffset: 0,
          followMode: true,
          verbose: false,
          composerFocused: true,
          composerText: "",
          pendingAttachAfterTurn: false,
          handoffConfirmOpen: false,
          columns,
          rows,
          headerRows,
          ...v.extra,
        } as Parameters<typeof SessionView>[0];
        const frame = await mountFullScreen(<SessionView {...props} />, columns, rows, headerRows);
        // Recover the viewport height the view used: count LINE- rows.
        const maxLines = frame.filter((l) => /LINE-\d{3}/.test(l)).length;
        expect(maxLines, v.name).toBeGreaterThan(0);
        expectFilledViewport(frame, rows, headerRows, lines.length, maxLines);
      }
      // Plain layout matches the exported helper exactly.
      const plainFrame = await mountFullScreen(
        <SessionView
          session={makeSession()}
          lines={makeLines(120)}
          scrollOffset={0}
          followMode
          verbose={false}
          composerFocused
          composerText=""
          pendingAttachAfterTurn={false}
          handoffConfirmOpen={false}
          columns={columns}
          rows={rows}
          headerRows={headerRows}
        />,
        columns,
        rows,
        headerRows,
      );
      const expected = computeSessionViewLayout({
        columns,
        rows,
        headerRows,
        composerText: "",
        hasStatusBanner: false,
      }).maxStreamLines;
      expect(plainFrame.filter((l) => /LINE-\d{3}/.test(l)).length).toBe(expected);
    });

    it(`AssistantView fits exactly at ${columns}x${rows} with and without auth cards`, async () => {
      const base: AssistantStateSnapshot = {
        config: { enabled: true, harness: "codex" },
        bugReportRepo: "owner/repo",
        session: makeSession({ name: "assistant", kind: "assistant" }),
      };
      const variants: AssistantStateSnapshot[] = [
        base,
        {
          ...base,
          pendingCodeEditRequest: {
            id: "c1",
            reason: "Add quick filter hotkey",
            sourceRepoPath: "/src/hq2",
            requestedAt: new Date(0).toISOString(),
          } as AssistantStateSnapshot["pendingCodeEditRequest"],
        },
      ];
      for (const assistant of variants) {
        const frame = await mountFullScreen(
          <AssistantView
            assistant={assistant}
            installedHarnesses={[]}
            setupSelectedIdx={0}
            lines={makeLines(120)}
            scrollOffset={0}
            followMode
            verbose={false}
            spinnerFrame={0}
            composerFocused
            composerText=""
            columns={columns}
            rows={rows}
            headerRows={headerRows}
          />,
          columns,
          rows,
          headerRows,
        );
        const maxLines = frame.filter((l) => /LINE-\d{3}/.test(l)).length;
        expect(maxLines).toBe(
          computeAssistantViewportRows({
            rows,
            headerRows,
            composerLineCount: 1,
            hasAuthBanner: Boolean(assistant.pendingCodeEditRequest),
          }),
        );
        expectFilledViewport(frame, rows, headerRows, 120, maxLines);
        expect(frame.join("\n")).toContain("Message hq2 Assistant");
      }
    });
  }

  it("Assistant setup uses neutral styling and the EmptyState when no harness is installed", async () => {
    const tui = await renderTui(
      <AssistantView
        installedHarnesses={[]}
        setupSelectedIdx={0}
        lines={[]}
        scrollOffset={0}
        followMode
        verbose={false}
        spinnerFrame={0}
        composerFocused
        composerText=""
        columns={110}
        rows={32}
        headerRows={1}
      />,
    );
    expect(tui.lastFrame()).toContain("Set Up hq2 Assistant");
    expect(tui.lastFrame()).toContain("No supported harnesses detected");
    const fgs = new Set(tui.spans().flat().map((s) => s.fg));
    expect(fgs.has("warn")).toBe(false);
  });
});
