import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import stringWidth from "string-width";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  brailleSpinner,
  blinkingCursor,
  buildPulseBarSpans,
  buildShimmerSpans,
  buildTrailPulseBarSpans,
  setReducedMotion,
  sparkleSpinner,
} from "../src/tui/animations.js";
import { loadTuiPrefs, saveTuiPrefs } from "../src/tui/prefs.js";
import {
  applyTheme,
  contrastRatio,
  getActiveThemeName,
  QUOTA_GLYPH,
  statusGlyph,
  T,
  UI_CHROME_GLYPHS,
  THEMES,
  truncate,
  type ThemeName,
} from "../src/tui/tokens.js";
import {
  Card,
  ComposerFrame,
  ConfirmDialog,
  EmptyState,
  fitKeyHints,
  KeyHints,
  keyHintsWidth,
  layoutTabs,
  ModalOverlay,
  ModePill,
  Rule,
  Scrollbar,
  scrollbarThumb,
  SectionLabel,
  Tabs,
  ToastStack,
  type KeyHint,
} from "../src/tui/ui/index.js";
import { renderTui } from "./helpers/tui.js";

const BRAND = ["#6dffa6", "#ffe45c", "#ff5d4d", "#3d6bff", "#6c92ff"];
const hexRe = /^#[0-9a-f]{6}([0-9a-f]{2})?$/;

function isNeutralDark(hex: string): boolean {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  // Near-black and never blue-tinted beyond a tiny cool cast.
  return Math.max(r, g, b) <= 0x38 && b - Math.min(r, g) <= 8;
}

describe("glyph widths", () => {
  const STATUSES = ["working", "waiting_for_input", "completed", "quota_limited", "crashed", "stopped", "unknown"];

  it("every status glyph is exactly one terminal column", () => {
    for (const st of STATUSES) {
      const { glyph } = statusGlyph(st);
      expect({ st, glyph, w: stringWidth(glyph) }).toEqual({ st, glyph, w: 1 });
      expect(/\p{Emoji_Presentation}/u.test(glyph)).toBe(false);
    }
    expect(statusGlyph("quota_limited").glyph).toBe(QUOTA_GLYPH);
    expect(QUOTA_GLYPH).not.toBe("⏳");
  });

  it("every UI chrome glyph and spinner frame is exactly one terminal column", () => {
    const glyphs: Array<[string, string]> = [
      ...Object.entries(UI_CHROME_GLYPHS),
      ...Array.from({ length: 10 }, (_, i): [string, string] => [`spinner${i}`, brailleSpinner(i)]),
    ];
    for (const [name, glyph] of glyphs) {
      expect({ name, glyph, w: stringWidth(glyph) }).toEqual({ name, glyph, w: 1 });
      expect(/\p{Emoji_Presentation}/u.test(glyph)).toBe(false);
    }
  });
});

describe("tokens & themes", () => {
  afterEach(() => {
    applyTheme("obsidian");
  });

  it("keeps every legacy key and adds semantic keys", () => {
    for (const key of [
      "paper", "pane", "elevated", "selection", "border", "ink", "dim", "muted",
      "working", "warn", "danger", "cobalt", "accent",
      "focus", "link", "code", "codeBg", "faint", "borderStrong", "output", "think",
      "diffAddBg", "diffDelBg", "userBg", "backdrop",
    ]) {
      expect(T).toHaveProperty(key);
      expect((T as unknown as Record<string, string>)[key]).toMatch(hexRe);
    }
  });

  it("obsidian keeps the pure-black ground, ink and brand accents", () => {
    const o = THEMES.obsidian;
    expect(o.paper).toBe("#0a0a0c");
    expect(o.ink).toBe("#ededf0");
    expect([o.working, o.warn, o.danger, o.cobalt, o.accent]).toEqual(BRAND);
    expect(o.focus).toBe("#6c92ff");
    expect(o.link).toBe("#6c92ff");
  });

  it.each(Object.keys(THEMES) as ThemeName[])("%s meets the WCAG contrast budget", (name) => {
    const p = THEMES[name];
    for (const surface of [p.paper, p.pane, p.elevated, p.selection]) {
      expect(contrastRatio(p.muted, surface)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(p.dim, p.paper)).toBeGreaterThanOrEqual(6);
    expect(contrastRatio(p.think, p.paper)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(p.output, p.paper)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(p.code, p.codeBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(p.selection, p.pane)).toBeGreaterThanOrEqual(1.25);
    expect(contrastRatio(p.elevated, p.paper)).toBeGreaterThanOrEqual(1.12);
    expect(contrastRatio(p.border, p.paper)).toBeGreaterThanOrEqual(1.45);
    // Brand accents identical everywhere; surfaces neutral near-black (no blue backgrounds).
    expect([p.working, p.warn, p.danger, p.cobalt, p.accent]).toEqual(BRAND);
    for (const s of [p.paper, p.pane, p.elevated, p.selection, p.codeBg, p.userBg, p.diffAddBg, p.diffDelBg]) {
      expect(s).toMatch(hexRe);
      expect(Math.max(...[1, 3, 5].map((i) => Number.parseInt(s.slice(i, i + 2), 16)))).toBeLessThanOrEqual(0x38);
    }
    for (const s of [p.paper, p.pane, p.elevated, p.selection, p.codeBg, p.userBg]) {
      expect(isNeutralDark(s)).toBe(true);
    }
  });

  it("contrastRatio matches known WCAG values", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });

  it("applyTheme mutates T in place and falls back to obsidian", () => {
    const ref = T;
    expect(applyTheme("high-contrast")).toBe("high-contrast");
    expect(getActiveThemeName()).toBe("high-contrast");
    expect(T).toBe(ref);
    expect(T.muted).toBe(THEMES["high-contrast"].muted);
    expect(statusGlyph("stopped").color).toBe(THEMES["high-contrast"].muted);
    expect(applyTheme("nope")).toBe("obsidian");
    expect(T.muted).toBe(THEMES.obsidian.muted);
  });

  it("keeps helper behaviour", () => {
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(statusGlyph("working")).toMatchObject({ glyph: "●", color: T.working });
  });

  it("re-renders with the new theme", async () => {
    const tui = await renderTui(<SectionLabel label="needs you" count={2} />, { columns: 80, rows: 3 });
    expect(tui.spans()[0]!.find((s) => s.text.includes("NEEDS"))?.fg).toBe("dim");
    await tui.unmount();
    applyTheme("soft");
    const tui2 = await renderTui(<SectionLabel label="needs you" count={2} />, { columns: 80, rows: 3 });
    expect(tui2.spans()[0]!.find((s) => s.text.includes("NEEDS"))?.fg).toBe("dim");
    expect(T.dim).toBe(THEMES.soft.dim);
  });
});

describe("tui prefs", () => {
  let home: string;
  const saved = { ...process.env };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hq2-tui-prefs-"));
    process.env.HQ2_HOME = home;
    delete process.env.HQ2_THEME;
    delete process.env.HQ2_MOUSE;
    delete process.env.HQ2_REDUCED_MOTION;
  });
  afterEach(() => {
    process.env = { ...saved };
    rmSync(home, { recursive: true, force: true });
  });

  it("defaults when the file is missing or malformed", () => {
    expect(loadTuiPrefs()).toEqual({ theme: "obsidian", mouse: false, reducedMotion: false });
    writeFileSync(join(home, "tui.json"), "{ not json");
    expect(loadTuiPrefs()).toEqual({ theme: "obsidian", mouse: false, reducedMotion: false });
    writeFileSync(join(home, "tui.json"), JSON.stringify({ theme: 3, mouse: "yes" }));
    expect(loadTuiPrefs()).toEqual({ theme: "obsidian", mouse: false, reducedMotion: false });
  });

  it("saves partial prefs under the hq2 home and merges", () => {
    saveTuiPrefs({ theme: "soft" });
    saveTuiPrefs({ mouse: true });
    expect(JSON.parse(readFileSync(join(home, "tui.json"), "utf8"))).toEqual({ theme: "soft", mouse: true });
    expect(loadTuiPrefs()).toEqual({ theme: "soft", mouse: true, reducedMotion: false });
  });

  it("applies env overrides without persisting them", () => {
    saveTuiPrefs({ theme: "soft", mouse: false });
    process.env.HQ2_THEME = "high-contrast";
    process.env.HQ2_MOUSE = "1";
    process.env.HQ2_REDUCED_MOTION = "1";
    expect(loadTuiPrefs()).toEqual({ theme: "high-contrast", mouse: true, reducedMotion: true });
    saveTuiPrefs({ reducedMotion: false });
    expect(JSON.parse(readFileSync(join(home, "tui.json"), "utf8"))).toEqual({
      theme: "soft",
      mouse: false,
      reducedMotion: false,
    });
  });
});

describe("reduced motion", () => {
  afterEach(() => setReducedMotion(false));

  it("animates by default", () => {
    expect(brailleSpinner(0)).not.toBe(brailleSpinner(1));
    expect(buildShimmerSpans("Thinking…", 6).length).toBeGreaterThan(1);
  });

  it("freezes spinners, shimmer and pulse bars", () => {
    setReducedMotion(true);
    expect(new Set([0, 1, 2, 3].map(brailleSpinner)).size).toBe(1);
    expect(new Set([0, 1, 2, 3].map(sparkleSpinner)).size).toBe(1);
    expect(new Set([0, 1, 2, 3, 4, 5].map(blinkingCursor)).size).toBe(1);
    expect(buildShimmerSpans("Thinking…", 6)).toEqual([{ text: "Thinking…", fg: T.dim }]);
    expect(buildPulseBarSpans(5)).toEqual(buildPulseBarSpans(0));
    expect(buildTrailPulseBarSpans(7)).toEqual(buildTrailPulseBarSpans(0));
  });
});

const HINTS: KeyHint[] = [
  { key: "↵", label: "send", priority: 5 },
  { key: "esc", label: "back", priority: 4 },
  { key: "^p", label: "edit queued", priority: 1 },
  { key: "/", label: "search", priority: 2 },
  { key: "?", label: "help", priority: 3 },
];

describe("KeyHints", () => {
  it("measures and fits by priority without cutting items", () => {
    expect(keyHintsWidth([{ key: "a", label: "bc" }, { key: "d", label: "" }])).toBe(4 + 2 + 1);
    expect(fitKeyHints(HINTS, 200)).toEqual(HINTS);
    const fit = fitKeyHints(HINTS, 30);
    expect(keyHintsWidth(fit)).toBeLessThanOrEqual(30);
    expect(fit.map((h) => h.key)).toEqual(["↵", "esc", "?"]);
    expect(fitKeyHints(HINTS, 34).map((h) => h.key)).toEqual(["↵", "esc", "/", "?"]);
    expect(fitKeyHints(HINTS, 8).map((h) => h.key)).toEqual(["↵"]);
    expect(fitKeyHints(HINTS, 2)).toEqual([]);
  });

  it.each([80, 120])("renders two-tone hints without brackets at %i cols", async (columns) => {
    const tui = await renderTui(<KeyHints hints={HINTS} width={columns === 80 ? 30 : 100} />, { columns, rows: 3 });
    const row = tui.lastFrame().split("\n")[0]!;
    expect(row).not.toMatch(/[[\]]/);
    expect(row).toContain("↵ send  esc back");
    if (columns === 80) expect(row).not.toContain("edit queued");
    else expect(row).toContain("^p edit queued");
    const spans = tui.spans()[0]!;
    expect(spans.find((s) => s.text.includes("esc"))?.fg).toBe("ink");
    expect(spans.find((s) => s.text.includes("back"))?.fg).toBe("muted");
  });
});

describe("ModePill / SectionLabel / Rule", () => {
  it("renders an inverse pill, label with count and a hairline", async () => {
    const tui = await renderTui(
      <box flexDirection="column" width="100%">
        <ModePill label="typing" />
        <SectionLabel label="Needs you" count={2} countColor={T.warn} />
        <Rule />
        <Rule width={10} />
      </box>,
      { columns: 80, rows: 6 },
    );
    const rows = tui.lastFrame().split("\n");
    expect(rows[0]).toBe(" TYPING");
    expect(rows[1]).toBe("NEEDS YOU 2");
    expect(rows[2]).toBe("─".repeat(80));
    expect(rows[3]).toBe("─".repeat(10));
    const pill = tui.spans()[0]!.find((s) => s.text.includes("TYPING"))!;
    expect(pill.bg).toBe("accent"); // `focus` shares the legacy `accent` hex
    expect(pill.fg).toBe("paper");
    expect(tui.spans()[1]!.find((s) => s.text.includes("2"))?.fg).toBe("warn");
  });
});

describe("Tabs", () => {
  const tabs = [
    { id: "agents", label: "Agents", shortLabel: "Agt" },
    { id: "board", label: "Board", badge: "⚠" },
    { id: "assistant", label: "Assistant", shortLabel: "Asst" },
    { id: "plugins", label: "Plugins", shortLabel: "Plg" },
  ];

  it("degrades labels when narrow but never to empty", () => {
    for (const width of [60, 30, 26, 20, 12, 4]) {
      const cells = layoutTabs(tabs, "assistant", width);
      expect(cells).toHaveLength(4);
      for (const c of cells) expect(c.label.length).toBeGreaterThan(0);
    }
    expect(layoutTabs(tabs, "assistant", 60).map((c) => c.label)).toEqual(["Agents", "Board", "Assistant", "Plugins"]);
    expect(layoutTabs(tabs, "assistant", 36).map((c) => c.label)).toEqual(["Agt", "Board", "Assistant", "Plg"]);
  });

  it.each([80, 120])("renders active tab bold ink with a focus marker at %i cols", async (columns) => {
    const tui = await renderTui(<Tabs tabs={tabs} activeId="board" width={columns} />, { columns, rows: 3 });
    const row = tui.lastFrame().split("\n")[0]!;
    expect(row).toContain("▸ Board ⚠");
    expect(row).toContain("Assistant");
    const spans = tui.spans()[0]!;
    const active = spans.find((s) => s.text.includes("Board"))!;
    expect(active.fg).toBe("ink");
    expect(active.bold).toBe(true);
    expect(spans.find((s) => s.text.includes("▸"))?.fg).toBe("accent");
    expect(spans.find((s) => s.text.includes("Agents"))?.fg).toBe("dim");
  });

  it("keeps every tab label visible at 20 cols", async () => {
    const tui = await renderTui(<Tabs tabs={tabs} activeId="board" width={20} />, { columns: 20, rows: 3 });
    const row = tui.lastFrame().split("\n")[0]!;
    expect(row.length).toBeLessThanOrEqual(20);
    for (const ch of ["A", "B", "P"]) expect(row).toContain(ch);
  });
});

describe("ComposerFrame / Card", () => {
  it.each([80, 120])("puts titles in the borders at %i cols", async (columns) => {
    const tui = await renderTui(
      <box flexDirection="column" width="100%">
        <ComposerFrame title="Message Miles" bottomTitle="3 lines" focused>
          <text>hello</text>
        </ComposerFrame>
        <Card title="Permission" tone="warn">
          <text>Allow Bash(git push)?</text>
        </Card>
      </box>,
      { columns, rows: 10 },
    );
    const rows = tui.lastFrame().split("\n");
    expect(rows[0]).toMatch(/^╭─ Message Miles ─+╮$/);
    expect(rows[1]).toContain("│ hello");
    expect(rows[2]).toMatch(/^╰─+ 3 lines ─╯$/);
    expect(rows[0]!.length).toBe(columns);
    expect(rows[3]).toMatch(/^╭─ Permission ─+╮$/);
    expect(rows[4]).toContain("Allow Bash(git push)?");
    const spans = tui.spans();
    expect(spans[0]![0]!.fg).toBe("accent");
    expect(spans[3]![0]!.fg).toBe("warn");
  });

  it("uses the neutral border when the composer is unfocused", async () => {
    const tui = await renderTui(
      <ComposerFrame title="Message Miles">
        <text>x</text>
      </ComposerFrame>,
      { columns: 80, rows: 4 },
    );
    expect(tui.spans()[0]![0]!.fg).toBe("border");
  });
});

describe("ModalOverlay / ConfirmDialog", () => {
  it.each([80, 120])("overlays a centred titled dialog while content behind stays rendered (%i cols)", async (columns) => {
    const tui = await renderTui(
      <box width="100%" height="100%" flexDirection="column">
        <text>BEHIND-LEFT-EDGE content row</text>
        <ModalOverlay title="Settings" width={40} height={6} footerHints={[{ key: "↵", label: "save" }]}>
          <text>Theme: obsidian</text>
        </ModalOverlay>
      </box>,
      { columns, rows: 12 },
    );
    const frame = tui.lastFrame();
    expect(frame).toContain("BEHIND-LEFT-EDGE");
    expect(frame).toContain("╭─ Settings ─");
    expect(frame).toContain("Theme: obsidian");
    expect(frame).toContain("↵ save");
    expect(frame).toContain(" esc close ─╯");
    const rows = frame.split("\n");
    const top = rows.findIndex((r) => r.includes("╭─ Settings"));
    expect(rows[top]!.indexOf("╭")).toBe(Math.floor((columns - 40) / 2));
  });

  it("confirms only on y; Enter does nothing; n / Esc cancel", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const tui = await renderTui(
      <box width="100%" height="100%">
        <ConfirmDialog
          title="Delete team"
          body="Delete team billing-v2? This stops 3 agents."
          confirmLabel="delete"
          tone="danger"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      </box>,
      { columns: 80, rows: 12 },
    );
    const frame = tui.lastFrame();
    expect(frame).toContain("Delete team billing-v2?");
    expect(frame).toContain("y delete  n cancel");
    expect(frame).not.toMatch(/\[y\]/);

    tui.stdin.write("\r");
    await tui.settle();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    tui.stdin.write("n");
    await tui.settle();
    expect(onCancel).toHaveBeenCalledTimes(1);

    tui.stdin.write("\x1b");
    await tui.settle();
    expect(onCancel).toHaveBeenCalledTimes(2);

    tui.stdin.write("Y");
    await tui.settle();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("ToastStack / Scrollbar / EmptyState", () => {
  it("stacks toasts top-right above content", async () => {
    const tui = await renderTui(
      <box width="100%" height="100%">
        <text>content</text>
        <ToastStack
          width={30}
          toasts={[
            { id: "1", level: "info", text: "Saved settings" },
            { id: "2", level: "error", text: "Board returned HTTP 502 and a very long trailing explanation" },
          ]}
        />
      </box>,
      { columns: 80, rows: 6 },
    );
    const rows = tui.lastFrame().split("\n");
    expect(rows[0]).toMatch(/^content\s+▌● Saved settings$/);
    expect(rows[1]).toMatch(/▌✕ Board returned HTTP 502 a…$/);
    expect(rows[1]!.length).toBe(79); // trailing pad space trimmed by the frame helper
  });

  it("computes scrollbar thumb geometry", () => {
    expect(scrollbarThumb({ total: 10, visible: 10, offset: 0, height: 10 })).toBeNull();
    expect(scrollbarThumb({ total: 100, visible: 10, offset: 0, height: 10 })).toEqual({ start: 0, size: 1 });
    expect(scrollbarThumb({ total: 100, visible: 10, offset: 90, height: 10 })).toEqual({ start: 9, size: 1 });
    expect(scrollbarThumb({ total: 20, visible: 10, offset: 5, height: 10 })).toEqual({ start: 3, size: 5 });
  });

  it("renders a scrollbar track and nothing when content fits", async () => {
    const tui = await renderTui(
      <box flexDirection="row">
        <Scrollbar total={40} visible={4} offset={0} height={4} />
        <Scrollbar total={4} visible={4} offset={0} height={4} />
        <text>x</text>
      </box>,
      { columns: 80, rows: 5 },
    );
    const rows = tui.lastFrame().split("\n");
    expect(rows[0]).toBe("┃x");
    expect(rows[1]).toBe("│");
    expect(rows[3]).toBe("│");
  });

  it.each([80, 120])("centres an empty state at %i cols", async (columns) => {
    const tui = await renderTui(
      <box width="100%" height="100%">
        <EmptyState
          title="No agents yet"
          hints={["Start one to get going."]}
          keyHints={[{ key: "n", label: "new agent" }]}
          width={columns}
        />
      </box>,
      { columns, rows: 8 },
    );
    const frame = tui.lastFrame();
    expect(frame).toContain("No agents yet");
    expect(frame).toContain("Start one to get going.");
    expect(frame).toContain("n new agent");
    const titleRow = frame.split("\n").find((r) => r.includes("No agents yet"))!;
    expect(titleRow.indexOf("No")).toBeGreaterThan(columns / 2 - 12);
  });
});
