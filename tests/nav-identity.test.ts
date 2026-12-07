import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DirectBoardHttpClient } from "../src/daemon/board-http.js";
import { buildThreadSummaries, parseBoardMessagesJson } from "../src/daemon/board-router.js";
import type { BoardActor, BoardMessage, BoardThread, DaemonSnapshot } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { buildActivityItems, messageAuthorName, threadStarterName } from "../src/tui/redesign/model.js";
import {
  boardMe,
  buildTeamPage,
  countRepliesForMe,
  emptyReadState,
  isByMe,
  isWrittenByMe,
  markThreadSeen,
  mergeReadStates,
  mineReplyIds,
  parseReadState,
  repliesForMe,
  textNamesMe,
} from "../src/tui/redesign/nav-model.js";
import { createFileReadStateStore } from "../src/tui/redesign/read-state.js";

/**
 * Package I: the signed-in human is identified by the Board's exact account id (`boardAuth.vercelUserId`), never by
 * the shape of an id and never by ids learned from earlier sends.
 */

// Two human accounts on one Board, as the Board reports them: an opaque account id as handle, nothing else.
const ID_A = "Aa12Bb34Cc56Dd78Ee90Ff12";
const ID_B = "Gg12Hh34Ii56Jj78Kk90Ll12";
const readerA: BoardActor = { handle: ID_A };
const readerB: BoardActor = { handle: ID_B };
const agent: BoardActor = { profile: "review-monk" };

const root: BoardMessage = { id: "root", text: "Review tasks", channel: "hq/review", by: agent, createdAt: "2026-12-07T10:00:00Z" };
const question: BoardMessage = { ...root, id: "q", threadId: root.id, parentId: root.id, by: readerB, text: "Check the docs", createdAt: "2026-12-07T10:01:00Z" };
const answer: BoardMessage = { ...question, id: "ans", parentId: question.id, by: agent, text: "Friday is correct", createdAt: "2026-12-07T10:02:00Z" };
const colleagueThread: BoardThread = { root, replies: [question, answer] };
const colleagueSummary = buildThreadSummaries([root, ...colleagueThread.replies])[0]!;
const fresh = emptyReadState("2026-12-06T10:00:00Z");

/**
 * "me" as WorkspaceApp builds it: `handles` is the user name (mentions, being addressed by name); `ids` is the
 * account id the sign-in reports (none while unknown), which alone decides who wrote a message.
 */
function meFor(userName: string, accountId?: string) {
  const handles = [userName];
  const ids = accountId ? [accountId] : [];
  return { handles, ids, me: boardMe(handles, accountId) };
}

describe("the reviewer's cases (astra-board-account), ported", () => {
  it("does not claim a colleague's question and its answer while the current identity is unresolved", () => {
    const { me } = meFor("reader-a");
    expect([...mineReplyIds(colleagueThread, me)]).toEqual([]);
    expect(countRepliesForMe(colleagueThread, colleagueSummary, fresh, me).forMe).toBe(0);
  });

  it("gives a colleague a different author label once the current account id is known", () => {
    const { ids } = meFor("reader-a", ID_A);
    expect(messageAuthorName(readerA, [], ids)).toBe("you");
    expect(messageAuthorName(readerB, [], ids)).not.toBe("you");
    expect(messageAuthorName(readerB, [], ids)).toBe("someone");
  });

  it("switching accounts with the same read-state file keeps authors distinct", () => {
    // An old file that still holds ids an earlier client learned for both accounts.
    const saved = parseReadState({ ...fresh, myAccountIds: [ID_A, ID_B] }, "2026-12-07T00:00:00Z");
    const merged = mergeReadStates(saved, fresh);
    expect("myAccountIds" in merged).toBe(false);
    // Signed in as A: the colleague B's question and the answer to it are not mine.
    expect([...mineReplyIds(colleagueThread, meFor("reader-a", ID_A).me)]).toEqual([]);
    // Signed in as B on the same file: B's own question is mine, and the answer to it is for B.
    expect(repliesForMe(colleagueThread, meFor("reader-b", ID_B).me).map((x) => [x.id, x.reason])).toEqual([
      ["q", "by-me"],
      ["ans", "answers-me"],
    ]);
  });
});

describe("written by me is exact", () => {
  it("is a profile-less message whose handle equals the account id byte for byte", () => {
    expect(isWrittenByMe({ handle: ID_A }, [ID_A])).toBe(true);
    expect(isWrittenByMe({ handle: ` ${ID_A} ` }, [ID_A])).toBe(true);
    expect(isWrittenByMe({ handle: ID_A.toLowerCase() }, [ID_A])).toBe(false);
    expect(isWrittenByMe({ handle: ID_A.slice(0, -1) }, [ID_A])).toBe(false);
    expect(isWrittenByMe({ handle: ID_B }, [ID_A])).toBe(false);
    // An agent's message is never mine, even if it carried my handle.
    expect(isWrittenByMe({ profile: "web-monk", handle: ID_A }, [ID_A])).toBe(false);
  });

  it("keeps messages created by this client's own message box (no handle, name 'you') mine, with or without a known id", () => {
    for (const ids of [[], [ID_A]]) {
      expect(isWrittenByMe({ name: "you" }, ids)).toBe(true);
      expect(isWrittenByMe({ profile: "hq2/you" }, ids)).toBe(true);
      // A hosted message without a handle is not mine: no author data, or only someone's display name.
      expect(isWrittenByMe(undefined, ids)).toBe(false);
      expect(isWrittenByMe({}, ids)).toBe(false);
      expect(isWrittenByMe({ name: "Dana" }, ids)).toBe(false);
      expect(messageAuthorName(undefined, [], ids)).toBe("someone");
      expect(messageAuthorName({ name: "Dana" }, [], ids)).toBe("Dana");
    }
  });

  it("never takes the user name as a handle for mine: the Board does not put it there", () => {
    expect(isWrittenByMe({ handle: "samlopez" }, [ID_A])).toBe(false);
    expect(isByMe({ ...question, by: { handle: "samlopez" } }, boardMe(["samlopez"], ID_A))).toBe(false);
    expect(messageAuthorName({ handle: "samlopez" }, [], [ID_A])).not.toBe("you");
  });

  it("is the same rule for author labels and for 'only mine' (one implementation)", () => {
    const cases: BoardActor[] = [readerA, readerB, { name: "you" }, agent, { handle: "samlopez" }];
    for (const accountId of [undefined, ID_A]) {
      const { ids, me } = meFor("samlopez", accountId);
      for (const by of cases) {
        const msg: BoardMessage = { ...question, by };
        expect(messageAuthorName(by, [], ids) === "you").toBe(isByMe(msg, me));
      }
    }
  });
});

describe("while the account id is unknown", () => {
  const { ids, me } = meFor("samlopez");

  it("shows a human message it cannot place under a neutral label, never as 'you' and never the id", () => {
    expect(messageAuthorName({ handle: ID_A }, [], ids)).toBe("someone");
    expect(messageAuthorName({ handle: ID_A, name: "Dana" }, [], ids)).toBe("Dana");
    expect(threadStarterName({ authorLabel: ID_A, isHuman: true }, [], ids)).toBe("someone");
  });

  it("does not select it as mine in 'only mine'", () => {
    const thread: BoardThread = { root, replies: [{ ...question, by: readerA }, answer] };
    expect([...mineReplyIds(thread, me)]).toEqual([]);
  });

  it("still counts explicit addressing: an exact mention of the user name, or opening with it or its short form", () => {
    const replies: BoardMessage[] = [
      { ...answer, id: "1", parentId: root.id, text: "@samlopez the plan is ready" },
      { ...answer, id: "2", parentId: root.id, text: "Sam, the run is done." },
      { ...answer, id: "3", parentId: root.id, text: "samlopez: done" },
      { ...answer, id: "4", parentId: root.id, text: "@sam the run is done" },
      { ...answer, id: "5", parentId: root.id, text: `@${ID_A} the run is done` },
    ];
    expect(repliesForMe({ root, replies }, me).map((x) => [x.id, x.reason])).toEqual([
      ["1", "names-me"],
      ["2", "names-me"],
      ["3", "names-me"],
      ["4", null],
      ["5", null],
    ]);
  });
});

describe("with the account id known and two human accounts on the Board", () => {
  const snapshot = (accountId?: string) =>
    ({
      sessions: [],
      teams: [{ id: "review", name: "review", boardChannel: "hq/review", createdAt: "2026-12-01T00:00:00Z" }],
      workspace: createEmptyWorkspaceState(),
      artifacts: [],
      boardConfigured: true,
      boardAuth: {
        state: "ready",
        vercelCliAvailable: true,
        vercelUser: "reader-a",
        ...(accountId ? { vercelUserId: accountId } : {}),
        availableTeams: [],
        checkedAt: "2026-12-07T00:00:00Z",
      },
    }) as unknown as DaemonSnapshot;

  // The colleague B starts a thread with a question; an agent answers it. I (A) start another; an agent answers.
  const bRoot: BoardMessage = { id: "tb", channel: "hq/review", text: "Is the release on Friday?", by: readerB, createdAt: "2026-12-07T10:00:00Z" };
  const bAnswer: BoardMessage = { id: "tb1", channel: "hq/review", threadId: "tb", parentId: "tb", text: "Yes, Friday.", by: agent, createdAt: "2026-12-07T10:05:00Z" };
  const aRoot: BoardMessage = { id: "ta", channel: "hq/review", text: "Who reviews the docs?", by: readerA, createdAt: "2026-12-07T11:00:00Z" };
  const aAnswer: BoardMessage = { id: "ta1", channel: "hq/review", threadId: "ta", parentId: "ta", text: "I will.", by: agent, createdAt: "2026-12-07T11:05:00Z" };
  const threads = buildThreadSummaries([bRoot, bAnswer, aRoot, aAnswer]);
  const reads = new Map<string, BoardThread>([
    ["tb", { root: bRoot, replies: [bAnswer] }],
    ["ta", { root: aRoot, replies: [aAnswer] }],
  ]);

  function newForYou(accountId?: string) {
    const { me } = meFor("reader-a", accountId);
    const forMeByThread = new Map(
      threads.map((th) => [th.id, countRepliesForMe(reads.get(th.id)!, th, fresh, me)]),
    );
    // No `humanHandles` passed: buildActivityItems takes the user name and the id from the snapshot.
    return buildActivityItems({
      snapshot: snapshot(accountId),
      threads,
      readState: fresh,
      transcriptsBySession: new Map(),
      forMeByThread,
    }).forYou.map((r) => [r.threadId, r.authorLabel, r.forMeCount]);
  }

  it("lists only my question's answer under NEW FOR YOU, started by me", () => {
    expect(newForYou(ID_A)).toEqual([["ta", "you", 1]]);
  });

  it("names the colleague's thread as started by 'someone' when a reply in it is addressed to me", () => {
    const named: BoardMessage = { ...bAnswer, id: "tb2", text: "@reader-a can you confirm?", createdAt: "2026-12-07T10:06:00Z" };
    const all = buildThreadSummaries([bRoot, bAnswer, named]);
    const me = meFor("reader-a", ID_A).me;
    const forMeByThread = new Map(
      all.map((th) => [th.id, countRepliesForMe({ root: bRoot, replies: [bAnswer, named] }, th, fresh, me)]),
    );
    const rows = buildActivityItems({ snapshot: snapshot(ID_A), threads: all, readState: fresh, transcriptsBySession: new Map(), forMeByThread }).forYou;
    expect(rows.map((r) => [r.threadId, r.authorLabel, r.forMeCount])).toEqual([["tb", "someone", 1]]);
  });

  it("lists nothing while the account id is unknown (nothing is guessed)", () => {
    expect(newForYou(undefined)).toEqual([]);
  });

  it("'only mine' ignores the other human's question and the answer to it", () => {
    const { me } = meFor("reader-a", ID_A);
    expect([...mineReplyIds(reads.get("tb")!, me)]).toEqual([]);
    expect([...mineReplyIds(reads.get("ta")!, me)]).toEqual(["ta1"]);
  });

  it("shows the other account under their display name or 'someone', never 'you', on the team page too", () => {
    const { handles, ids } = meFor("reader-a", ID_A);
    expect(messageAuthorName(readerB, [], ids)).toBe("someone");
    expect(messageAuthorName({ ...readerB, name: "Dana" }, [], ids)).toBe("Dana");
    const page = buildTeamPage({ threads, channel: "hq/review", readState: fresh, sessions: [], humanHandles: handles, myAccountIds: ids });
    const startedBy = Object.fromEntries(
      page.rows.flatMap((r) => (r.kind === "thread" ? [[r.id, r.startedBy]] : [])),
    );
    expect(startedBy).toEqual({ ta: "you", tb: "someone" });
  });

  it("never offers the account id as a name someone could be addressed by", () => {
    const { me } = meFor("reader-a", ID_A);
    expect(me.handles).toEqual(["reader-a"]);
    expect(me.names).toEqual(["reader-a", "reader"]);
    expect(me.ids).toEqual([ID_A]);
    expect(textNamesMe(`@${ID_A} done`, me)).toBe(false);
    expect(textNamesMe(`${ID_A}: done`, me)).toBe(false);
  });
});

describe("read state no longer keeps learned account ids", () => {
  it("loads an old file that still contains myAccountIds, and the key is gone after a save", () => {
    const dir = mkdtempSync(join(tmpdir(), "nav-identity-"));
    const path = join(dir, "tui-read-state.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        myAccountIds: [ID_A, ID_B],
        baselineAt: "2026-12-01T00:00:00.000Z",
        threads: { tb: { seen: 1, at: "2026-12-02T00:00:00.000Z" } },
        lastThreadByConv: {},
      }),
    );
    const store = createFileReadStateStore(path);
    const loaded = store.load();
    expect("myAccountIds" in loaded).toBe(false);
    expect(loaded.threads.tb?.seen).toBe(1);
    expect(store.save(markThreadSeen(loaded, "ta", 1, "2026-12-07T12:00:00.000Z"))).toBe(true);
    const onDisk = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect("myAccountIds" in onDisk).toBe(false);
    expect(Object.keys(onDisk.threads as object).sort()).toEqual(["ta", "tb"]);
  });
});

describe("the reviewer's wire-shape cases (astra-account-wire), ported", () => {
  const userName = "current-reader";
  const wireRoot = "msg_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee_1";

  // Turns green when the HTTP reader keeps the principal's id (not the user name) as a human's handle; the daemon
  // side is being changed separately.
  it("uses the stable principal id for history that still carries the author's previous user name", async () => {
    const author = (userId: string, username: string) => ({ principal: { userId, username } });
    const raw = [
      { id: wireRoot, sequence: 1, text: "Review" },
      { id: "r1", sequence: 2, text: "Original author", createdBy: author(ID_A, "former-reader") },
      { id: "r2", sequence: 3, text: "Another author", createdBy: author(ID_B, userName) },
    ];
    const client = new DirectBoardHttpClient({ fetchImpl: (async () => Response.json({ messages: raw })) as unknown as typeof fetch });
    const thread = await client.readThread("https://example.test/v1/messageboard/boards/brd_fixture", "fixture", wireRoot, {
      cachedChannel: "hq/demo",
    });
    expect(thread).toBeTruthy();
    // My message under a former user name is still mine; another account under my current user name is not, and
    // is shown by the display name the reader kept for it (never as "you", never by its id).
    const labels = thread!.replies.map((m) => messageAuthorName(m.by, [], [ID_A]));
    expect(labels[0]).toBe("you");
    expect(labels[1]).not.toBe("you");
    expect(labels[1]).not.toBe(ID_B);
    expect(thread!.replies.map((m) => m.by?.handle)).toEqual([ID_A, ID_B]);
    expect([...mineReplyIds(thread!, boardMe([userName], ID_A))]).toEqual(["r1"]);
  });

  it("keeps hosted human authors without a handle apart from this client's own messages", () => {
    const [first, ...replies] = parseBoardMessagesJson(
      JSON.stringify([
        { id: wireRoot, text: "Topic", by: { profile: "team-agent" } },
        { id: "r1", threadId: wireRoot, text: "Message from a colleague", by: { name: "Dana" } },
        { id: "r2", threadId: wireRoot, text: "Message with missing author metadata" },
      ]),
    );
    expect(replies.map((m) => messageAuthorName(m.by, [], [ID_A]))).toEqual(["Dana", "someone"]);
    expect([...mineReplyIds({ root: first!, replies }, boardMe([userName], ID_A))]).toEqual([]);
  });
});
