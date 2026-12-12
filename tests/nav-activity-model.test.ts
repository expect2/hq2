import { describe, expect, it } from "vitest";
import type { BoardThreadSummary, DaemonSnapshot } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { buildActivityItems } from "../src/tui/redesign/model.js";
import { emptyReadState, markThreadSeen } from "../src/tui/redesign/nav-model.js";
import { newForYouOf, newForYouWord, requestKindWord } from "../src/tui/redesign/ActivityPane.js";

const WEB = { id: "t_web", name: "web", boardChannel: "hq/web", createdAt: "2026-12-01T10:00:00Z" };
const LONG_AGO = "2026-01-01T00:00:00.000Z";

function snap(over: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions: [],
    teams: [WEB],
    hosts: [],
    harnesses: [],
    boardConfigured: true,
    boardStatus: "eng/hq2",
    pluginViews: [],
    plugins: [],
    workspace: createEmptyWorkspaceState(),
    artifacts: [],
    ...over,
  } as DaemonSnapshot;
}

function th(over: Partial<BoardThreadSummary> & { id: string }): BoardThreadSummary {
  const text = over.rootText ?? over.title ?? over.id;
  return {
    channel: "hq/web",
    title: text.split("\n")[0]!,
    rootText: text,
    preview: text,
    authorLabel: "@web-monk",
    isHuman: false,
    labels: {},
    replyCount: 0,
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    ...over,
  };
}

const build = (threads: BoardThreadSummary[], rs = emptyReadState(LONG_AGO), handles?: string[]) =>
  buildActivityItems({
    snapshot: snap(),
    threads,
    transcriptsBySession: new Map(),
    readState: rs,
    humanHandles: handles,
  });

describe("Activity: new for you", () => {
  it("lists the human's own threads with unread replies, newest first, with exact counts", () => {
    const mine = th({ id: "a", isHuman: true, rootText: "My question", replyCount: 7, preview: "latest", updatedAt: "2026-12-06T10:00:00.000Z" });
    const joined = th({ id: "b", rootText: "Agent kickoff", replyCount: 4, updatedAt: "2026-12-06T11:00:00.000Z" });
    const addressed = th({ id: "c", rootText: "@hq2/sam: are we good to ship?", replyCount: 2, updatedAt: "2026-12-06T09:00:00.000Z" });
    let rs = emptyReadState(LONG_AGO);
    rs = markThreadSeen(rs, "a", 2, "2026-12-06T08:00:00.000Z");
    rs = markThreadSeen(rs, "b", 1, "2026-12-06T08:00:00.000Z", { joined: true });
    rs = markThreadSeen(rs, "c", 0, "2026-12-06T08:00:00.000Z");
    // Package H: a thread is listed only when its unread replies include some for the human (counted from the
    // read replies, `forMeByThread`); starting or joining it is not enough.
    const { forYou } = buildActivityItems({
      snapshot: snap(),
      threads: [mine, joined, addressed],
      transcriptsBySession: new Map(),
      readState: rs,
      humanHandles: ["sam"],
      forMeByThread: new Map([
        ["a", { forMe: 2 }],
        ["b", { forMe: 0 }],
        ["c", { forMe: 1 }],
      ]),
    });
    expect(forYou.map((i) => [i.threadId, i.forMeCount, i.newCount, i.kind])).toEqual([
      ["a", 2, 5, "new_replies"],
      ["c", 1, 2, "new_replies"],
    ]);
    expect(newForYouWord(forYou[0]!)).toBe("2 for you");
    expect(newForYouOf(forYou[0]!)).toBe("of 5 new");
  });

  it("leaves out read threads, threads that are not the human's, agent-to-agent posts and notices", () => {
    const read = th({ id: "read", isHuman: true, replyCount: 3 });
    const other = th({ id: "other", rootText: "Agent plan", replyCount: 4 });
    const a2a = th({ id: "a2a", rootText: "@hq2/web-dizzy: please check", replyCount: 2 });
    const notice = th({ id: "notice", rootText: "[quota warning] low" });
    let rs = emptyReadState(LONG_AGO);
    rs = markThreadSeen(rs, "read", 3, "2026-12-06T08:00:00.000Z");
    rs = markThreadSeen(rs, "other", 0, "2026-12-06T08:00:00.000Z");
    rs = markThreadSeen(rs, "a2a", 0, "2026-12-06T08:00:00.000Z");
    expect(build([read, other, a2a, notice], rs).forYou).toEqual([]);
  });

  it("says 'new replies' when it only knows that something was added", () => {
    const old = th({ id: "old", isHuman: true, replyCount: 9, createdAt: "2025-12-01T00:00:00.000Z", updatedAt: "2026-12-06T08:00:00.000Z" });
    const { forYou } = buildActivityItems({
      snapshot: snap(),
      threads: [old],
      transcriptsBySession: new Map(),
      readState: emptyReadState(LONG_AGO),
      forMeByThread: new Map([["old", { forMe: 1 }]]),
    });
    expect(forYou).toHaveLength(1);
    expect(forYou[0]!.newExact).toBe(false);
    // Package H: the row says how many are for the human; the unknown total is not shown.
    expect(newForYouWord(forYou[0]!)).toBe("1 for you");
    expect(newForYouOf(forYou[0]!)).toBe("");
  });

  it("keeps review requests, worded 'review asked', until they are read", () => {
    const review = th({ id: "rev", rootText: "Please review the plan", labels: { request: "review" } });
    const items = build([review]).forYou;
    expect(items.map((i) => i.kind)).toEqual(["review"]);
    expect(newForYouWord(items[0]!)).toBe("review asked");
    const ws = createEmptyWorkspaceState();
    ws.activityReadIds = [items[0]!.id];
    const after = buildActivityItems({
      snapshot: snap(),
      workspace: ws,
      threads: [review],
      transcriptsBySession: new Map(),
      readState: emptyReadState(LONG_AGO),
    });
    expect(after.forYou).toEqual([]);
  });

  it("without a read state keeps today's list: review requests and literal mentions only", () => {
    const mine = th({ id: "a", isHuman: true, replyCount: 7 });
    const mention = th({ id: "m", rootText: "ping @you about the release" });
    const { forYou } = buildActivityItems({ snapshot: snap(), threads: [mine, mention], transcriptsBySession: new Map() });
    expect(forYou.map((i) => [i.threadId, i.kind])).toEqual([["m", "mention"]]);
  });
});

describe("Activity: needs you", () => {
  it("keeps an open decision with its full question and drops a settled one", () => {
    const question =
      "Should we move the payment retries to the queue now, or wait until the new billing provider is live next month?";
    const open = th({ id: "d1", rootText: question, labels: { request: "decision", status: "open" } });
    const settled = th({ id: "d2", rootText: "Old decision", labels: { request: "decision", status: "open" } });
    const ws = createEmptyWorkspaceState();
    ws.settledDecisionIds = ["d2"];
    const { awaiting } = buildActivityItems({
      snapshot: snap(),
      workspace: ws,
      threads: [open, settled],
      transcriptsBySession: new Map(),
      readState: emptyReadState(LONG_AGO),
    });
    expect(awaiting.map((i) => i.threadId)).toEqual(["d1"]);
    expect(awaiting[0]!.requestText).toBe(question);
    expect(requestKindWord(awaiting[0]!.kind)).toBe("decision");
  });

  it("surfaces ONE deduplicated chatter-hold Activity item per channel, updates N in place, and clears once drained", () => {
    const base = snap();
    const withTwoHeld = buildActivityItems({
      snapshot: {
        ...base,
        chatterChannelNotices: [
          {
            channel: "hq/web",
            consecutiveTrips: 2,
            heldWakeCount: 2,
            latestThreadId: "th_loop",
            updatedAt: "2026-12-12T09:10:00.000Z",
          },
        ],
      },
      threads: [],
      transcriptsBySession: new Map(),
      readState: emptyReadState(LONG_AGO),
    });
    expect(withTwoHeld.awaiting).toHaveLength(1);
    expect(withTwoHeld.awaiting[0]).toMatchObject({
      id: "chatter-hold:hq/web",
      kind: "chatter_hold",
      threadId: "th_loop",
      title: "Agents in #hq/web are messaging each other a lot; 2 wakes held",
      target: { kind: "team", teamId: "t_web" },
    });
    expect(requestKindWord(withTwoHeld.awaiting[0]!.kind)).toBe("chatter limit");

    // Subsequent trip updates N in place with the same Activity item ID
    const withThreeHeld = buildActivityItems({
      snapshot: {
        ...base,
        chatterChannelNotices: [
          {
            channel: "hq/web",
            consecutiveTrips: 3,
            heldWakeCount: 3,
            latestThreadId: "th_loop",
            updatedAt: "2026-12-12T09:11:00.000Z",
          },
        ],
      },
      threads: [],
      transcriptsBySession: new Map(),
      readState: emptyReadState(LONG_AGO),
    });
    expect(withThreeHeld.awaiting).toHaveLength(1);
    expect(withThreeHeld.awaiting[0]!.id).toBe("chatter-hold:hq/web");
    expect(withThreeHeld.awaiting[0]!.title).toBe(
      "Agents in #hq/web are messaging each other a lot; 3 wakes held",
    );

    // Cleared once held wakes drain or a human posts
    const cleared = buildActivityItems({
      snapshot: base,
      threads: [],
      transcriptsBySession: new Map(),
      readState: emptyReadState(LONG_AGO),
    });
    expect(cleared.awaiting).toEqual([]);

    // Uncertain deferred deliveries surface count + recipient hint both alongside holds and standalone
    const withHeldAndUncertain = buildActivityItems({
      snapshot: {
        ...base,
        chatterChannelNotices: [
          {
            channel: "hq/web",
            consecutiveTrips: 2,
            heldWakeCount: 2,
            latestThreadId: "th_loop",
            uncertainCount: 1,
            latestUncertain: {
              threadId: "th_uncertain",
              messageId: "msg_unc_1",
              sessionId: "s_fable",
              sessionName: "fable",
              at: "2026-12-12T09:12:00.000Z",
            },
            updatedAt: "2026-12-12T09:12:00.000Z",
          },
        ],
      },
      threads: [],
      transcriptsBySession: new Map(),
      readState: emptyReadState(LONG_AGO),
    });
    expect(withHeldAndUncertain.awaiting).toHaveLength(1);
    expect(withHeldAndUncertain.awaiting[0]).toMatchObject({
      id: "chatter-hold:hq/web",
      kind: "chatter_hold",
      threadId: "th_uncertain",
      title:
        "Agents in #hq/web are messaging each other a lot; 2 wakes held · 1 uncertain delivery for fable (check thread)",
    });

    const uncertainOnly = buildActivityItems({
      snapshot: {
        ...base,
        chatterChannelNotices: [
          {
            channel: "hq/web",
            consecutiveTrips: 0,
            heldWakeCount: 0,
            uncertainCount: 2,
            latestUncertain: {
              threadId: "th_uncertain_2",
              messageId: "msg_unc_2",
              sessionId: "s_neon",
              sessionName: "neon",
              at: "2026-12-12T09:13:00.000Z",
            },
            updatedAt: "2026-12-12T09:13:00.000Z",
          },
        ],
      },
      threads: [],
      transcriptsBySession: new Map(),
      readState: emptyReadState(LONG_AGO),
    });
    expect(uncertainOnly.awaiting).toHaveLength(1);
    expect(uncertainOnly.awaiting[0]).toMatchObject({
      id: "chatter-hold:hq/web",
      kind: "chatter_hold",
      threadId: "th_uncertain_2",
      title: "Chatter recovery in #hq/web: 2 uncertain deliveries for neon (check thread)",
    });
  });
});
