import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BoardMessage, BoardThread, BoardThreadSummary } from "../src/shared/protocol.js";
import {
  agentStateWord,
  buildMineThreadView,
  buildTeamPage,
  channelNewCount,
  classifyPost,
  emptyReadState,
  foldLabel,
  formatAgo,
  hiddenRepliesLabel,
  humanNamesFromHandles,
  markThreadSeen,
  mergeReadStates,
  mergeThreadLists,
  newCountForThread,
  seedReadMarks,
  parseAgentMessage,
  parseReadState,
  rememberThreadForConversation,
  resolveLandingThread,
  mineToggleAnchor,
  boardMe,
  mineReplyIds,
  textNamesMe,
  type TeamFoldRow,
  type TeamThreadRow,
} from "../src/tui/redesign/nav-model.js";
import { createFileReadStateStore, createMemoryReadStateStore } from "../src/tui/redesign/read-state.js";

const BASE = "2026-12-05T00:00:00.000Z";

function post(over: Partial<BoardThreadSummary> & { id: string }): BoardThreadSummary {
  return {
    channel: "hq/web",
    title: over.rootText?.split("\n")[0] ?? "title",
    preview: "latest reply text",
    authorLabel: "@web-monk",
    isHuman: false,
    labels: {},
    replyCount: 0,
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    ...over,
  };
}

describe("classifyPost", () => {
  it("files the Board copy of an agent-to-agent send as an agent message, with or without replies", () => {
    expect(classifyPost(post({ id: "a", rootText: "@hq2/web-dizzy: please rerun the gate" }))).toBe("agent-message");
    expect(classifyPost(post({ id: "b", rootText: "@dizzy: please rerun the gate", replyCount: 2 }))).toBe(
      "agent-message",
    );
  });

  it("keeps posts from the human, labelled posts and ordinary agent posts as threads", () => {
    expect(classifyPost(post({ id: "h", isHuman: true, rootText: "@hq2/web-dizzy: do this" }))).toBe("thread");
    expect(classifyPost(post({ id: "l", rootText: "@hq2/web-dizzy: A1", labels: { artifact: "A1" } }))).toBe("thread");
    expect(classifyPost(post({ id: "k", rootText: "Kickoff — plan for the week" }))).toBe("thread");
    expect(classifyPost(post({ id: "m", rootText: "@hq2/web-dizzy and @hq2/web-monk here is the report" }))).toBe(
      "thread",
    );
  });

  it("treats a post addressed to the human, or one the human wrote in, as a thread", () => {
    expect(classifyPost(post({ id: "y", rootText: "@you: the run is done" }))).toBe("thread");
    expect(classifyPost(post({ id: "v", rootText: "@Sam: the run is done" }), { humanHandles: ["sam"] })).toBe(
      "thread",
    );
    expect(
      classifyPost(post({ id: "j", rootText: "@hq2/web-dizzy: rerun" }), { joinedThreadIds: new Set(["j"]) }),
    ).toBe("thread");
  });

  it("files a bracketed status line without replies as a notice", () => {
    expect(classifyPost(post({ id: "n", authorLabel: "@hq2", rootText: "[quota warning] monk is at 75%" }))).toBe(
      "notice",
    );
    expect(
      classifyPost(post({ id: "n2", authorLabel: "@hq2", rootText: "[quota warning] monk is at 75%", replyCount: 1 })),
    ).toBe("thread");
  });

  it("splits recipient and text", () => {
    expect(parseAgentMessage("@hq2/web-dizzy: rerun the gate")).toEqual({ to: "hq2/web-dizzy", body: "rerun the gate" });
    expect(parseAgentMessage("hello @hq2/web-dizzy: no")).toBeNull();
  });
});

describe("read state", () => {
  it("counts nothing as new for posts that existed before tracking started", () => {
    const rs = emptyReadState(BASE);
    expect(newCountForThread(post({ id: "old", replyCount: 388 }), rs)).toBe(0);
  });

  it("flags an untracked old thread that received something after the baseline, without inventing a count", () => {
    const rs = emptyReadState(BASE);
    expect(newCountForThread(post({ id: "old", replyCount: 400, updatedAt: "2026-12-06T00:00:00.000Z" }), rs)).toBe(1);
  });

  it("counts replies after the mark, and the first post of a thread created after the baseline", () => {
    let rs = emptyReadState(BASE);
    rs = markThreadSeen(rs, "t", 380, BASE);
    expect(newCountForThread(post({ id: "t", replyCount: 392 }), rs)).toBe(12);
    expect(newCountForThread(post({ id: "t", replyCount: 370 }), rs)).toBe(0);
    const fresh = post({ id: "f", replyCount: 2, createdAt: "2026-12-06T00:00:00.000Z" });
    expect(newCountForThread(fresh, rs)).toBe(3);
    expect(newCountForThread({ ...fresh, isHuman: true }, rs)).toBe(2);
  });

  it("seeds marks for unchanged threads so later counts are exact, and leaves changed ones alone", () => {
    const rs = emptyReadState(BASE);
    const quiet = post({ id: "quiet", replyCount: 40 });
    const busy = post({ id: "busy", replyCount: 9, updatedAt: "2026-12-06T00:00:00.000Z" });
    const seeded = seedReadMarks(rs, [quiet, busy]);
    expect(seeded.threads).toEqual({ quiet: { seen: 40, at: BASE } });
    expect(seedReadMarks(seeded, [quiet, busy])).toBe(seeded);
    expect(newCountForThread({ ...quiet, replyCount: 43, updatedAt: "2026-12-06T00:00:00.000Z" }, seeded)).toBe(3);
  });

  it("does not store a mark for agent messages and notices", () => {
    const rs = emptyReadState(BASE);
    const seeded = seedReadMarks(rs, [
      post({ id: "m", rootText: "@hq2/web-dizzy: rerun" }),
      post({ id: "n", authorLabel: "@hq2", rootText: "[quota warning] monk at 75%" }),
    ]);
    expect(seeded).toBe(rs);
  });

  it("keeps the joined flag once set and returns the same object when nothing changes", () => {
    let rs = emptyReadState(BASE);
    rs = markThreadSeen(rs, "t", 3, BASE, { joined: true });
    const again = markThreadSeen(rs, "t", 3, "2026-12-06T00:00:00.000Z");
    expect(again).toBe(rs);
    const moved = markThreadSeen(rs, "t", 5, "2026-12-06T00:00:00.000Z", { anchorId: "r4" });
    expect(moved.threads.t).toEqual({ seen: 5, at: "2026-12-06T00:00:00.000Z", anchorId: "r4", joined: true });
  });

  it("remembers and forgets the last thread per conversation", () => {
    let rs = emptyReadState(BASE);
    rs = rememberThreadForConversation(rs, "team:1", "t");
    expect(rs.lastThreadByConv["team:1"]).toBe("t");
    expect(rememberThreadForConversation(rs, "team:1", "t")).toBe(rs);
    // leaving for the list of threads is recorded too (as ""), so another screen's older answer cannot return
    expect(rememberThreadForConversation(rs, "team:1", null).lastThreadByConv["team:1"]).toBe("");
    const never = emptyReadState(BASE);
    expect(rememberThreadForConversation(never, "team:9", null)).toBe(never);
  });

  it("merges two screens' states: the later mark per thread wins and neither screen's threads are dropped", () => {
    let a = emptyReadState(BASE);
    let b = emptyReadState("2026-12-05T01:00:00.000Z");
    a = markThreadSeen(a, "alpha", 7, "2026-12-06T10:00:00.000Z", { joined: true });
    a = markThreadSeen(a, "shared", 9, "2026-12-06T12:00:00.000Z");
    a = rememberThreadForConversation(a, "team:1", "alpha");
    b = markThreadSeen(b, "beta", 4, "2026-12-06T11:00:00.000Z");
    b = markThreadSeen(b, "shared", 5, "2026-12-06T11:00:00.000Z", { anchorId: "r3", anchorOffset: 2 });
    b = rememberThreadForConversation(b, "team:2", "beta");
    const merged = mergeReadStates(a, b); // b saves over what a wrote
    expect(merged.threads.alpha).toEqual({ seen: 7, at: "2026-12-06T10:00:00.000Z", joined: true });
    expect(merged.threads.beta?.seen).toBe(4);
    expect(merged.threads.shared).toEqual({ seen: 9, at: "2026-12-06T12:00:00.000Z" });
    expect(merged.lastThreadByConv).toEqual({ "team:1": "alpha", "team:2": "beta" });
    expect(merged.baselineAt).toBe(BASE);
  });

  it("two file stores on one path keep each other's marks", () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-read-state-"));
    const path = join(dir, "tui-read-state.json");
    const one = createFileReadStateStore(path);
    const two = createFileReadStateStore(path);
    const s1 = one.load();
    const s2 = two.load();
    one.save(markThreadSeen(s1, "alpha", 7, "2026-12-06T10:00:00.000Z"));
    two.save(markThreadSeen(s2, "beta", 4, "2026-12-06T11:00:00.000Z"));
    const onDisk = createFileReadStateStore(path).load();
    expect(onDisk.threads.alpha?.seen).toBe(7);
    expect(onDisk.threads.beta?.seen).toBe(4);
  });

  it("a screen that only moved in one team does not undo another screen's move in a different team", () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-read-state-"));
    const path = join(dir, "tui-read-state.json");
    const seed = createFileReadStateStore(path);
    seed.save(rememberThreadForConversation(seed.load(), "team:A", "first"));
    const one = createFileReadStateStore(path);
    const two = createFileReadStateStore(path);
    const s1 = one.load();
    const s2 = two.load();
    one.save(rememberThreadForConversation(s1, "team:A", "second"));
    two.save(rememberThreadForConversation(s2, "team:B", "other")); // still holds A = first in memory
    expect(createFileReadStateStore(path).load().lastThreadByConv).toEqual({ "team:A": "second", "team:B": "other" });
    // an explicit return to the list of threads is a move too
    one.save(rememberThreadForConversation(rememberThreadForConversation(s1, "team:A", "second"), "team:A", null));
    two.save(rememberThreadForConversation(rememberThreadForConversation(s2, "team:B", "other"), "team:B", "later"));
    expect(createFileReadStateStore(path).load().lastThreadByConv).toEqual({ "team:A": "", "team:B": "later" });
  });

  it("takes over a lock file left behind by a dead process", () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-read-state-"));
    const path = join(dir, "tui-read-state.json");
    writeFileSync(`${path}.lock`, "");
    const old = Date.now() / 1000 - 60;
    utimesSync(`${path}.lock`, old, old);
    const store = createFileReadStateStore(path);
    store.save(markThreadSeen(store.load(), "t", 3, BASE));
    expect(createFileReadStateStore(path).load().threads.t?.seen).toBe(3);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("a save into a directory it cannot write returns false at once instead of freezing", () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-read-state-"));
    const path = join(dir, "tui-read-state.json");
    const store = createFileReadStateStore(path);
    const state = markThreadSeen(store.load(), "t", 3, BASE);
    chmodSync(dir, 0o500);
    try {
      const start = Date.now();
      expect(store.save(state)).toBe(false);
      expect(Date.now() - start).toBeLessThan(200); // ends at once, well inside the 500 ms budget
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(existsSync(path)).toBe(false);
  });

  it("does not write while another screen holds a fresh lock; a later save keeps both screens' marks", () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-read-state-"));
    const path = join(dir, "tui-read-state.json");
    const other = createFileReadStateStore(path);
    expect(other.save(markThreadSeen(other.load(), "beta", 4, BASE))).toBe(true);
    const before = readFileSync(path, "utf8");
    const store = createFileReadStateStore(path);
    const mine = markThreadSeen(store.load(), "alpha", 7, BASE);
    writeFileSync(`${path}.lock`, "");
    const start = Date.now();
    expect(store.save(mine)).toBe(false);
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(readFileSync(path, "utf8")).toBe(before);
    unlinkSync(`${path}.lock`);
    expect(store.save(mine)).toBe(true);
    const onDisk = createFileReadStateStore(path).load();
    expect(onDisk.threads.alpha?.seen).toBe(7);
    expect(onDisk.threads.beta?.seen).toBe(4);
  });

  it("a lock whose owner process no longer exists is taken over at once, whatever its age", () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-read-state-"));
    const path = join(dir, "tui-read-state.json");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!; // has exited by now
    writeFileSync(`${path}.lock`, `${dead}:left-behind`);
    const store = createFileReadStateStore(path);
    expect(store.save(markThreadSeen(store.load(), "t", 5, BASE))).toBe(true);
    expect(createFileReadStateStore(path).load().threads.t?.seen).toBe(5);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("an old lock whose owner is still alive is not taken: the save is deferred and the lock is left alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-read-state-"));
    const path = join(dir, "tui-read-state.json");
    const owner = `${process.ppid}:paused-writer`; // a live process that is not this one
    writeFileSync(`${path}.lock`, owner);
    const old = Date.now() / 1000 - 60;
    utimesSync(`${path}.lock`, old, old);
    const store = createFileReadStateStore(path);
    expect(store.save(markThreadSeen(store.load(), "t", 5, BASE))).toBe(false);
    expect(readFileSync(`${path}.lock`, "utf8")).toBe(owner);
    expect(existsSync(path)).toBe(false);
  });

  it("survives a damaged file and drops malformed marks", () => {
    expect(parseReadState("nonsense", BASE).baselineAt).toBe(BASE);
    const parsed = parseReadState(
      { baselineAt: "2026-12-01T00:00:00.000Z", threads: { a: { seen: 4.9, at: "x" }, b: { seen: "no" } }, lastThreadByConv: { c: 5, d: "t" } },
      BASE,
    );
    expect(parsed.baselineAt).toBe("2026-12-01T00:00:00.000Z");
    expect(parsed.threads).toEqual({ a: { seen: 4, at: "x" } });
    expect(parsed.lastThreadByConv).toEqual({ d: "t" });
  });

  it("stores on disk and reads back; a damaged file starts fresh", () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-read-state-"));
    const path = join(dir, "nested", "tui-read-state.json");
    const store = createFileReadStateStore(path);
    const first = store.load();
    expect(first.threads).toEqual({});
    store.save(markThreadSeen(first, "t", 7, BASE));
    expect(JSON.parse(readFileSync(path, "utf8")).threads.t.seen).toBe(7);
    expect(createFileReadStateStore(path).load().threads.t?.seen).toBe(7);
    writeFileSync(path, "{broken");
    expect(createFileReadStateStore(path).load().threads).toEqual({});
  });

  it("memory store keeps what was saved", () => {
    const store = createMemoryReadStateStore(emptyReadState(BASE));
    store.save(markThreadSeen(store.load(), "t", 2, BASE));
    expect(store.load().threads.t?.seen).toBe(2);
  });
});

describe("buildTeamPage", () => {
  const threads: BoardThreadSummary[] = [
    post({ id: "main", isHuman: true, authorLabel: "sam", rootText: "Good morning, what did you get done?", replyCount: 388, updatedAt: "2026-12-06T23:54:00.000Z", preview: "consensus recorded" }),
    post({ id: "second", isHuman: true, authorLabel: "sam", rootText: "team, status?", replyCount: 6, updatedAt: "2026-12-06T10:07:00.000Z" }),
    post({ id: "dec", rootText: "Which option?", labels: { status: "open", request: "decision" }, updatedAt: "2026-12-07T01:00:00.000Z" }),
    post({ id: "m1", rootText: "@hq2/web-dizzy: rerun", createdAt: "2026-12-06T12:00:00.000Z", updatedAt: "2026-12-06T12:00:00.000Z" }),
    post({ id: "m2", rootText: "@hq2/web-mingus: checked", replyCount: 1, updatedAt: "2026-12-07T02:00:00.000Z" }),
    post({ id: "n1", authorLabel: "@hq2", rootText: "[quota warning] monk at 75%" }),
    post({ id: "other", channel: "hq/elsewhere", isHuman: true, rootText: "not this team" }),
  ];

  it("lists threads by start time ascending and folds agent messages and notices above them", () => {
    let rs = emptyReadState(BASE);
    rs = markThreadSeen(rs, "main", 376, BASE);
    const page = buildTeamPage({ threads, channel: "#hq/web", readState: rs, sessions: [] });
    // All 3 threads share the default createdAt, so tie-breaker is id ascending: dec, main, second, with fold above.
    expect(page.rows.map((r) => r.id)).toEqual(["fold", "dec", "main", "second"]);
    expect(page.threadCount).toBe(3);
    const fold = page.rows[0] as TeamFoldRow;
    expect(fold).toMatchObject({ agentMessages: 2, notices: 1, expanded: false });
    expect(foldLabel(fold)).toBe("2 single posts between agents and 1 notice from hq2");
    expect((page.rows[1] as TeamThreadRow).asksYou).toBe(true);
    const main = page.rows[2] as TeamThreadRow;
    expect(main.newCount).toBe(12);
    expect(main.latestText).toBe("consensus recorded");
    // "second" and "dec" predate tracking, were never opened and changed since: each is flagged, not counted
    expect((page.rows[3] as TeamThreadRow)).toMatchObject({ newCount: 1, newExact: false });
    expect(main.newExact).toBe(true);
    expect(page.newTotal).toBe(14);
    expect(channelNewCount(threads, "hq/web", rs)).toBe(14);
  });

  it("shows the folded posts newest first above threads when unfolded, and never counts them as new", () => {
    const rs = emptyReadState("2026-12-01T00:00:00.000Z");
    const page = buildTeamPage({ threads, channel: "hq/web", readState: rs, sessions: [], foldExpanded: true });
    expect(page.rows.map((r) => r.id)).toEqual(["fold", "m2", "m1", "n1", "dec", "main", "second"]);
    const m2 = page.rows[1]!;
    expect(m2).toMatchObject({ kind: "agent-message", to: "web-mingus", text: "checked", replyCount: 1 });
    // every thread here was created after this baseline; the 3 folded posts add nothing
    expect(page.newTotal).toBe(1 + 388 + 6);
  });

  it("a settled decision no longer asks, and a thread the human wrote in is never folded", () => {
    let rs = emptyReadState(BASE);
    rs = markThreadSeen(rs, "m1", 0, BASE, { joined: true });
    const page = buildTeamPage({ threads, channel: "hq/web", readState: rs, sessions: [], settledIds: new Set(["dec"]) });
    expect((page.rows.find((r) => r.id === "dec") as TeamThreadRow).asksYou).toBe(false);
    expect(page.rows.find((r) => r.id === "m1")?.kind).toBe("thread");
  });

  it("lands in the last read thread, else the only thread, else the list", () => {
    const rs = emptyReadState(BASE);
    const page = buildTeamPage({ threads, channel: "hq/web", readState: rs, sessions: [] });
    expect(resolveLandingThread(page, "second")).toBe("second");
    expect(resolveLandingThread(page, "gone")).toBeNull();
    const single = buildTeamPage({ threads: threads.slice(0, 1), channel: "hq/web", readState: rs, sessions: [] });
    expect(resolveLandingThread(single, undefined)).toBe("main");
  });
});

describe("mergeThreadLists", () => {
  it("returns the board-wide list untouched when there are no per-channel lists", () => {
    const global = [post({ id: "a" })];
    expect(mergeThreadLists(global, {})).toBe(global);
  });

  it("brings back threads the board-wide list no longer holds and keeps the fresher copy of shared ones", () => {
    const global = [post({ id: "a", replyCount: 3, updatedAt: "2026-12-06T00:00:00.000Z" })];
    const merged = mergeThreadLists(global, {
      "hq/red": [post({ id: "old", channel: "hq/red", updatedAt: "2026-11-20T00:00:00.000Z" })],
      "hq/web": [post({ id: "a", replyCount: 5, updatedAt: "2026-12-07T00:00:00.000Z" })],
    });
    expect(merged.map((t) => `${t.id}:${t.replyCount}`)).toEqual(["a:5", "old:0"]);
  });
});

describe("words", () => {
  it("names an agent's state", () => {
    const running = { desiredState: "running" as const, pendingInteraction: undefined };
    expect(agentStateWord({ ...running, status: "completed" } as never).word).toBe("idle");
    expect(agentStateWord({ ...running, status: "working" } as never).word).toBe("working…");
    expect(agentStateWord({ ...running, status: "working" } as never, { typing: true }).word).toBe("typing…");
    expect(agentStateWord({ ...running, status: "needs_permission" } as never)).toEqual({ word: "waiting", tone: "warn" });
    expect(agentStateWord({ desiredState: "stopped", status: "idle" } as never).word).toBe("stopped");
  });

  it("writes relative times in words", () => {
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    expect(formatAgo("2026-12-07T11:59:40.000Z", now)).toBe("just now");
    expect(formatAgo("2026-12-07T11:56:00.000Z", now)).toBe("4 minutes ago");
    expect(formatAgo("2026-12-07T04:00:00.000Z", now)).toBe("8 hours ago");
    expect(formatAgo("2026-12-04T11:00:00.000Z", now)).toBe("3 days ago");
  });
});

describe("only mine: replies by the human or to him", () => {
  // The Board gives the human's messages his opaque account id as handle; the sign-in reports it (`vercelUserId`).
  const SAM_ID = "Sm1aLo2pEz3xYy4zZz5wWw6v";
  const NAMES = boardMe(["sam-lopez"], SAM_ID);
  let n = 0;
  const agent = (text: string, profile = "web-monk"): BoardMessage => ({
    id: `r${++n}`,
    channel: "hq/web",
    text,
    createdAt: "2026-12-06T10:00:00.000Z",
    by: { profile },
  });
  const human = (text: string): BoardMessage => ({
    id: `r${++n}`,
    channel: "hq/web",
    text,
    createdAt: "2026-12-06T10:00:00.000Z",
    by: { handle: SAM_ID },
  });
  const thread = (replies: BoardMessage[]): BoardThread => ({ root: agent("kickoff"), replies });

  it("takes the handle and the part of it before a digit or separator as names", () => {
    expect(humanNamesFromHandles(["sam-lopez"])).toEqual(["sam-lopez", "sam"]);
    expect(humanNamesFromHandles(["@Sam2"])).toEqual(["sam2", "sam"]);
    expect(humanNamesFromHandles(["sam"])).toEqual(["sam"]);
    expect(humanNamesFromHandles([])).toEqual([]);
  });

  it("selects the human's own replies, with no agent profile or with a profile that stands for him", () => {
    const mine = human("ship it");
    const asYou = agent("from the cockpit", "hq2/you");
    const other = agent("done with the tests");
    const ids = mineReplyIds(thread([other, mine, asYou]), NAMES);
    expect(ids.has(mine.id)).toBe(true);
    expect(ids.has(asYou.id)).toBe(true);
    expect(ids.has(other.id)).toBe(false);
  });

  it("selects a reply that mentions exactly his handle with an at-sign, case-insensitive, not a shorter or longer name", () => {
    // Package H: only the exact handle counts ("@sam" and "@you" could be another human on a shared Board).
    expect(textNamesMe("ping @sam about the deploy", NAMES)).toBe(false);
    expect(textNamesMe("ping @Sam-Lopez", NAMES)).toBe(true);
    expect(textNamesMe("cc @hq2/sam-lopez", NAMES)).toBe(true);
    expect(textNamesMe("cc @hq2/sam", NAMES)).toBe(false);
    expect(textNamesMe("@you: the build is red", NAMES)).toBe(false);
    expect(textNamesMe("(@SAM-LOPEZ) see above", NAMES)).toBe(true);
    expect(textNamesMe("@sambot ran it", NAMES)).toBe(false);
    expect(textNamesMe("@monk please rebase", NAMES)).toBe(false);
    expect(textNamesMe("mail sam@example.com", NAMES)).toBe(false);
    expect(textNamesMe("@youssef said so", NAMES)).toBe(false);
  });

  it("selects a reply that starts by addressing him by name with a comma or colon, only at the start", () => {
    expect(textNamesMe("Sam, the canary is green", NAMES)).toBe(true);
    expect(textNamesMe("  sam: one question", NAMES)).toBe(true);
    expect(textNamesMe("Sam-Lopez, done", NAMES)).toBe(true);
    expect(textNamesMe("Sam said we should wait", NAMES)).toBe(false);
    expect(textNamesMe("I asked sam, he agreed", NAMES)).toBe(false);
  });

  it("does not count a mention inside inline code or a fenced code block", () => {
    expect(textNamesMe("run `notify @sam-lopez` later", NAMES)).toBe(false);
    expect(textNamesMe("see:\n```\n@sam-lopez hello\n```\ndone", NAMES)).toBe(false);
    expect(textNamesMe("~~~sh\nsam, ok\n~~~", NAMES)).toBe(false);
    expect(textNamesMe("```\nunclosed @sam-lopez", NAMES)).toBe(false);
    // outside the code it still counts
    expect(textNamesMe("`x` then @sam-lopez", NAMES)).toBe(true);
    expect(textNamesMe("```\ncode\n```\n@sam-lopez look", NAMES)).toBe(true);
  });

  it("selects the first reply after each of his as the answer to him, and nothing else from agents", () => {
    const a1 = agent("agent chatter");
    const h1 = human("why is it slow?");
    const answer = agent("because of the cache", "web-dizzy");
    const after = agent("I agree with dizzy");
    const h2 = human("ok");
    const answer2 = agent("noted");
    const ids = mineReplyIds(thread([a1, h1, answer, after, h2, answer2]), NAMES);
    expect([...ids]).toEqual([h1.id, answer.id, h2.id, answer2.id]);
  });

  it("builds the short view with the counts of replies left out before, between and after", () => {
    const rs = [agent("a"), agent("b"), human("c"), agent("d"), agent("e"), agent("f"), agent("@sam-lopez g"), agent("h")];
    const sel = mineReplyIds(thread(rs), NAMES);
    const view = buildMineThreadView(rs, sel);
    expect(view.total).toBe(8);
    expect(view.hiddenBefore).toBe(2);
    expect(view.shown.map((s) => [s.reply.text, s.index, s.hiddenAfter])).toEqual([
      ["c", 2, 0],
      ["d", 3, 2],
      ["@sam-lopez g", 6, 1],
    ]);
    expect(hiddenRepliesLabel(2)).toBe("… 2 replies not for you, not shown");
    expect(hiddenRepliesLabel(1)).toBe("… 1 reply not for you, not shown");
  });

  it("keeps the reply at the top across the switch: the same one, else the nearest shown one after it, else the end", () => {
    const rs = [agent("a"), human("b"), agent("c"), agent("d"), agent("e")];
    const sel = mineReplyIds(thread(rs), NAMES); // b and c
    expect(mineToggleAnchor(rs, sel, { id: rs[0]!.id, offset: 2 }, true)).toEqual({ id: rs[1]!.id, offset: 0 });
    expect(mineToggleAnchor(rs, sel, { id: rs[2]!.id, offset: 1 }, true)).toEqual({ id: rs[2]!.id, offset: 1 });
    expect(mineToggleAnchor(rs, sel, { id: rs[3]!.id, offset: 0 }, true)).toBe("end");
    expect(mineToggleAnchor(rs, sel, { id: "root", offset: 3 }, true)).toEqual({ id: "root", offset: 3 });
    expect(mineToggleAnchor(rs, sel, { id: rs[2]!.id, offset: 1 }, false)).toEqual({ id: rs[2]!.id, offset: 1 });
    expect(mineToggleAnchor(rs, sel, null, true)).toBeNull();
  });
});
