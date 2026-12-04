import { describe, expect, it } from "vitest";
import type { BoardThread, BoardThreadSummary } from "../src/shared/protocol.js";
import {
  BOARD_MIN_PANE_COLS,
  BOARD_PANE_HEADER_ROWS,
  BoardView,
  type BoardViewProps,
  buildBoardFeedBlocks,
  buildChannelItems,
  buildThreadRenderLines,
  computeBoardLayout,
  filterThreadsForChannel,
  sliceBoardFeedWindow,
  type ThreadRenderLine,
} from "../src/tui/BoardView.js";
import { filterThreadLines, findMatchingLineIndices, getThreadLineSearchText } from "../src/tui/less-pager.js";
import { renderTui } from "./helpers/tui.js";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const FOCUS_TOKENS = ["accent", "focus", "link"];

function summaries(): BoardThreadSummary[] {
  return [
    {
      id: "t1",
      channel: "hq/billing-v2",
      title: "Should metered usage aggregate **hourly** or daily?",
      preview: "Hourly matches our webhook cadence.",
      authorLabel: "@billing-v2-lead",
      isHuman: false,
      labels: { status: "open", team: "billing" },
      replyCount: 3,
      createdAt: "2026-11-28T10:00:00Z",
      updatedAt: "2026-11-28T11:00:00Z",
    },
    {
      id: "t2",
      channel: "hq/billing-v2",
      title: "Deployed `billing-api` to preview, ping @billing-v2-miles for smoke tests",
      preview: "",
      authorLabel: "@billing-v2-miles",
      isHuman: false,
      labels: { status: "verified" },
      replyCount: 0,
      createdAt: "2026-11-28T11:00:00Z",
      updatedAt: "2026-11-28T11:00:00Z",
    },
    {
      id: "t3",
      channel: "ops/alerts",
      title: "Board poller stalls on 502 — retry with backoff",
      preview: "",
      authorLabel: "operator",
      isHuman: true,
      labels: {},
      replyCount: 1,
      createdAt: "2026-11-28T11:30:00Z",
      updatedAt: "2026-11-28T11:40:00Z",
    },
  ];
}

const MARKDOWN_ROOT = [
  "## Rollout plan",
  "",
  "We need **two** things from @billing-v2-miles in #hq/billing-v2:",
  "",
  "- list item one",
  "- list item two with `inline code`",
  "",
  "```sh",
  "npm run test -- --grep metered",
  "```",
  "",
  "| step | owner |",
  "| --- | --- |",
  "| deploy | lead |",
  "",
  "See [the runbook](https://example.com/runbook).",
].join("\n");

function markdownThread(replies = 1): BoardThread {
  return {
    root: {
      id: "t1",
      channel: "hq/billing-v2",
      text: MARKDOWN_ROOT,
      createdAt: "2026-11-28T10:00:00Z",
      by: { profile: "billing-v2-lead" },
      labels: { status: "open" },
    },
    replies: Array.from({ length: replies }, (_, i) => ({
      id: `r${i + 1}`,
      channel: "hq/billing-v2",
      threadId: "t1",
      text: i === 0 ? "Hourly matches our **webhook** cadence." : `Line ${String(i + 1).padStart(3, "0")} reply`,
      createdAt: "2026-11-28T10:05:00Z",
      by: { profile: i % 2 === 0 ? "billing-v2-miles" : "billing-v2-lead" },
    })),
  };
}

function baseProps(columns: number, rows: number, overrides: Partial<BoardViewProps> = {}): BoardViewProps {
  const threads = summaries();
  const channelItems = buildChannelItems(["hq/billing-v2", "ops/alerts"], threads);
  return {
    boardStatus: "board",
    channelItems,
    selectedChannelIdx: 0,
    visibleThreads: filterThreadsForChannel(threads, channelItems[0]!.key),
    selectedThreadIdx: 2,
    threadDrawerOpen: false,
    activeThread: null,
    threadLines: [],
    totalUnfilteredThreadLines: 0,
    loadingThread: false,
    loadingBoard: false,
    spinnerFrame: 0,
    focusedPane: "messages",
    threadScrollOffset: 0,
    threadSearchQuery: null,
    threadSearchHighlightOn: false,
    threadMatchLineSet: new Set(),
    threadActiveMatchLine: null,
    threadFilterPattern: null,
    threadFollowMode: false,
    threadPromptMode: "none",
    threadPromptText: "",
    threadCountPrefix: "",
    threadStatusMessage: null,
    composerMode: "board-post",
    composerFocused: false,
    composerText: "",
    postTargetChannel: "hq/billing-v2",
    columns,
    rows,
    headerRows: 0,
    nowMs: NOW,
    ...overrides,
  };
}

function drawerProps(
  columns: number,
  rows: number,
  thread: BoardThread,
  overrides: Partial<BoardViewProps> = {},
): BoardViewProps & { lines: ThreadRenderLine[] } {
  const hasInput = (overrides.composerMode ?? "board-reply") !== "none" || (overrides.threadPromptMode ?? "none") !== "none";
  const layout = computeBoardLayout(columns, rows, hasInput, 0, 0, true);
  const lines = buildThreadRenderLines(thread, Math.max(20, layout.threadWidth - 2));
  return {
    ...baseProps(columns, rows, {
      threadDrawerOpen: true,
      activeThread: thread,
      threadLines: lines,
      totalUnfilteredThreadLines: lines.length,
      focusedPane: "thread",
      composerMode: "board-reply",
      replyTargetChannel: thread.root.channel,
      selectedThreadIdx: 0,
      ...overrides,
    }),
    lines,
  };
}

const SIZES: Array<[number, number]> = [
  [80, 24],
  [110, 32],
  [160, 45],
];

describe("Board view (slick layout)", () => {
  for (const [columns, rows] of SIZES) {
    it(`renders the channel view at ${columns}x${rows} without garbled rows or bracketed key hints`, async () => {
      const props = baseProps(columns, rows);
      const tui = await renderTui(<BoardView {...props} />, { columns, rows });
      const frame = tui.lastFrame();
      const lines = frame.split("\n");
      const layout = computeBoardLayout(columns, rows, true, 0, 0, false);

      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(layout.channelsWidth).toBeGreaterThan(0);
      expect(columns - layout.channelsWidth).toBeGreaterThanOrEqual(BOARD_MIN_PANE_COLS);
      expect(frame).toContain("Channels");
      expect(frame).toContain("All activity (3 messages)");
      expect(frame).toContain("Open decisions");
      expect(frame).toContain("Message #hq/billing-v2");
      // Each message header renders on its own row with author, #channel (All view) and chips.
      const leadRow = lines.find((l) => l.includes("@billing-v2-lead") && l.includes("#hq/billing-v2"));
      expect(leadRow).toBeDefined();
      expect(leadRow).toContain("status open");
      expect(frame).toContain("Board poller stalls on 502");
      expect(frame).toContain("↳ 3 replies");
      // Markdown inline styles are applied (no raw `**` / backticks in feed previews).
      expect(frame).not.toContain("**hourly**");
      expect(frame).not.toContain("`billing-api`");
      // No `[k]` bracket hints and no legacy hint text anywhere in the Board frame.
      expect(frame).not.toMatch(/\[[^\]\n]{1,14}\]/);
      expect(frame).not.toContain("Enter thread");
      expect(frame).not.toContain("Enter send");
      // Composer is a rounded floating frame whose bottom border is the last Board row.
      const bodyRows = rows - 0 - 1;
      const bottomIdx = lines.findIndex((l) => l.includes("╰"));
      expect(bottomIdx).toBe(bodyRows - 1);
      // Exactly one hairline seam between rail and feed: no double `││` seams.
      expect(frame).not.toContain("││");

      const spans = tui.spans();
      const channelSpan = spans.flat().find((s) => s.text.includes("#hq/billing-v2") && !s.text.includes("Message"));
      expect(FOCUS_TOKENS).toContain(channelSpan?.fg);
      const authorSpan = spans.flat().find((s) => s.text.includes("@billing-v2-miles") && s.bold);
      expect(authorSpan?.fg).toBe("ink");
      const openChip = spans.flat().find((s) => s.text === "open");
      expect(openChip?.fg).toBe("warn");
      // The chip may be cut with `…` at narrow widths; its colour must survive.
      const verifiedChip = spans.flat().find((s) => /^verif/.test(s.text));
      expect(verifiedChip?.fg).toBe("working");
      // Composer: `› ` lead glyph before the textarea, like every other composer.
      const composerRow = lines.find((l) => l.includes("│ › "));
      expect(composerRow, "composer row starts with `› `").toBeDefined();
      // The selected feed row's `▎` rail never fuses with the channels hairline (`│▎`).
      expect(frame).not.toContain("│▎");
      expect(lines.some((l) => /│ ▎ /.test(l))).toBe(true);
      await tui.unmount();
    });

    it(`renders the thread drawer at ${columns}x${rows} with a sane pane split`, async () => {
      const { lines: _lines, ...props } = drawerProps(columns, rows, markdownThread(), { composerFocused: true });
      const layout = computeBoardLayout(columns, rows, true, 0, 0, true);
      const tui = await renderTui(<BoardView {...props} />, { columns, rows });
      const frame = tui.lastFrame();
      expect(frame.split("\n").length).toBeLessThanOrEqual(rows);
      expect(frame).toContain("Thread · #hq/billing-v2");
      expect(frame).toContain("Reply in thread · #hq/billing-v2");
      // Rail auto-collapses while the drawer is open.
      expect(frame).not.toContain("Channels");
      if (layout.messagesWidth > 0) {
        expect(layout.messagesWidth).toBeGreaterThanOrEqual(BOARD_MIN_PANE_COLS);
        expect(layout.threadWidth).toBeGreaterThanOrEqual(BOARD_MIN_PANE_COLS);
        expect(frame).toContain("All activity");
      } else {
        // 80 columns: single-pane drawer instead of two cramped panes.
        expect(columns).toBeLessThan(100);
        expect(frame).not.toContain("All activity");
      }
      expect(frame).not.toMatch(/\[[^\]\n]{1,14}\]/);
      expect(frame).not.toContain("││");
      await tui.unmount();
    });
  }

  for (const [columns, rows] of [
    [80, 24],
    [120, 32],
  ] as Array<[number, number]>) {
    it(`keeps one blank column between thread content and the scrollbar at ${columns}x${rows}`, async () => {
      const long = markdownThread(12);
      const thread: BoardThread = { ...long, root: { ...long.root, text: "Short root message." } };
      const { lines: _l, ...props } = drawerProps(columns, rows, thread, { threadScrollOffset: 0 });
      const tui = await renderTui(<BoardView {...props} />, { columns, rows });
      const frame = tui.lastFrame().split("\n");
      const scrollRows = frame.filter((l) => {
        const ch = [...l];
        return ch.length === columns && /[┃│]/.test(ch[columns - 1]!);
      });
      expect(scrollRows.length).toBeGreaterThan(3);
      for (const row of scrollRows) {
        expect([...row][columns - 2], `gap before scrollbar in ${JSON.stringify(row)}`).toBe(" ");
      }
      const divider = frame.find((l) => l.includes("── 12 replies"));
      expect(divider).toBeDefined();
      expect([...divider!][columns - 3]).toBe("─");
      expect([...divider!][columns - 2]).toBe(" ");
      await tui.unmount();
    });
  }

  it("formats human authors without `@` in both the feed and the thread drawer", async () => {
    const thread: BoardThread = {
      root: { id: "h1", channel: "general", text: "Freeze on Friday", createdAt: "2026-11-28T10:00:00Z", by: { handle: "operator" } },
      replies: [
        { id: "h2", channel: "general", threadId: "h1", text: "ack", createdAt: "2026-11-28T10:01:00Z", by: { handle: "@you" } },
        { id: "h3", channel: "general", threadId: "h1", text: "on it", createdAt: "2026-11-28T10:02:00Z", by: { profile: "billing-v2-miles" } },
      ],
    };
    const headers = buildThreadRenderLines(thread, 60).filter((l) => l.kind === "header");
    expect(headers.map((h) => (h.kind === "header" ? h.author : ""))).toEqual(["operator", "you", "@billing-v2-miles"]);
    const blocks = buildBoardFeedBlocks(
      [{ ...summaries()[2]!, authorLabel: "@you", isHuman: true }, summaries()[1]!],
      60,
      { showChannel: false, nowMs: NOW },
    );
    expect(blocks[0]!.rows[0]![0]!.text).toBe("you");
    expect(blocks[1]!.rows[0]![0]!.text).toBe("@billing-v2-miles");
  });

  it("renders thread bodies as styled Markdown while search still finds text in code fences and list items", async () => {
    const columns = 110;
    const rows = 40;
    const thread = markdownThread();
    const { lines, ...props } = drawerProps(columns, rows, thread);

    // Every line keeps a plain `text` projection.
    const bodyTexts = lines.filter((l) => l.kind === "body").map((l) => getThreadLineSearchText(l));
    expect(bodyTexts.some((t) => t.includes("npm run test -- --grep metered"))).toBe(true);
    expect(bodyTexts.some((t) => t.includes("list item two"))).toBe(true);
    expect(bodyTexts.some((t) => t.includes("**"))).toBe(false);

    const codeIdx = findMatchingLineIndices(lines, "grep metered");
    const listIdx = findMatchingLineIndices(lines, "list item two");
    expect(codeIdx).toHaveLength(1);
    expect(listIdx).toHaveLength(1);
    expect(filterThreadLines(lines, "list item").length).toBe(2);

    const matchSet = new Set([...codeIdx, ...listIdx]);
    const tui = await renderTui(
      <BoardView
        {...props}
        threadSearchQuery="list item two"
        threadSearchHighlightOn
        threadMatchLineSet={matchSet}
        threadActiveMatchLine={listIdx[0]!}
      />,
      { columns, rows },
    );
    const frame = tui.lastFrame();
    expect(frame).toContain("Rollout plan");
    expect(frame).not.toContain("## Rollout plan");
    expect(frame).toContain("• list item one");
    expect(frame).toContain("npm run test -- --grep metered");
    expect(frame).toContain("Hourly matches our webhook cadence.");

    const spans = tui.spans();
    const flat = spans.flat();
    const heading = flat.find((s) => s.text.includes("Rollout plan"));
    expect(heading?.bold).toBe(true);
    const mention = flat.find((s) => s.text === "@billing-v2-miles");
    expect(FOCUS_TOKENS).toContain(mention?.fg);
    const bold = flat.find((s) => s.text === "two");
    expect(bold?.bold).toBe(true);

    // The active match row is highlighted on the selection surface with a focus gutter mark.
    const listRow = spans.find((row) => row.map((s) => s.text).join("").includes("list item two"));
    expect(listRow?.some((s) => s.bg === "selection")).toBe(true);
    expect(listRow?.some((s) => s.text.includes("▌") && FOCUS_TOKENS.includes(s.fg ?? ""))).toBe(true);
    // The code-fence match is highlighted too, but not as the active match.
    const codeRow = spans.find((row) => row.map((s) => s.text).join("").includes("grep metered"));
    expect(codeRow?.some((s) => s.bg === "selection")).toBe(true);
    await tui.unmount();
  });

  it("renders exactly maxThreadLines thread rows and keeps the composer at the bottom", async () => {
    const columns = 110;
    const rows = 32;
    const thread = markdownThread(60);
    const { lines, ...props } = drawerProps(columns, rows, thread);
    const layout = computeBoardLayout(columns, rows, true, 0, 0, true);
    const scroll = Math.max(0, lines.length - layout.maxThreadLines);
    const tui = await renderTui(<BoardView {...props} threadScrollOffset={scroll} />, { columns, rows });
    const frame = tui.lastFrame().split("\n");

    const visible = lines.slice(scroll, scroll + layout.maxThreadLines);
    const lastVisible = visible.filter((l) => l.kind === "body" && l.text).at(-1)!;
    const firstHidden = lines.slice(0, scroll).filter((l) => l.kind === "body" && /Line \d+/.test(l.text)).at(-1)!;
    expect(frame.some((r) => r.includes((lastVisible as { text: string }).text))).toBe(true);
    expect(frame.some((r) => r.includes((firstHidden as { text: string }).text))).toBe(false);
    expect(frame.join("\n")).toContain("(100%)");

    // Title row + rule, then exactly maxThreadLines rows, then the 3-row composer frame.
    const bodyRows = rows - 1;
    expect(BOARD_PANE_HEADER_ROWS + layout.maxThreadLines + 3).toBe(bodyRows);
    expect(frame[bodyRows - 1]).toContain("╰");
    expect(frame[bodyRows - 3]).toContain("╭");
    // Scrollbar thumb is drawn because the thread overflows.
    expect(frame.join("\n")).toContain("┃");
    await tui.unmount();
  });

  it("reserves a status row instead of a composer when no input bar is active", async () => {
    const columns = 110;
    const rows = 30;
    const thread = markdownThread(40);
    const { lines, ...props } = drawerProps(columns, rows, thread, {
      composerMode: "none",
      threadStatusMessage: "match 1/1",
    });
    const layout = computeBoardLayout(columns, rows, false, 0, 0, true);
    expect(BOARD_PANE_HEADER_ROWS + layout.maxThreadLines + 1).toBe(rows - 1);
    const tui = await renderTui(<BoardView {...props} threadScrollOffset={lines.length} />, { columns, rows });
    const frame = tui.lastFrame().split("\n");
    expect(frame[rows - 2]).toContain("match 1/1");
    await tui.unmount();
  });

  it("keeps feed windows within maxFeedLines", () => {
    for (const [columns, rows] of SIZES) {
      const layout = computeBoardLayout(columns, rows, true, 0, 0, false);
      const many = Array.from({ length: 30 }, (_, i) => ({ ...summaries()[i % 3]!, id: `m${i}` }));
      const blocks = buildBoardFeedBlocks(many, layout.messagesWidth - 4, { showChannel: true, nowMs: NOW });
      for (const sel of [0, 10, 29]) {
        const win = sliceBoardFeedWindow(blocks, sel, layout.maxFeedLines);
        expect(win.usedRows).toBeLessThanOrEqual(layout.maxFeedLines);
        expect(win.visible.some((b) => b.actualIdx === sel)).toBe(true);
      }
      for (const b of blocks) expect(b.height).toBeLessThanOrEqual(4);
    }
  });

  it("shows calm loading, empty and not-configured states", async () => {
    const empty = await renderTui(<BoardView {...baseProps(110, 32, { visibleThreads: [] })} />);
    expect(empty.lastFrame()).toContain("No messages in All activity yet");
    await empty.unmount();

    const loading = await renderTui(<BoardView {...baseProps(110, 32, { visibleThreads: [], loadingBoard: true })} />);
    expect(loading.lastFrame()).toContain("Loading All activity…");
    await loading.unmount();

    const auth = await renderTui(
      <BoardView
        {...baseProps(110, 32, {
          visibleThreads: [],
          boardAuth: { state: "unauthenticated" } as BoardViewProps["boardAuth"],
        })}
      />,
    );
    const frame = auth.lastFrame();
    expect(frame).toContain("Vercel login required");
    expect(frame).toContain("L vercel login");
    expect(frame).not.toMatch(/\[[^\]\n]{1,14}\]/);
    await auth.unmount();
  });

  it("dims optimistic messages with a sending spinner", async () => {
    const pending: BoardThreadSummary = {
      ...summaries()[1]!,
      id: "optimistic:1",
      title: "deploying now",
      labels: {},
    };
    const tui = await renderTui(
      <BoardView {...baseProps(110, 32, { visibleThreads: [...summaries(), pending], selectedThreadIdx: 3 })} />,
    );
    expect(tui.lastFrame()).toContain("sending…");
    const body = tui.spans().flat().find((s) => s.text.includes("deploying now"));
    expect(body?.fg).toBe("dim");
    await tui.unmount();
  });
  it("shows composer line counters in the frame's bottom title without brackets", async () => {
    const multi = await renderTui(
      <BoardView {...baseProps(110, 32, { composerFocused: true, composerText: "First line\nSecond line" })} />,
    );
    const frame = multi.lastFrame();
    expect(frame).toContain("2 lines");
    expect(frame).not.toContain("[2 lines]");
    const bottom = frame.split("\n").find((l) => l.includes("╰"));
    expect(bottom).toContain("2 lines");
    await multi.unmount();

    const long = "word ".repeat(120) + "TAIL_END";
    const { lines: _l, ...props } = drawerProps(110, 32, markdownThread(), { composerFocused: true, composerText: long });
    const tui = await renderTui(<BoardView {...props} />);
    expect(tui.lastFrame()).toMatch(/↑\d+/);
    expect(tui.lastFrame()).not.toContain("[↑");
    await tui.unmount();
  });
});
