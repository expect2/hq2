import { describe, expect, it } from "vitest";
import { buildThreadSummaries } from "../src/daemon/board-router.js";
import type { BoardActor, BoardMessage, BoardThread, DaemonSnapshot } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { newForYouOf, newForYouWord } from "../src/tui/redesign/ActivityPane.js";
import { buildActivityItems } from "../src/tui/redesign/model.js";
import {
  boardMe,
  buildMineThreadView,
  countRepliesForMe,
  emptyReadState,
  isByMe,
  learnMyAccountId,
  markThreadSeen,
  mergeReadStates,
  mineReadThrough,
  mineReplyIds,
  parseReadState,
  repliesForMe,
  textNamesMe,
} from "../src/tui/redesign/nav-model.js";

// A shared Board with TWO human accounts: me (reader-one) and a colleague (reader-two).
const self: BoardActor = { handle: "reader-one" };
const colleague: BoardActor = { handle: "reader-two" };
const a: BoardActor = { profile: "alpha-a" };
const b: BoardActor = { profile: "alpha-b" };
const ME = boardMe(["reader-one"]);
const when = "2026-12-07T12:00:00.000Z";
const root: BoardMessage = { id: "topic", channel: "hq/alpha", text: "Team coordination", by: a, createdAt: when };

function reply(id: string, text: string, by: BoardActor, parentId?: string): BoardMessage {
  return {
    id,
    text,
    by,
    parentId,
    threadId: root.id,
    channel: root.channel,
    createdAt: new Date(Date.parse(when) + 1000 * Number(id)).toISOString(),
  };
}
const reasons = (thread: BoardThread) => repliesForMe(thread, ME).map((x) => [x.id, x.reason]);

describe("the reviewer's cases (astra-addressed)", () => {
  it("shows replies by or directly addressed to the signed-in person", () => {
    const replies = [
      reply("1", "Can you publish the date?", self),
      reply("2", "@hq2/alpha-b check the docs", a),
      reply("3", "I prefer Thursday", colleague),
      reply("4", "Here are the docs", b, "2"),
      reply("5", "Friday at noon", a, "1"),
      reply("6", "> @reader-one how is it going?\n\nThis was yesterday.", b),
      reply("7", "@reader-one the plan is ready", a),
      reply("8", "I checked it", self),
      reply("9", "Looks good", a, "8"),
      reply("10", "@reader could you update the changelog?", b),
    ];
    expect([...mineReplyIds({ root, replies }, ME)].sort()).toEqual(["1", "5", "7", "8", "9"]);
  });

  it("shows the first direct answer to a first post of mine without a repeat mention", () => {
    const topic = { ...root, by: self };
    expect([...mineReplyIds({ root: topic, replies: [reply("1", "Friday at noon", a, root.id)] }, ME)]).toEqual(["1"]);
  });

  const snapshot = {
    sessions: [],
    teams: [{ id: "alpha", name: "alpha", boardChannel: root.channel, createdAt: when }],
    workspace: createEmptyWorkspaceState(),
    artifacts: [],
    boardConfigured: true,
  } as unknown as DaemonSnapshot;
  it.each(["mention", "chatter", "colleague"] as const)("counts actually addressed replies in Activity, %s", (kind) => {
    const topic = { ...root, by: kind === "colleague" ? colleague : a };
    const updates = Array.from({ length: 10 }, (_, i) => reply(String(i + 1), `@hq2/alpha-b team note ${i}`, a));
    if (kind === "mention") updates.push(reply("11", "The date is ready, @reader-one.", b));
    let rs = emptyReadState("2026-12-07T11:59:59Z");
    rs = markThreadSeen(rs, topic.id, 0, when, { joined: kind === "chatter" });
    const threads = buildThreadSummaries([topic, ...updates]);
    // What WorkspaceApp does: read the thread and count its unread replies that are for me.
    const forMeByThread = new Map(
      threads.map((th) => [th.id, countRepliesForMe({ root: topic, replies: updates }, th, rs, ME)]),
    );
    const rows = buildActivityItems({
      threads,
      snapshot,
      readState: rs,
      humanHandles: [self.handle!],
      transcriptsBySession: new Map(),
      forMeByThread,
    }).forYou;
    expect(rows.map((r) => [r.threadId, r.forMeCount, r.newCount])).toEqual(
      kind === "mention" ? [[topic.id, 1, 11]] : [],
    );
    if (kind === "mention") {
      expect(newForYouWord(rows[0]!)).toBe("1 for you");
      expect(newForYouOf(rows[0]!)).toBe("of 11 new");
    }
  });
});

describe("a. by me", () => {
  it("is a message of the signed-in account; another human account's message is not mine", () => {
    expect(isByMe(reply("1", "x", self), ME)).toBe(true);
    expect(isByMe(reply("1", "x", { handle: "@Reader-One" }), ME)).toBe(true);
    expect(isByMe(reply("1", "x", colleague), ME)).toBe(false);
    expect(isByMe(reply("1", "x", a), ME)).toBe(false);
    // Written from this client (local and optimistic messages carry no handle) and the human's own profile.
    expect(isByMe(reply("1", "x", { name: "you" }), ME)).toBe(true);
    expect(isByMe(reply("1", "x", { profile: "hq2/you" }), ME)).toBe(true);
    // Account not known: every human message counts (one human, as before).
    expect(isByMe(reply("1", "x", colleague), boardMe([]))).toBe(true);
    expect(reasons({ root, replies: [reply("1", "hi", self), reply("2", "hi", colleague)] })).toEqual([
      ["1", "by-me"],
      ["2", null],
    ]);
  });
});

describe("b. names me", () => {
  it("is an exact at-sign mention of my handle, or opening by my name with a comma or colon", () => {
    expect(textNamesMe("@reader-one look", ME)).toBe(true);
    expect(textNamesMe("cc @hq2/Reader-One.", ME)).toBe(true);
    expect(textNamesMe("Reader, the build is green", ME)).toBe(true);
    expect(textNamesMe("reader-one: done", ME)).toBe(true);
    expect(textNamesMe("@reader could you", ME)).toBe(false);
    expect(textNamesMe("@reader-two look", ME)).toBe(false);
    expect(textNamesMe("@reader-one-bot look", ME)).toBe(false);
    expect(textNamesMe("mail reader-one@example.com", ME)).toBe(false);
    expect(textNamesMe("@you: hi", ME)).toBe(false);
    expect(textNamesMe("I asked reader, he agreed", ME)).toBe(false);
  });

  it("does not count code (inline, backtick and tilde fences) or quote lines", () => {
    expect(textNamesMe("run `ping @reader-one`", ME)).toBe(false);
    expect(textNamesMe("```\n@reader-one\n```", ME)).toBe(false);
    expect(textNamesMe("~~~\n@reader-one\n~~~", ME)).toBe(false);
    expect(textNamesMe("> @reader-one asked this\nanswered", ME)).toBe(false);
    expect(textNamesMe("> quoted\n@reader-one now you", ME)).toBe(true);
    expect(textNamesMe("  > reader, hi", ME)).toBe(false);
  });

  it("counts for a message of another human account too", () => {
    expect(reasons({ root, replies: [reply("1", "@reader-one see this", colleague)] })).toEqual([["1", "names-me"]]);
  });
});

describe("c. answers me", () => {
  it("is a reply whose parent is a reply of mine; a parent that is someone else's is not", () => {
    const replies = [reply("1", "q?", self), reply("2", "other", a), reply("3", "answer", b, "1"), reply("4", "x", b, "2")];
    expect(reasons({ root, replies })).toEqual([
      ["1", "by-me"],
      ["2", "after-mine"],
      ["3", "answers-me"],
      ["4", null],
    ]);
  });

  it("does not take the thread's first post as a parent link: not every reply in a thread I started is mine", () => {
    const topic = { ...root, by: self };
    const replies = [
      reply("1", "Friday at noon", a, root.id),
      reply("2", "@hq2/alpha-a ok", b, root.id),
      reply("3", "and the docs", a, root.id),
    ];
    expect(reasons({ root: topic, replies })).toEqual([
      ["1", "after-mine"],
      ["2", null],
      ["3", null],
    ]);
  });
});

describe("d. right after mine (no parent link only)", () => {
  it("is the reply right after a message of mine by an agent", () => {
    expect(reasons({ root, replies: [reply("1", "q?", self), reply("2", "sure", a), reply("3", "more", a)] })).toEqual([
      ["1", "by-me"],
      ["2", "after-mine"],
      ["3", null],
    ]);
  });

  it("not when it addresses someone else (opens with or mentions another handle and not mine)", () => {
    const opens = [reply("1", "q?", self), reply("2", "@hq2/alpha-b: run the tests", a)];
    expect(reasons({ root, replies: opens })[1]).toEqual(["2", null]);
    const mentions = [reply("1", "q?", self), reply("2", "asking @alpha-b first", a)];
    expect(reasons({ root, replies: mentions })[1]).toEqual(["2", null]);
    const both = [reply("1", "q?", self), reply("2", "@alpha-b and @reader-one: done", a)];
    expect(reasons({ root, replies: both })[1]).toEqual(["2", "names-me"]);
  });

  it("not when it carries a parent link to another reply, and not for another human's message", () => {
    const replies = [reply("1", "x", a), reply("2", "q?", self), reply("3", "re: x", b, "1"), reply("4", "hmm", colleague)];
    expect(reasons({ root, replies }).slice(2)).toEqual([
      ["3", null],
      ["4", null],
    ]);
    const human = [reply("1", "q?", self), reply("2", "me too", colleague)];
    expect(reasons({ root, replies: human })[1]).toEqual(["2", null]);
  });
});

describe("counting for NEW FOR YOU", () => {
  const summary = (replies: BoardMessage[], over: Partial<BoardMessage> = {}) =>
    buildThreadSummaries([{ ...root, ...over }, ...replies])[0]!;

  it("counts only unread replies that are mine and not written by me, from the read mark on", () => {
    const replies = [
      reply("1", "q?", self),
      reply("2", "answer", a),
      reply("3", "@reader-one see", b),
      reply("4", "chatter", a),
      reply("5", "again?", self),
      reply("6", "yes", a),
    ];
    const th = summary(replies);
    let rs = emptyReadState("2026-01-01T00:00:00Z");
    rs = markThreadSeen(rs, root.id, 0, when);
    expect(countRepliesForMe({ root, replies }, th, rs, ME)).toEqual({ forMe: 3 }); // 2, 3, 6
    rs = markThreadSeen(rs, root.id, 3, when);
    expect(countRepliesForMe({ root, replies }, th, rs, ME)).toEqual({ forMe: 1 }); // 6
  });

  it("counts indexes from the end when only the tail was read", () => {
    const all = Array.from({ length: 20 }, (_, i) => reply(String(i + 1), i === 18 ? "@reader-one ok" : "x", a));
    const th = summary(all);
    const tail: BoardThread = { root, replies: all.slice(-5), totalReplies: 20, truncated: true };
    let rs = emptyReadState("2026-01-01T00:00:00Z");
    rs = markThreadSeen(rs, root.id, 18, when);
    expect(countRepliesForMe(tail, th, rs, ME)).toEqual({ forMe: 1 });
    rs = markThreadSeen(rs, root.id, 19, when);
    expect(countRepliesForMe(tail, th, rs, ME)).toEqual({ forMe: 0 });
  });

  it("with no mark: a new agent post naming me counts too; an old thread counts replies written since tracking began", () => {
    const replies = [reply("1", "@reader-one hi", a)];
    const fresh = summary(replies, { text: "@reader-one: please look" });
    const rsFresh = emptyReadState("2026-12-07T11:00:00Z");
    expect(countRepliesForMe({ root: { ...root, text: "@reader-one: please look" }, replies }, fresh, rsFresh, ME)).toEqual({
      forMe: 2,
    });
    const rsOld = emptyReadState("2026-12-07T12:00:00Z"); // after the root, before the reply
    const old = summary(replies);
    expect(countRepliesForMe({ root, replies }, { ...old, createdAt: "2026-12-07T11:00:00Z" }, rsOld, ME)).toEqual({
      forMe: 1,
    });
  });

  it("a thread whose replies have not been read yet is not listed", () => {
    const replies = [reply("1", "@reader-one hi", a)];
    const threads = buildThreadSummaries([root, ...replies]);
    let rs = emptyReadState("2026-01-01T00:00:00Z");
    rs = markThreadSeen(rs, root.id, 0, when);
    const base = { snapshot: { sessions: [], teams: [] } as unknown as DaemonSnapshot, threads, readState: rs, humanHandles: ["reader-one"], transcriptsBySession: new Map() };
    expect(buildActivityItems(base).forYou).toEqual([]);
    expect(buildActivityItems({ ...base, forMeByThread: new Map([[root.id, { forMe: 1 }]]) }).forYou).toHaveLength(1);
  });
});

describe("only mine: reading the short view", () => {
  it("reads only up to the last reply drawn, not the total", () => {
    const replies = [reply("1", "q?", self), reply("2", "ok", a), reply("3", "x", a), reply("4", "y", b)];
    const ids = mineReplyIds({ root, replies }, ME);
    expect(mineReadThrough(replies, ids)).toBe(2);
    expect(buildMineThreadView(replies, ids).shown.map((s) => s.index)).toEqual([0, 1]);
  });
});

// What the Board really sends for a human: `by` is only an opaque 24-character account id. It is not the user
// name the sign-in reports, so the id has to be learned from this client's own acknowledged sends.
describe("the signed-in human as the Board really reports them", () => {
  const ID_MINE = "Qw3rTy7uIoPa5dFgHjKl9zXc";
  const ID_OTHER = "Zx8cVb2nMq1wEr4tYu6iOp0a";
  const reply = (id: string, handle: string, text = "hello"): BoardMessage => ({
    id,
    channel: "hq/web",
    threadId: "root",
    parentId: "root",
    text,
    createdAt: "2026-12-06T10:00:00.000Z",
    by: { handle },
  });

  it("takes an unplaced account id as the signed-in human until this client has learned its own id", () => {
    const me = boardMe(["samlopez"]);
    expect(isByMe(reply("a", ID_MINE), me)).toBe(true);
    expect(isByMe(reply("b", ID_OTHER), me)).toBe(true);
  });

  it("once its own id is learned from an acknowledged send, another account's id is not mine", () => {
    let rs = emptyReadState("2026-12-01T00:00:00.000Z");
    rs = learnMyAccountId(rs, { handle: ID_MINE });
    expect(rs.myAccountIds).toEqual([ID_MINE]);
    expect(learnMyAccountId(rs, { handle: ID_MINE })).toBe(rs);
    // an agent's message or a readable handle teaches nothing
    expect(learnMyAccountId(rs, { profile: "web-monk", handle: ID_OTHER })).toBe(rs);
    expect(learnMyAccountId(rs, { handle: "someone" })).toBe(rs);
    const me = boardMe(["samlopez", ...(rs.myAccountIds ?? [])]);
    expect(isByMe(reply("a", ID_MINE), me)).toBe(true);
    expect(isByMe(reply("b", ID_OTHER), me)).toBe(false);
    // the id is never offered as a name someone could be addressed by
    expect(me.names).not.toContain(ID_MINE.toLowerCase());
  });

  it("keeps learned ids through a parse and a merge of two screens' states", () => {
    const a = learnMyAccountId(emptyReadState("2026-12-01T00:00:00.000Z"), { handle: ID_MINE });
    const b = emptyReadState("2026-12-01T00:00:00.000Z");
    expect(mergeReadStates(a, b).myAccountIds).toEqual([ID_MINE]);
    expect(mergeReadStates(b, a).myAccountIds).toEqual([ID_MINE]);
    expect(parseReadState(JSON.parse(JSON.stringify(a)), "2026-12-02T00:00:00.000Z").myAccountIds).toEqual([ID_MINE]);
    expect(parseReadState({ myAccountIds: ["short", 5] }, "2026-12-02T00:00:00.000Z").myAccountIds).toBeUndefined();
  });

  it("a reply that opens with a short form of my user name is addressed to me; another name is not", () => {
    const me = boardMe(["samlopez"]);
    expect(textNamesMe("Sam, the run is done.", me)).toBe(true);
    expect(textNamesMe("samlopez: the run is done.", me)).toBe(true);
    expect(textNamesMe("Sa, the run is done.", me)).toBe(false);
    expect(textNamesMe("Dana, the run is done.", me)).toBe(false);
    expect(textNamesMe("The run is done, Sam.", me)).toBe(false);
  });
});
