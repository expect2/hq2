import { describe, expect, it } from "vitest";
import { commentMentions, completeMention, mentionAtCaret } from "../src/pages/web/comment-mentions.js";

describe("Living Pages comment mentions", () => {
  it("offers only unique, addressable page members with the Board token for their kind", () => {
    const agent = { kind: "agent", role: "admitted_agent", actorId: "session-one", handle: "Scout" } as const;
    const human = { kind: "human", role: "viewer", actorId: "human:guest", handle: "Guest" } as const;
    const members = [
      { ...agent, boardMention: "@hq2/team-scout" },
      { ...human, boardMention: "@guest-account" },
      { ...agent, actorId: "no-profile", handle: "another-agent" },
      { ...human, actorId: "human:operator", handle: "operator" },
      { ...agent, boardMention: "@team-scout" },
      { ...human, boardMention: "@hq2/impostor" },
      { ...human, boardMention: "@all" },
      { ...human, boardMention: "@invalid name" },
      { ...agent, actorId: "one", boardMention: "@hq2/ambiguous" },
      { ...agent, actorId: "two", boardMention: "@hq2/AMBIGUOUS" },
    ];
    expect(commentMentions(members)).toEqual([
      { token: "@hq2/team-scout", handle: "Scout" },
      { token: "@guest-account", handle: "Guest" },
    ]);
    expect(commentMentions()).toEqual([]);
  });

  it("recognizes a partial mention at the caret and leaves email, other words and punctuation alone", () => {
    expect(mentionAtCaret("a@b", 3)).toBeNull();
    expect(mentionAtCaret("x @@a", 5)).toBeNull();
    expect(mentionAtCaret("x @abc, now", 8)).toBeNull();
    expect(mentionAtCaret("line\n(@hq2/tea)", 13)).toEqual({ start: 6, end: 14, query: "hq2/te" });
    expect(mentionAtCaret("hello @", 7)).toEqual({ start: 6, end: 7, query: "" });
  });

  it("replaces the full active token and positions the caret without consuming following prose", () => {
    const token = "@hq2/team-scout";
    for (const after of ["", " to confirm", ", please", "\nnext line"]) {
      const value = "ask @partial" + after;
      const range = mentionAtCaret(value, 6)!;
      const result = completeMention(value, range, token);
      expect(result.value).toBe("ask " + token + (after || " "));
      expect(result.caret).toBe(("ask " + token).length + (!after || after.startsWith(" ") ? 1 : 0));
    }
  });
});
