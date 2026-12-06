import { describe, expect, it, vi } from "vitest";
import { BoardRouter, type WorkspaceRoutingContext } from "../src/daemon/board-router.js";
import type { AgentSession, BoardMessage, Team } from "../src/shared/protocol.js";
import { DEFAULT_POINT_PERSON_RANKING } from "../src/shared/workspace.js";

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: overrides.id ?? "s1",
    name: overrides.name ?? "ella",
    teamId: overrides.teamId,
    boardProfile: overrides.boardProfile ?? `alpha-${overrides.name ?? "ella"}`,
    host: "local",
    harness: overrides.harness ?? "claude",
    model: overrides.model,
    settings: overrides.settings ?? {},
    cwd: "/repo",
    tmuxSession: `hq2-${overrides.name ?? "ella"}`,
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-06T10:00:00Z",
    lastActivityAt: "2026-12-06T10:00:00Z",
    ...overrides,
  };
}

const teamAlpha: Team = {
  id: "t_alpha",
  name: "alpha",
  boardChannel: "hq/alpha",
  createdAt: "2026-12-06T10:00:00Z",
};

describe("BoardRouter unified redesign routing (point person, @mention, @all, groups, removed guests)", () => {
  it("applies one exclusive decision to BOTH human posts and thread replies", () => {
    const ella = makeSession({
      id: "s_ella",
      name: "ella",
      teamId: "t_alpha",
      boardProfile: "alpha-ella",
      model: "claude-haiku-4-5",
      settings: { effort: "low" },
    });
    const neon = makeSession({
      id: "s_neon",
      name: "neon",
      teamId: "t_alpha",
      boardProfile: "alpha-neon",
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

    const router = new BoardRouter();
    // All 3 previously participated in thread msg_100
    router.seedThreadParticipation("msg_100", "alpha-ella");
    router.seedThreadParticipation("msg_100", "alpha-neon");
    router.seedThreadParticipation("msg_100", "alpha-astra");

    const wsCtx: WorkspaceRoutingContext = {
      groups: [],
      removedGroupChannels: [],
      pointPersonByConversation: {},
      pointPersonRanking: DEFAULT_POINT_PERSON_RANKING,
      removedThreadGuests: {},
    };

    // 1. Unmentioned top-level human post -> wakes ONLY point person (ella, smallest Claude)
    const topUnmentioned = router.evaluateWakeups(
      [
        {
          id: "msg_top_1",
          channel: "hq/alpha",
          text: "What did we decide about the migration window?",
          createdAt: "2026-12-06T10:05:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, neon, astra],
      [teamAlpha],
      1_000_000,
      wsCtx,
    );
    expect(topUnmentioned.map((w) => w.sessionId)).toEqual(["s_ella"]);

    // 2. Unmentioned human reply in 3-agent thread -> STILL wakes ONLY point person (ella), NOT all 3!
    const threadUnmentioned = router.evaluateWakeups(
      [
        {
          id: "msg_rep_1",
          channel: "hq/alpha",
          threadId: "msg_100",
          text: "Summarize the trade-off in 2 bullets",
          createdAt: "2026-12-06T10:06:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, neon, astra],
      [teamAlpha],
      1_001_000,
      wsCtx,
    );
    expect(threadUnmentioned.map((w) => w.sessionId)).toEqual(["s_ella"]);

    // 3. Explicit @mention in 3-agent thread -> wakes ONLY the named agent (neon), NOT ella or astra!
    const threadMention = router.evaluateWakeups(
      [
        {
          id: "msg_rep_2",
          channel: "hq/alpha",
          threadId: "msg_100",
          text: "@hq2/alpha-neon can you check the latency numbers?",
          createdAt: "2026-12-06T10:07:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, neon, astra],
      [teamAlpha],
      1_002_000,
      wsCtx,
    );
    expect(threadMention.map((w) => w.sessionId)).toEqual(["s_neon"]);

    // 4. @all in thread or top-level -> wakes every current member exactly once
    const allMention = router.evaluateWakeups(
      [
        {
          id: "msg_rep_3",
          channel: "hq/alpha",
          threadId: "msg_100",
          text: "@all weigh in on the launch checklist",
          createdAt: "2026-12-06T10:08:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, neon, astra],
      [teamAlpha],
      1_003_000,
      wsCtx,
    );
    expect(allMention.map((w) => w.sessionId).sort()).toEqual(["s_astra", "s_ella", "s_neon"]);
  });

  it("handles group chats with mixed teams + individuals, deduplicates @all, and silences removed groups", () => {
    const ella = makeSession({
      id: "s_ella",
      name: "ella",
      teamId: "t_alpha",
      boardProfile: "alpha-ella",
      model: "claude-sonnet-4-6",
    });
    const solo = makeSession({
      id: "s_solo",
      name: "miles",
      boardProfile: "solo-miles",
      model: "gemini-3-flash",
    });
    const asst = makeSession({
      id: "s_hq2",
      name: "hq2-assistant",
      kind: "assistant",
      model: "claude-haiku-4-5",
    });

    const router = new BoardRouter();
    const activeCtx: WorkspaceRoutingContext = {
      groups: [
        {
          id: "g1",
          name: "Launch Group",
          boardChannel: "hq/group-g1",
          memberTeamIds: ["t_alpha"],
          memberSessionIds: ["s_ella", "s_solo"], // s_ella overlaps team + direct
          includesAssistant: true,
          pointPersonId: "s_hq2",
          createdAt: "2026-12-06T10:00:00Z",
        },
        {
          id: "g2",
          name: "Ops Group",
          boardChannel: "hq/group-g2",
          memberTeamIds: [],
          memberSessionIds: ["s_solo"],
          includesAssistant: true,
          pointPersonId: "s_hq2",
          createdAt: "2026-12-06T10:00:00Z",
        },
      ],
      removedGroupChannels: ["hq/group-old"],
      pointPersonByConversation: {},
      pointPersonRanking: DEFAULT_POINT_PERSON_RANKING,
      removedThreadGuests: {},
      assistantSession: asst,
    };

    // Unmentioned post in both groups simultaneously wakes hq2 with distinct channels/threadIds
    const twoGroups = router.evaluateWakeups(
      [
        {
          id: "msg_g1",
          channel: "hq/group-g1",
          text: "Status check on Launch?",
          createdAt: "2026-12-06T10:10:00Z",
          by: { handle: "meir" },
        },
        {
          id: "msg_g2",
          channel: "hq/group-g2",
          text: "Status check on Ops?",
          createdAt: "2026-12-06T10:10:01Z",
          by: { handle: "meir" },
        },
      ],
      [ella, solo, asst],
      [teamAlpha],
      2_000_000,
      activeCtx,
    );
    expect(twoGroups).toHaveLength(2);
    expect(twoGroups[0]!.sessionId).toBe("s_hq2");
    expect(twoGroups[0]!.event.channel).toBe("hq/group-g1");
    expect(twoGroups[0]!.event.threadId).toBe("msg_g1");
    expect(twoGroups[1]!.sessionId).toBe("s_hq2");
    expect(twoGroups[1]!.event.channel).toBe("hq/group-g2");
    expect(twoGroups[1]!.event.threadId).toBe("msg_g2");

    // @all in g1 deduplicates overlapping s_ella and wakes each member once
    const groupAll = router.evaluateWakeups(
      [
        {
          id: "msg_g1_all",
          channel: "hq/group-g1",
          text: "@all sync up",
          createdAt: "2026-12-06T10:11:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, solo, asst],
      [teamAlpha],
      2_001_000,
      activeCtx,
    );
    expect(groupAll.map((w) => w.sessionId).sort()).toEqual(["s_ella", "s_hq2", "s_solo"]);

    // Removed group channel produces ZERO wakeups even with @all and explicit @mention
    const removedWakeups = router.evaluateWakeups(
      [
        {
          id: "msg_old_1",
          channel: "hq/group-old",
          text: "@all @hq2/alpha-ella are you there?",
          createdAt: "2026-12-06T10:12:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, solo, asst],
      [teamAlpha],
      2_002_000,
      activeCtx,
    );
    expect(removedWakeups).toHaveLength(0);
  });

  it("keeps removed thread guests silent across restarts until explicitly re-mentioned", () => {
    const ella = makeSession({
      id: "s_ella",
      name: "ella",
      teamId: "t_alpha",
      boardProfile: "alpha-ella",
      model: "claude-sonnet-4-6",
    });
    const guest = makeSession({
      id: "s_guest",
      name: "dizzy",
      teamId: "t_other",
      boardProfile: "other-dizzy",
      model: "gemini-3-pro",
    });

    const onGuestReinvited = vi.fn();
    const router = new BoardRouter();
    router.seedThreadParticipation("msg_thr", "alpha-ella");
    router.seedThreadParticipation("msg_thr", "other-dizzy");

    const wsCtx: WorkspaceRoutingContext = {
      groups: [],
      removedGroupChannels: [],
      pointPersonByConversation: {},
      pointPersonRanking: DEFAULT_POINT_PERSON_RANKING,
      removedThreadGuests: {
        msg_thr: ["other-dizzy"],
      },
      onGuestReinvited,
    };

    // Unmentioned reply does NOT wake removed guest
    const unmentioned = router.evaluateWakeups(
      [
        {
          id: "msg_thr_2",
          channel: "hq/alpha",
          threadId: "msg_thr",
          text: "Follow up question",
          createdAt: "2026-12-06T10:20:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, guest],
      [teamAlpha],
      3_000_000,
      wsCtx,
    );
    expect(unmentioned.map((w) => w.sessionId)).toEqual(["s_ella"]);
    expect(onGuestReinvited).not.toHaveBeenCalled();

    // Explicit re-mention DOES wake the guest and invokes onGuestReinvited
    const reinvited = router.evaluateWakeups(
      [
        {
          id: "msg_thr_3",
          channel: "hq/alpha",
          threadId: "msg_thr",
          text: "@hq2/other-dizzy actually come back for one question",
          createdAt: "2026-12-06T10:21:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, guest],
      [teamAlpha],
      3_001_000,
      wsCtx,
    );
    expect(reinvited.map((w) => w.sessionId)).toEqual(["s_guest"]);
    expect(onGuestReinvited).toHaveBeenCalledWith("msg_thr", "other-dizzy");
  });

  it("never wakes hq2 on @hq2/<profile>, never redirects stopped explicit mentions, and routes decision answers & non-team replies accurately", () => {
    const ella = makeSession({
      id: "s_ella",
      name: "ella",
      teamId: "t_alpha",
      boardProfile: "alpha-ella",
      model: "claude-haiku-4-5",
      settings: { effort: "low" },
    });
    const wayne = makeSession({
      id: "s_wayne",
      name: "wayne",
      teamId: "t_alpha",
      boardProfile: "alpha-wayne",
      model: "gemini-3-pro",
      settings: { effort: "high" },
    });
    const stoppedMiles = makeSession({
      id: "s_miles",
      name: "miles",
      teamId: "t_alpha",
      boardProfile: "alpha-miles",
      desiredState: "stopped",
      status: "stopped",
    });
    const solo = makeSession({
      id: "s_solo",
      name: "dizzy",
      boardProfile: "solo-dizzy",
    });
    const asst = makeSession({
      id: "s_hq2",
      name: "hq2-assistant",
      kind: "assistant",
      model: "claude-haiku-4-5",
    });

    const router = new BoardRouter();
    const wsCtx: WorkspaceRoutingContext = {
      groups: [],
      removedGroupChannels: [],
      pointPersonByConversation: {},
      pointPersonRanking: DEFAULT_POINT_PERSON_RANKING,
      removedThreadGuests: {},
      assistantSession: asst,
    };

    // 1. Qualified @hq2/alpha-wayne wakes ONLY wayne — NEVER hq2 assistant (review 450 #1, 453 B)!
    const qual = router.evaluateWakeups(
      [
        {
          id: "m_q1",
          channel: "hq/alpha",
          text: "@hq2/alpha-wayne status?",
          createdAt: "2026-12-06T11:00:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, wayne, stoppedMiles, solo, asst],
      [teamAlpha],
      4_000_000,
      wsCtx,
    );
    expect(qual.map((w) => w.sessionId)).toEqual(["s_wayne"]);

    // 2. Addressing stopped @miles does NOT silently redirect to ella or hq2 (review 450 #1, 453 B)!
    const toStopped = router.evaluateWakeups(
      [
        {
          id: "m_q2",
          channel: "hq/alpha",
          text: "@miles status?",
          createdAt: "2026-12-06T11:01:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, wayne, stoppedMiles, solo, asst],
      [teamAlpha],
      4_001_000,
      wsCtx,
    );
    expect(toStopped).toHaveLength(0);

    // 3. Unmentioned human answer to Wayne's open decision wakes WAYNE (the asking agent), NOT point person ella (review 453 B)!
    router.evaluateWakeups(
      [
        {
          id: "m_dec_root",
          channel: "hq/alpha",
          text: "Should we enable strict mode?",
          labels: { status: "open", request: "decision" },
          createdAt: "2026-12-06T11:02:00Z",
          by: { profile: "alpha-wayne" },
        },
      ],
      [ella, wayne, stoppedMiles, solo, asst],
      [teamAlpha],
      4_002_000,
      wsCtx,
    );
    const decAnswer = router.evaluateWakeups(
      [
        {
          id: "m_dec_rep",
          channel: "hq/alpha",
          threadId: "m_dec_root",
          text: "Yes, enable strict mode.",
          createdAt: "2026-12-06T11:03:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, wayne, stoppedMiles, solo, asst],
      [teamAlpha],
      4_003_000,
      wsCtx,
    );
    expect(decAnswer.map((w) => w.sessionId)).toEqual(["s_wayne"]);

    // 4. Unmentioned reply in a non-team/group thread wakes the active thread participant (review 453 B)!
    router.seedThreadParticipation("m_solo_thr", "solo-dizzy");
    const nonTeamReply = router.evaluateWakeups(
      [
        {
          id: "m_solo_rep",
          channel: "hq/messages",
          threadId: "m_solo_thr",
          text: "Looks good, ship it",
          createdAt: "2026-12-06T11:04:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, wayne, stoppedMiles, solo, asst],
      [teamAlpha],
      4_004_000,
      wsCtx,
    );
    expect(nonTeamReply.map((w) => w.sessionId)).toEqual(["s_solo"]);

    // 5. Durable decision routing across daemon restart (review 476 #2):
    //    Fresh BoardRouter with empty in-memory threadRootMeta MUST still route an unmentioned
    //    decision answer to the asking agent using persisted `decisionThreadAuthors`!
    const persistedDecisionAuthors: Record<string, string> = {};
    const routerBeforeRestart = new BoardRouter({ useDirectHttp: false });
    routerBeforeRestart.evaluateWakeups(
      [
        {
          id: "m_dec_durable",
          channel: "hq/alpha",
          text: "Should we enable strict TLS?",
          createdAt: "2026-12-06T12:00:00Z",
          by: { profile: "alpha-wayne" },
          labels: { status: "open", request: "decision" },
        },
      ],
      [ella, wayne, stoppedMiles, solo, asst],
      [teamAlpha],
      5_000_000,
      {
        ...wsCtx,
        decisionThreadAuthors: persistedDecisionAuthors,
        onDecisionThreadRoot: (tid, prof) => {
          persistedDecisionAuthors[tid] = prof;
        },
      },
    );
    expect(persistedDecisionAuthors["m_dec_durable"]).toBe("alpha-wayne");

    // Brand new BoardRouter instance (simulates daemon restart!)
    const routerAfterRestart = new BoardRouter({ useDirectHttp: false });
    const afterRestartReply = routerAfterRestart.evaluateWakeups(
      [
        {
          id: "m_dec_durable_rep",
          channel: "hq/alpha",
          threadId: "m_dec_durable",
          text: "Yes, enforce TLS 1.3",
          createdAt: "2026-12-06T12:30:00Z",
          by: { handle: "meir" },
        },
      ],
      [ella, wayne, stoppedMiles, solo, asst],
      [teamAlpha],
      5_010_000,
      {
        ...wsCtx,
        decisionThreadAuthors: persistedDecisionAuthors,
      },
    );
    expect(afterRestartReply.map((w) => w.sessionId)).toEqual(["s_wayne"]);
  });
});
