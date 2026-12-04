import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import { wrapTextLines as boardWrapTextLines } from "../src/tui/BoardView.js";
import {
  parseInlineMarkdown,
  renderLineText,
  renderMarkdownLines,
  tintCodeLine,
  type ConversationRenderLine,
} from "../src/tui/markdown.js";
import { displayWidth, truncateToWidth, wrapStyledSpans, wrapTextLines } from "../src/tui/text-wrap.js";
import { T } from "../src/tui/tokens.js";

const texts = (lines: ConversationRenderLine[]) => lines.map(renderLineText);
const maxWidth = (lines: ConversationRenderLine[]) => Math.max(0, ...texts(lines).map((t) => stringWidth(t)));
const render = (md: string, width: number, extra: Partial<Parameters<typeof renderMarkdownLines>[2]> = {}) =>
  renderMarkdownLines(md, width, { keyPrefix: "t", ...extra });

describe("text-wrap", () => {
  it("BoardView keeps re-exporting the moved wrapTextLines", () => {
    expect(boardWrapTextLines).toBe(wrapTextLines);
    expect(wrapTextLines("alpha beta gamma delta epsilon", 12)).toEqual(["alpha beta", "gamma delta", "epsilon"]);
  });

  it("measures CJK and emoji as double width", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("日本")).toBe(4);
    expect(displayWidth("👍")).toBe(2);
    expect(truncateToWidth("日本語のテキスト", 7)).toBe("日本語…");
    expect(displayWidth(truncateToWidth("日本語のテキスト", 7))).toBeLessThanOrEqual(7);
  });

  it("wraps styled spans by display width and keeps styles", () => {
    const lines = wrapStyledSpans([{ text: "hello " }, { text: "bold world", bold: true }], 8);
    expect(lines.map((l) => l.map((s) => s.text).join(""))).toEqual(["hello", "bold", "world"]);
    expect(lines[1]![0]!.bold).toBe(true);
  });

  it("hard-wraps code preserving whitespace", () => {
    const lines = wrapStyledSpans([{ text: "    indented code here" }], 10, "hard");
    expect(lines.map((l) => l.map((s) => s.text).join(""))).toEqual(["    indent", "ed code he", "re"]);
  });
});

describe("parseInlineMarkdown", () => {
  it("styles bold, italic, strike, code, links and bare URLs", () => {
    const spans = parseInlineMarkdown(
      "A **b** *i* _u_ ~~s~~ `c` [d](https://x.dev) https://e.com/p.",
    );
    const by = (t: string) => spans.find((s) => s.text === t)!;
    expect(by("b").bold).toBe(true);
    expect(by("i").italic).toBe(true);
    expect(by("u").italic).toBe(true);
    expect(by("s").strike).toBe(true);
    expect(by("c")).toMatchObject({ fg: T.code, bg: T.codeBg });
    expect(by("d")).toMatchObject({ fg: T.link, underline: true });
    expect(by("https://e.com/p")).toMatchObject({ fg: T.link, underline: true });
    // Trailing punctuation is not part of the URL.
    expect(spans.at(-1)!.text).toBe(".");
    // Inline code is distinct from links.
    expect(T.code).not.toBe(T.link);
  });

  it("nests emphasis around code", () => {
    const spans = parseInlineMarkdown("**run `bun test` now**");
    expect(spans.map((s) => s.text).join("")).toBe("run bun test now");
    expect(spans.find((s) => s.text === "bun test")).toMatchObject({ fg: T.code, bold: true });
  });

  it("does not treat snake_case or arithmetic as emphasis", () => {
    expect(parseInlineMarkdown("use my_var_name and 2*3*4").map((s) => s.text).join("")).toBe(
      "use my_var_name and 2*3*4",
    );
    expect(parseInlineMarkdown("use my_var_name").every((s) => !s.italic)).toBe(true);
  });

  it("highlights mentions and channels only when opted in", () => {
    expect(parseInlineMarkdown("ping @miles in #billing").some((s) => s.fg === T.focus)).toBe(false);
    const on = parseInlineMarkdown("ping @miles in #billing, not a#b", {}, true);
    expect(on.filter((s) => s.fg === T.focus).map((s) => s.text)).toEqual(["@miles", "#billing"]);
  });

  it("highlights /-qualified handles and channels whole, without trailing punctuation", () => {
    const focus = (s: string) =>
      parseInlineMarkdown(s, {}, true)
        .filter((sp) => sp.fg === T.focus)
        .map((sp) => sp.text);
    const spans = parseInlineMarkdown("Ask @hq2/example-agent in #hq/example-team.", {}, true);
    expect(spans.filter((s) => s.fg === T.focus).map((s) => s.text)).toEqual([
      "@hq2/example-agent",
      "#hq/example-team",
    ]);
    expect(spans.at(-1)).toMatchObject({ text: "." });
    expect(spans.at(-1)!.fg).not.toBe(T.focus);
    expect(focus("hey @all and @name in #general")).toEqual(["@all", "@name", "#general"]);
    expect(focus("trailing @hq2/ slash")).toEqual(["@hq2"]);
    // Email addresses are not mentions.
    expect(focus("mail a@b.co today")).toEqual([]);
    // URLs with fragments and @ stay links.
    const url = parseInlineMarkdown("see https://x.dev/@user/page#frag now", {}, true);
    expect(url.map((s) => s.text)).toEqual(["see ", "https://x.dev/@user/page#frag", " now"]);
    expect(url[1]).toMatchObject({ fg: T.link, underline: true });
    expect(url[1]!.bold).toBeUndefined();
  });

  it("does not treat a Markdown heading marker as a channel", () => {
    const lines = render("# Title", 40, { highlightMentions: true });
    expect(texts(lines)).toEqual(["Title"]);
    expect(lines[0]!.spans.some((s) => s.fg === T.focus)).toBe(false);
    expect(parseInlineMarkdown("# Title", {}, true).some((s) => s.fg === T.focus)).toBe(false);
  });
});

describe("renderMarkdownLines", () => {
  it("keeps the conversation `● ` first-line prefix and preserves plain output", () => {
    const lines = render("Updated **BoardRouter** to poll every `2s`.\nSecond line.", 60, {
      firstLinePrefix: { text: "● ", fg: T.ink, bold: true },
    });
    expect(texts(lines)).toEqual(["● Updated BoardRouter to poll every 2s.", "  Second line."]);
  });

  it("never exceeds the width at narrow sizes (including prefix)", () => {
    const md = [
      "# A rather long heading that needs wrapping",
      "Paragraph with **bold words** and a https://example.com/very/long/url/that/keeps/going link.",
      "- bullet with plenty of words to wrap around",
      "  - nested bullet also wrapping around the edge",
      "1. numbered item that wraps around too",
      "> quote that wraps around the narrow width",
      "```",
      "const longIdentifierName = someFunctionCall(argumentOne, argumentTwo);",
      "```",
    ].join("\n");
    for (const width of [12, 20, 33, 80]) {
      const lines = render(md, width, { firstLinePrefix: { text: "● " } });
      expect(maxWidth(lines)).toBeLessThanOrEqual(width);
    }
  });

  it("wraps CJK and emoji by display width", () => {
    const lines = render("日本語のテキストはとても長いです 👍👍👍 絵文字", 12);
    for (const t of texts(lines)) expect(stringWidth(t)).toBeLessThanOrEqual(12);
    expect(texts(lines).join("")).toContain("👍");
  });

  it("renders distinct heading levels", () => {
    const lines = render("# H1\n## H2\n### H3\n#### H4", 40);
    const first = (i: number) => lines[i]!.spans[0]!;
    expect(first(0)).toMatchObject({ text: "H1", bold: true, underline: true, fg: T.ink });
    expect(first(1)).toMatchObject({ text: "H2", bold: true, fg: T.ink });
    expect(first(1).underline).toBeUndefined();
    expect(first(2)).toMatchObject({ text: "H3", bold: true, fg: T.dim });
    expect(first(3)).toMatchObject({ text: "H4", italic: true, fg: T.dim });
  });

  it("renders nested bullets, numbered and task lists with hanging indents", () => {
    const lines = render(
      "- top\n  - child\n    - grandchild\n1. one\n10. ten\n- [ ] open\n- [x] done",
      40,
    );
    expect(texts(lines)).toEqual([
      "• top",
      "  ◦ child",
      "    ▪ grandchild",
      "1. one",
      "10. ten",
      "☐ open",
      "☑ done",
    ]);
    const wrapped = render("- alpha beta gamma delta epsilon", 14);
    expect(texts(wrapped)).toEqual(["• alpha beta", "  gamma delta", "  epsilon"]);
    expect(lines[6]!.spans[0]!.fg).toBe(T.working);
  });

  it("renders blockquotes with a left rail and horizontal rules", () => {
    const lines = render("> quoted\n>> deeper\n\n---", 20);
    expect(texts(lines)[0]).toBe("▎ quoted");
    expect(texts(lines)[1]).toBe("▎ ▎ deeper");
    expect(texts(lines)[3]).toBe("─".repeat(20));
  });

  it("renders fenced code with a language label on the code surface", () => {
    const lines = render("before\n```ts\nconst x = \"s\"; // note\n```\nafter", 40);
    expect(texts(lines)).toEqual(["before", " ts", '  const x = "s"; // note', "after"]);
    expect(lines[1]!.bg).toBe(T.codeBg);
    expect(lines[2]!.bg).toBe(T.codeBg);
    const code = lines[2]!.spans;
    expect(code.find((s) => s.text === "const")).toMatchObject({ bold: true });
    expect(code.find((s) => s.text === '"s"')).toMatchObject({ fg: T.codeString });
    expect(code.find((s) => s.text === "// note")).toMatchObject({ fg: T.muted, italic: true });
    expect(lines[3]!.bg).toBeUndefined();
  });

  it("treats an unterminated fence as code to the end (streaming)", () => {
    const lines = render("Intro\n```py\ndef f():\n    return 1", 30, {
      streamingCursor: { text: "▍", fg: T.working },
    });
    expect(texts(lines)).toEqual(["Intro", " py", "  def f():", "      return 1▍"]);
    expect(lines.slice(1).every((l) => l.bg === T.codeBg)).toBe(true);
  });

  it("aligns pipe tables and truncates them to the width", () => {
    const md = "| Name | Qty | Note |\n|:--|--:|:-:|\n| a | 1 | x |\n| a much longer name here | 12345 | wide note column |";
    const wide = render(md, 80);
    const c0 = "a much longer name here".length;
    const c2 = "wide note column".length;
    expect(texts(wide)[0]).toBe(`${"Name".padEnd(c0)} │   Qty │ ${"Note".padStart(4 + Math.floor((c2 - 4) / 2)).padEnd(c2)}`);
    expect(texts(wide)[1]).toMatch(/^─+┼─+┼─+$/);
    expect(texts(wide)[2]).toBe(`${"a".padEnd(c0)} │     1 │ ${"x".padStart(1 + Math.floor((c2 - 1) / 2)).padEnd(c2)}`);
    const narrow = render(md, 24);
    expect(maxWidth(narrow)).toBeLessThanOrEqual(24);
    expect(texts(narrow).join("\n")).toContain("…");
    expect(narrow[0]!.spans.some((s) => s.bold)).toBe(true);
  });

  it("emits one blank spacer line per empty source line", () => {
    const lines = render("a\n\nb", 20, { firstLinePrefix: { text: "● " } });
    expect(texts(lines)).toEqual(["● a", " ", "  b"]);
  });

  it("highlights mentions when requested", () => {
    const lines = render("cc @lead on #ops", 40, { highlightMentions: true });
    expect(lines[0]!.spans.filter((s) => s.fg === T.focus).map((s) => s.text)).toEqual(["@lead", "#ops"]);
  });

  it("is pure and stable for identical input", () => {
    const md = "# x\n- y\n```\nz\n```";
    expect(render(md, 30)).toEqual(render(md, 30));
    expect(new Set(render(md, 30).map((l) => l.key)).size).toBe(render(md, 30).length);
  });

  it("tints diff code blocks with semantic colours", () => {
    expect(tintCodeLine("+added", "diff")[0]!.fg).toBe(T.working);
    expect(tintCodeLine("-removed", "diff")[0]!.fg).toBe(T.danger);
  });
});
