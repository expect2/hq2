import { describe, expect, it } from "vitest";
import {
  buildMergedTurnText,
  classifyCarriedOver,
  coalesceWakeup,
  collapseWakeups,
  formatThreadNotes,
  isBoardTraffic,
  splitQueueForDrain,
  type QueuedPrompt,
} from "../src/daemon/board-merge.js";
import type { UserMessageSource, WakeupEvent } from "../src/shared/protocol.js";

const ev = (id: string, threadId: string, at: string, author = "miles"): WakeupEvent => ({
  id,
  threadId,
  channel: "hq/demo",
  reason: "mention",
  summary: "s",
  author,
  receivedAt: at,
});

const q = (text: string, kind?: UserMessageSource["kind"]): QueuedPrompt => ({
  text,
  source: kind ? { kind } : undefined,
});

describe("board-merge wakeup coalescing", () => {
  it("coalesces events per thread, keeping earliest time and distinct authors", () => {
    const list: WakeupEvent[] = [];
    coalesceWakeup(list, ev("a", "th-1", "2026-12-02T05:00:00.000Z", "miles"));
    coalesceWakeup(list, ev("b", "th-2", "2026-12-02T05:01:00.000Z", "keith"));
    coalesceWakeup(list, ev("c", "th-1", "2026-12-02T05:02:00.000Z", "keith"));
    coalesceWakeup(list, ev("d", "th-1", "2026-12-02T05:03:00.000Z", "miles"));
    expect(list.map((w) => w.threadId)).toEqual(["th-1", "th-2"]);
    expect(list[0]).toMatchObject({
      count: 3,
      receivedAt: "2026-12-02T05:00:00.000Z",
      authors: ["miles", "keith"],
    });
    expect(list[1]!.count ?? 1).toBe(1);
  });

  it("promotes the reason to mention when either event is a mention", () => {
    const list: WakeupEvent[] = [];
    coalesceWakeup(list, { ...ev("a", "th-1", "2026-12-02T05:00:00.000Z"), reason: "human_reply" });
    coalesceWakeup(list, ev("b", "th-1", "2026-12-02T05:01:00.000Z"));
    expect(list[0]!.reason).toBe("mention");
  });

  it("caps recorded authors at five", () => {
    const list: WakeupEvent[] = [];
    for (let i = 0; i < 8; i++) {
      coalesceWakeup(list, ev(`e${i}`, "th-1", `2026-12-02T05:0${i}:00.000Z`, `a${i}`));
    }
    expect(list[0]!.authors).toHaveLength(5);
    expect(list[0]!.count).toBe(8);
  });

  it("collapses a legacy multi-event list", () => {
    const legacy = [
      ev("a", "th-1", "2026-12-02T05:00:00.000Z"),
      ev("b", "th-1", "2026-12-02T06:00:00.000Z"),
    ];
    expect(collapseWakeups(legacy)).toHaveLength(1);
    expect(collapseWakeups(legacy)[0]!.count).toBe(2);
    expect(legacy).toHaveLength(2);
  });

  it("formats one line per thread", () => {
    const list: WakeupEvent[] = [];
    coalesceWakeup(list, ev("a", "th-1", "2026-12-02T05:00:00.000Z", "miles"));
    coalesceWakeup(list, ev("b", "th-1", "2026-12-02T05:02:00.000Z", "keith"));
    expect(formatThreadNotes(list)).toBe(
      "- th-1 (#hq/demo): 2 new since 2026-12-02T05:00:00.000Z, from miles, keith",
    );
  });

  it("coalesces inline message snippets (deduped, capped at 5) and includes them in thread notes", () => {
    const list: WakeupEvent[] = [];
    coalesceWakeup(list, {
      ...ev("a", "th-1", "2026-12-02T05:00:00.000Z", "miles"),
      messageId: "msg_1",
      messages: [
        {
          id: "msg_1",
          author: "miles",
          createdAt: "2026-12-02T05:00:00.000Z",
          text: "@donna check PR #42",
        },
      ],
    });
    coalesceWakeup(list, {
      ...ev("b", "th-1", "2026-12-02T05:02:00.000Z", "keith"),
      messageId: "msg_2",
      messages: [
        {
          id: "msg_2",
          author: "keith",
          createdAt: "2026-12-02T05:02:00.000Z",
          text: "@donna also check auth.ts",
        },
      ],
    });
    expect(list[0]!.messages).toHaveLength(2);
    expect(list[0]!.messageId).toBe("msg_2");
    const notes = formatThreadNotes(list);
    expect(notes).toContain("- th-1 (#hq/demo): 2 new since 2026-12-02T05:00:00.000Z, from miles, keith");
    expect(notes).toContain("[miles · msg_1 · 2026-12-02T05:00:00.000Z] @donna check PR #42");
    expect(notes).toContain("[keith · msg_2 · 2026-12-02T05:02:00.000Z] @donna also check auth.ts");
  });
});

describe("board-merge queue splitting", () => {
  it("treats peer and board sources as board traffic", () => {
    expect(isBoardTraffic(q("a", "peer"))).toBe(true);
    expect(isBoardTraffic(q("a", "board"))).toBe(true);
    expect(isBoardTraffic(q("a", "human"))).toBe(false);
    expect(isBoardTraffic(q("a", "system"))).toBe(false);
    expect(isBoardTraffic(q("a"))).toBe(false);
  });

  it("runs an operator entry at the head alone", () => {
    const r = splitQueueForDrain([q("op1", "human"), q("p1", "peer"), q("op2"), q("p2", "peer")]);
    expect(r.merged).toBe(false);
    expect(r.turn.map((x) => x.text)).toEqual(["op1"]);
    expect(r.rest.map((x) => x.text)).toEqual(["p1", "op2", "p2"]);
  });

  it("pulls all board traffic when the head is board traffic", () => {
    const r = splitQueueForDrain([q("p1", "peer"), q("op2"), q("b1", "board"), q("p2", "peer")]);
    expect(r.merged).toBe(true);
    expect(r.turn.map((x) => x.text)).toEqual(["p1", "b1", "p2"]);
    expect(r.rest.map((x) => x.text)).toEqual(["op2"]);
  });

  it("returns empty results for an empty queue", () => {
    expect(splitQueueForDrain([])).toEqual({ turn: [], rest: [], merged: false });
  });

  it("returns a single message unchanged and wraps several", () => {
    expect(buildMergedTurnText([q("only", "peer")], null)).toBe("only");
    const out = buildMergedTurnText([q("first", "peer"), q("second", "peer")], "- th-1 ...");
    expect(out.startsWith("2 messages arrived while you were busy, oldest first.")).toBe(true);
    expect(out.indexOf("first")).toBeLessThan(out.indexOf("second"));
    expect(out.indexOf("second")).toBeLessThan(out.indexOf("- th-1 ..."));
  });

  it("returns the notes alone when there are no messages", () => {
    expect(buildMergedTurnText([], "NOTES")).toBe("NOTES");
  });

  it("appends notes after a single message", () => {
    const out = buildMergedTurnText([q("only", "peer")], "NOTES");
    expect(out.indexOf("only")).toBeLessThan(out.indexOf("NOTES"));
  });

  it("classifies carried-over texts", () => {
    expect(
      classifyCarriedOver("Message from dogfooding/miles (@dogfooding-miles):\nhi"),
    ).toEqual({ kind: "peer" });
    expect(classifyCarriedOver("Message from operator:\nhi")).toBeUndefined();
    expect(classifyCarriedOver("please also run the tests")).toBeUndefined();
  });
});
