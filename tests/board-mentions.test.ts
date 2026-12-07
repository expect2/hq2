import { describe, expect, it, vi } from "vitest";
import {
  BoardRouter,
  extractMentions,
  stripQuotedAndCodeMentions,
  type WorkspaceRoutingContext,
} from "../src/daemon/board-router.js";
import type { AgentSession, BoardMessage, Team } from "../src/shared/protocol.js";
import { DEFAULT_POINT_PERSON_RANKING } from "../src/shared/workspace.js";

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  const name = overrides.name ?? "ella";
  return {
    id: overrides.id ?? `s_${name}`,
    name,
    teamId: overrides.teamId ?? "t_alpha",
    boardProfile: overrides.boardProfile ?? `alpha-${name}`,
    host: "local",
    harness: overrides.harness ?? "claude",
    model: overrides.model,
    settings: overrides.settings ?? {},
    cwd: "/repo",
    tmuxSession: `hq2-${name}`,
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-07T10:00:00Z",
    lastActivityAt: "2026-12-07T10:00:00Z",
    ...overrides,
  };
}

const teamAlpha: Team = {
  id: "t_alpha",
  name: "alpha",
  boardChannel: "hq/alpha",
  createdAt: "2026-12-07T10:00:00Z",
};

const teamBeta: Team = {
  id: "t_beta",
  name: "beta",
  boardChannel: "hq/beta",
  createdAt: "2026-12-07T10:00:00Z",
};

describe("stripQuotedAndCodeMentions & extractMentions", () => {
  it("strips single- and multi-backtick inline code spans while keeping unquoted mentions", () => {
    const single = extractMentions("@hq2/alpha-ella please check `@hq2/alpha-monk` and `@all`");
    expect(single.has("alpha-ella")).toBe(true);
    expect(single.has("alpha-monk")).toBe(false);
    expect(single.has("all")).toBe(false);

    const double = extractMentions("Ping @ella about ``@hq2/alpha-monk`` and `` `@monk` ``");
    expect(double.has("ella")).toBe(true);
    expect(double.has("alpha-monk")).toBe(false);
    expect(double.has("monk")).toBe(false);

    const tripleInline = extractMentions("```@hq2/alpha-monk``` @hq2/alpha-ella");
    expect(tripleInline.has("alpha-ella")).toBe(true);
    expect(tripleInline.has("alpha-monk")).toBe(false);

    const canonicalQuoted = extractMentions(
      "`@[vercel:user:FakeUser+alpha-monk]` -> @[vercel:user:FakeUser+alpha-ella]",
    );
    expect(canonicalQuoted.has("alpha-ella")).toBe(true);
    expect(canonicalQuoted.has("alpha-monk")).toBe(false);

    const backslashInsideCode = extractMentions("`\\@hq2/alpha-monk\\` @hq2/alpha-ella");
    expect(backslashInsideCode.has("alpha-ella")).toBe(true);
    expect(backslashInsideCode.has("alpha-monk")).toBe(false);

    const multiLineInline = extractMentions("Check `first line\n@hq2/alpha-monk` then @hq2/alpha-ella");
    expect(multiLineInline.has("alpha-ella")).toBe(true);
    expect(multiLineInline.has("alpha-monk")).toBe(false);
  });

  it("strips backtick and tilde fenced code blocks with or without language tags", () => {
    const backtickBlock = [
      "@hq2/alpha-ella before block",
      "```ts",
      "// @hq2/alpha-monk should be ignored",
      "const target = '@all';",
      "```",
      "and @alpha after block",
    ].join("\n");
    const btMentions = extractMentions(backtickBlock);
    expect(btMentions.has("alpha-ella")).toBe(true);
    expect(btMentions.has("alpha")).toBe(true);
    expect(btMentions.has("alpha-monk")).toBe(false);
    expect(btMentions.has("all")).toBe(false);

    const tildeBlock = [
      "~~~",
      "@hq2/alpha-monk inside tilde fence",
      "~~~",
      "~~~markdown",
      "@monk inside tagged tilde fence",
      "~~~",
      "@hq2/alpha-ella outside",
    ].join("\n");
    const tildeMentions = extractMentions(tildeBlock);
    expect(tildeMentions.has("alpha-ella")).toBe(true);
    expect(tildeMentions.has("alpha-monk")).toBe(false);
    expect(tildeMentions.has("monk")).toBe(false);

    // 4-backtick outer fence wrapping an inner 3-backtick block + CRLF endings
    const nestedFence = [
      "````markdown",
      "```",
      "@hq2/alpha-monk",
      "```",
      "@monk still inside 4-backtick fence",
      "````",
      "@hq2/alpha-ella outside",
    ].join("\r\n");
    const nestedMentions = extractMentions(nestedFence);
    expect(nestedMentions.has("alpha-ella")).toBe(true);
    expect(nestedMentions.has("alpha-monk")).toBe(false);
    expect(nestedMentions.has("monk")).toBe(false);

    // Indented fence inside a bullet/numbered list
    const indentedFence = [
      "1. Run:",
      "   ```bash",
      '   hq2 board post hq/alpha "@hq2/alpha-monk test"',
      "   ```",
      "@hq2/alpha-ella ready",
    ].join("\n");
    const indentedMentions = extractMentions(indentedFence);
    expect(indentedMentions.has("alpha-ella")).toBe(true);
    expect(indentedMentions.has("alpha-monk")).toBe(false);

    // Unclosed fenced block ignores code inside it while keeping mentions before it
    const unclosedFence = ["@hq2/alpha-ella see log:", "```", "@hq2/alpha-monk error"].join("\n");
    const unclosedMentions = extractMentions(unclosedFence);
    expect(unclosedMentions.has("alpha-ella")).toBe(true);
    expect(unclosedMentions.has("alpha-monk")).toBe(false);
  });

  it("strips single, indented, and nested Markdown blockquotes while preserving non-quoted lines", () => {
    const quoted = [
      "> @hq2/alpha-monk said we should ship",
      "  > @monk indented quote",
      ">> @all nested quote",
      "> > @hq2/alpha-donna spaced nested quote",
      ">@hq2/alpha-miles tight quote",
      "@hq2/alpha-ella please verify",
    ].join("\n");

    const mentions = extractMentions(quoted);
    expect(mentions.has("alpha-ella")).toBe(true);
    expect(mentions.has("alpha-monk")).toBe(false);
    expect(mentions.has("monk")).toBe(false);
    expect(mentions.has("all")).toBe(false);
    expect(mentions.has("alpha-donna")).toBe(false);
    expect(mentions.has("alpha-miles")).toBe(false);

    // A quoted fence opening inside a blockquote must not swallow later unquoted mentions
    const quotedFence = [
      "> ```ts",
      "> @hq2/alpha-monk",
      "",
      "@hq2/alpha-ella after quoted fence",
    ].join("\n");
    const qfMentions = extractMentions(quotedFence);
    expect(qfMentions.has("alpha-ella")).toBe(true);
    expect(qfMentions.has("alpha-monk")).toBe(false);
  });

  it("does not let unclosed backticks suppress subsequent real mentions", () => {
    const straySingle = "Watch out for ` here @hq2/alpha-ella please check";
    expect(stripQuotedAndCodeMentions(straySingle)).toContain("@hq2/alpha-ella");
    expect(extractMentions(straySingle).has("alpha-ella")).toBe(true);

    const strayTouching = "`@hq2/alpha-ella please check";
    expect(extractMentions(strayTouching).has("alpha-ella")).toBe(true);

    const strayDoubleThenSingleCode = "``unclosed `@hq2/alpha-monk` and @hq2/alpha-ella";
    const mixed = extractMentions(strayDoubleThenSingleCode);
    expect(mixed.has("alpha-ella")).toBe(true);
    expect(mixed.has("alpha-monk")).toBe(false);

    const strayAcrossParagraphs = [
      "First paragraph has a stray ` backtick.",
      "",
      "@hq2/alpha-ella please check `code` and `@hq2/alpha-monk`.",
    ].join("\n");
    const paraMentions = extractMentions(strayAcrossParagraphs);
    expect(paraMentions.has("alpha-ella")).toBe(true);
    expect(paraMentions.has("alpha-monk")).toBe(false);
  });
});

describe("BoardRouter.evaluateWakeups code-span & quote-safe mention routing", () => {
  const ella = makeSession({
    id: "s_ella",
    name: "ella",
    teamId: "t_alpha",
    boardProfile: "alpha-ella",
    model: "claude-haiku-4-5",
    settings: { effort: "low" },
  });
  const monk = makeSession({
    id: "s_monk",
    name: "monk",
    teamId: "t_alpha",
    boardProfile: "alpha-monk",
    model: "gemini-3-pro",
    settings: { effort: "high" },
  });
  const astra = makeSession({
    id: "s_astra",
    name: "astra",
    teamId: "t_alpha",
    boardProfile: "alpha-astra",
    model: "gpt-6.2-astra",
    settings: { effort: "xhigh" },
  });

  const baseWorkspace: WorkspaceRoutingContext = {
    groups: [],
    removedGroupChannels: [],
    pointPersonByConversation: {},
    pointPersonRanking: DEFAULT_POINT_PERSON_RANKING,
    removedThreadGuests: {},
  };

  it("wakes ONLY Ella (never Monk) when quoting Monk in inline code, fenced blocks, or blockquotes", () => {
    const router = new BoardRouter();
    const cases: Array<{ id: string; text: string }> = [
      {
        id: "m_inline_1",
        text: "@hq2/alpha-ella quoting `@hq2/alpha-monk` and ``@monk``",
      },
      {
        id: "m_fence_bt",
        text: [
          "@hq2/alpha-ella review this snippet:",
          "```ts",
          'const mention = "@hq2/alpha-monk";',
          "// @all",
          "```",
        ].join("\n"),
      },
      {
        id: "m_fence_tilde",
        text: [
          "~~~",
          "@hq2/alpha-monk",
          "~~~",
          "@hq2/alpha-ella can you take a look?",
        ].join("\n"),
      },
      {
        id: "m_quote",
        text: [
          "> @hq2/alpha-monk proposed option A",
          ">> @monk follow-up",
          "@hq2/alpha-ella what do you think?",
        ].join("\n"),
      },
      {
        id: "m_mixed_lines",
        text: [
          "> @hq2/alpha-monk earlier said `@all`",
          "```",
          "@monk",
          "```",
          "@hq2/alpha-ella please check `@hq2/alpha-monk`",
        ].join("\n"),
      },
    ];

    for (const [idx, c] of cases.entries()) {
      // Agent-to-agent message
      const agentMsg: BoardMessage = {
        id: `${c.id}_agent`,
        channel: "hq/alpha",
        text: c.text,
        createdAt: `2026-12-07T10:0${idx}:00Z`,
        by: { profile: "alpha-astra" },
      };
      const agentWakeups = router.evaluateWakeups(
        [agentMsg],
        [ella, monk, astra],
        [teamAlpha],
        1_000_000 + idx * 1_000,
        baseWorkspace,
      );
      expect(agentWakeups.map((w) => w.sessionId)).toEqual(["s_ella"]);
      expect(agentWakeups[0]!.event.reason).toBe("mention");
      // Original message text is preserved intact in the wakeup payload
      expect(agentWakeups[0]!.event.messages?.[0]?.text).toBe(c.text.trim());

      // Human message (with workspace)
      const humanMsg: BoardMessage = {
        id: `${c.id}_human`,
        channel: "hq/alpha",
        text: c.text,
        createdAt: `2026-12-07T10:1${idx}:00Z`,
        by: { handle: "operator" },
      };
      const humanWakeups = router.evaluateWakeups(
        [humanMsg],
        [ella, monk, astra],
        [teamAlpha],
        2_000_000 + idx * 1_000,
        baseWorkspace,
      );
      expect(humanWakeups.map((w) => w.sessionId)).toEqual(["s_ella"]);
      expect(humanWakeups[0]!.event.reason).toBe("mention");
    }
  });

  it("wakes nobody for unaddressed agent updates that only reference agents in code or quotes", () => {
    const router = new BoardRouter();
    const agentMessages: BoardMessage[] = [
      {
        id: "m_unaddr_1",
        channel: "hq/alpha",
        text: "Updated formatting for `@hq2/alpha-monk` and ``@all``.",
        createdAt: "2026-12-07T11:00:00Z",
        by: { profile: "alpha-astra" },
      },
      {
        id: "m_unaddr_2",
        channel: "hq/alpha",
        text: "```ts\n// @hq2/alpha-ella @hq2/alpha-monk\n```",
        createdAt: "2026-12-07T11:01:00Z",
        by: { profile: "alpha-astra" },
      },
      {
        id: "m_unaddr_3",
        channel: "hq/alpha",
        text: "> @hq2/alpha-ella said tests pass\n>> @monk agreed",
        createdAt: "2026-12-07T11:02:00Z",
        by: { profile: "alpha-astra" },
      },
      {
        id: "m_unaddr_4",
        channel: "hq/alpha",
        text: "Just a plain status update with no mentions.",
        createdAt: "2026-12-07T11:03:00Z",
        by: { profile: "alpha-astra" },
      },
    ];

    const wakeups = router.evaluateWakeups(
      agentMessages,
      [ella, monk, astra],
      [teamAlpha],
      3_000_000,
      baseWorkspace,
    );
    expect(wakeups).toEqual([]);
  });

  it("preserves point-person and decision-asker routing for unaddressed human messages (including quoted-only mentions)", () => {
    const router = new BoardRouter();

    // 1. Human post with only a quoted/code mention of Monk -> unaddressed -> routes to point person (Ella, smallest Claude)
    const teamPostWakeups = router.evaluateWakeups(
      [
        {
          id: "m_human_point_1",
          channel: "hq/alpha",
          text: "Why did `@hq2/alpha-monk` log this?\n> @monk: retry failed",
          createdAt: "2026-12-07T12:00:00Z",
          by: { handle: "operator" },
        },
      ],
      [ella, monk, astra],
      [teamAlpha],
      4_000_000,
      baseWorkspace,
    );
    expect(teamPostWakeups.map((w) => w.sessionId)).toEqual(["s_ella"]);
    expect(teamPostWakeups[0]!.event.reason).toBe("human_reply");

    // 2. Open decision thread authored by Astra -> human reply quoting Monk in code still routes to Astra (decision asker)
    router.evaluateWakeups(
      [
        {
          id: "m_decision_root",
          channel: "decisions",
          text: "Should we deploy the mention parser fix now?",
          labels: { request: "decision", status: "open" },
          createdAt: "2026-12-07T12:05:00Z",
          by: { profile: "alpha-astra" },
        },
      ],
      [ella, monk, astra],
      [teamAlpha],
      4_001_000,
      baseWorkspace,
    );

    const decisionReplyWakeups = router.evaluateWakeups(
      [
        {
          id: "m_decision_reply",
          channel: "decisions",
          threadId: "m_decision_root",
          text: "Yes, go ahead (saw `@hq2/alpha-monk` in the diff).",
          createdAt: "2026-12-07T12:06:00Z",
          by: { handle: "operator" },
        },
      ],
      [ella, monk, astra],
      [teamAlpha],
      4_002_000,
      baseWorkspace,
    );
    expect(decisionReplyWakeups.map((w) => w.sessionId)).toEqual(["s_astra"]);
    expect(decisionReplyWakeups[0]!.event.reason).toBe("human_reply");
  });

  it("still wakes real mentions after an unclosed backtick and avoids spurious ambiguity from quoted bare mentions", () => {
    const betaMonk = makeSession({
      id: "s_beta_monk",
      name: "monk",
      teamId: "t_beta",
      boardProfile: "beta-monk",
    });
    const onAmbiguousMention = vi.fn();
    const router = new BoardRouter();
    const ws: WorkspaceRoutingContext = {
      ...baseWorkspace,
      groups: [
        {
          id: "g1",
          name: "Joint",
          boardChannel: "hq-group/g1",
          memberTeamIds: ["t_alpha", "t_beta"],
          memberSessionIds: [],
          createdAt: "2026-12-07T10:00:00Z",
        },
      ],
      onAmbiguousMention,
    };

    // Unclosed backtick must not suppress `@hq2/alpha-ella`
    const unclosedWakeups = router.evaluateWakeups(
      [
        {
          id: "m_unclosed",
          channel: "hq/alpha",
          text: "Note ` @hq2/alpha-ella please check",
          createdAt: "2026-12-07T13:00:00Z",
          by: { profile: "alpha-astra" },
        },
      ],
      [ella, monk, astra, betaMonk],
      [teamAlpha, teamBeta],
      5_000_000,
      ws,
    );
    expect(unclosedWakeups.map((w) => w.sessionId)).toEqual(["s_ella"]);

    // Quoted ambiguous `@monk` inside code span must NOT trigger ambiguity error when real mention is `@hq2/alpha-ella`
    const quotedAmbiguousWakeups = router.evaluateWakeups(
      [
        {
          id: "m_quoted_ambig",
          channel: "hq-group/g1",
          text: "@hq2/alpha-ella do not type `@monk` without qualification",
          createdAt: "2026-12-07T13:01:00Z",
          by: { handle: "operator" },
        },
      ],
      [ella, monk, astra, betaMonk],
      [teamAlpha, teamBeta],
      5_001_000,
      ws,
    );
    expect(quotedAmbiguousWakeups.map((w) => w.sessionId)).toEqual(["s_ella"]);
    expect(onAmbiguousMention).not.toHaveBeenCalled();
  });

  it("deduplicates repeated message IDs inside a single pollOnce batch and evaluateWakeups batch (astra 931/939)", async () => {
    const ella = makeSession({ id: "s_ella", name: "ella", teamId: teamAlpha.id, boardProfile: "alpha-ella" });
    const astra = makeSession({ id: "s_astra", name: "astra", teamId: teamAlpha.id, boardProfile: "alpha-astra" });
    const dupMsg = {
      id: "reply_dup_37",
      threadId: "th_topic",
      channel: "hq/alpha",
      text: "@hq2/alpha-ella please check",
      createdAt: "2026-12-07T13:00:00.000Z",
      by: { profile: "alpha-astra" },
    };

    // 1. Direct evaluateWakeups with duplicated message ID in the same batch
    const directRouter = new BoardRouter();
    const directDecisions = directRouter.evaluateWakeups(
      [dupMsg, { ...dupMsg }],
      [ella, astra],
      [teamAlpha],
      Date.parse(dupMsg.createdAt),
    );
    expect(directDecisions).toHaveLength(1);
    expect(directDecisions[0]?.sessionId).toBe("s_ella");

    // 2. pollOnce with duplicated message ID in the same response
    const pollRouter = new BoardRouter({
      runner: async () => ({
        stdout: JSON.stringify({ messages: [dupMsg, { ...dupMsg }], cursor: "c2" }),
        stderr: "",
      }),
    });
    pollRouter.setCursor("c1");
    pollRouter.seedSeenMessageIds(["th_topic"]);
    const first = await pollRouter.pollOnce([ella, astra], [teamAlpha], Date.parse(dupMsg.createdAt));
    expect(first.wakeups).toHaveLength(1);
    expect(first.wakeups[0]?.sessionId).toBe("s_ella");
    expect(first.wakeups[0]?.event.messageId).toBe("reply_dup_37");
  });
});
