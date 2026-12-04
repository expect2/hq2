import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import type { SessionTranscriptSnapshot } from "../src/shared/protocol.js";
import { buildConversationRenderLines } from "../src/tui/ConversationView.js";
import { getConversationLineSearchText } from "../src/tui/less-pager.js";
import { renderLineText } from "../src/tui/markdown.js";
import { T } from "../src/tui/tokens.js";

function transcript(items: SessionTranscriptSnapshot["items"], queuedMessages: string[] = []): SessionTranscriptSnapshot {
  return { sessionId: "s1", items, queuedMessages };
}

describe("conversation user turns", () => {
  it("applies inline Markdown (code, bold, mentions) to user text without block rendering", () => {
    const lines = buildConversationRenderLines(
      transcript([
        {
          id: "u1",
          kind: "user",
          text: "Run `bun test` and **ship** it, ping @hq2/example-agent in #hq/example-team.\n# not a heading",
        },
      ]),
      80,
    );
    const userLines = lines.filter((l) => l.key.startsWith("u1:u:"));
    const text = userLines.map(renderLineText).join("\n");
    expect(text).not.toContain("`");
    expect(text).not.toContain("**");
    expect(text).toContain("┃ Run bun test and ship it");
    // Block markers stay literal (inline styling only).
    expect(text).toContain("┃ # not a heading");
    const spans = userLines.flatMap((l) => l.spans);
    expect(spans.find((s) => s.text === "bun test")).toMatchObject({ fg: T.code });
    expect(spans.find((s) => s.text === "ship")).toMatchObject({ bold: true });
    expect(spans.find((s) => s.text === "@hq2/example-agent")).toMatchObject({ fg: T.focus, bold: true });
    expect(spans.find((s) => s.text === "#hq/example-team")).toMatchObject({ fg: T.focus, bold: true });
    // Rail + user surface unchanged; search text is the rendered row text.
    for (const l of userLines) {
      expect(l.bg).toBe(T.userBg);
      expect(l.spans[0]!.text).toBe("┃ ");
      expect(getConversationLineSearchText(l)).toBe(renderLineText(l));
    }
  });

  it("wraps user turns within the width under the rail", () => {
    const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    const lines = buildConversationRenderLines(transcript([{ id: "u1", kind: "user", text: `**${long}**` }]), 40);
    const userLines = lines.filter((l) => l.key.startsWith("u1:u:"));
    expect(userLines.length).toBeGreaterThan(3);
    for (const l of userLines) {
      expect(stringWidth(renderLineText(l))).toBeLessThanOrEqual(40);
      expect(l.spans[0]!.text).toBe("┃ ");
    }
  });
});

describe("queued messages", () => {
  it("tag each message with a dim `queued N` chip and add no inline hint row", () => {
    const lines = buildConversationRenderLines(transcript([], ["first follow-up", "second follow-up"]), 60);
    const texts = lines.map(renderLineText);
    expect(texts).toContain("┊ queued 1 first follow-up");
    expect(texts).toContain("┊ queued 2 second follow-up");
    expect(texts.join("\n")).not.toMatch(/\[queued/);
    expect(texts.join("\n")).not.toMatch(/\^P|\^X|\^G|edit last queued|clear queue|steer now/);
    expect(lines.some((l) => l.key === "queued:hint")).toBe(false);
    const chip = lines.flatMap((l) => l.spans).find((s) => s.text === "queued 1");
    expect(chip).toMatchObject({ fg: T.muted, bg: T.elevated });
  });
});
