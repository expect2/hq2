import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundlePluginDirectory } from "../src/daemon/plugins/bundler.js";
import type { Hq2PluginManifest } from "../src/shared/plugin-protocol.js";
import type {
  AgentSession,
  DaemonSnapshot,
  ExternalSessionCandidate,
  HarnessProbeResult,
  HostRuntimeState,
  Ide2RepoCandidate,
  InstalledPluginStatus,
  RenderedSystemPromptPreview,
  Team,
} from "../src/shared/protocol.js";
import { loadAllTemplates, loadAllTemplatesAndPrompts } from "../src/shared/templates.js";
import * as clientSdk from "../src/plugin-sdk/client.js";
import { isReducedMotion, setReducedMotion } from "../src/tui/animations.js";
import { AddTeammateModal } from "../src/tui/modals/AddTeammateModal.js";
import { BoardSetupModal } from "../src/tui/modals/BoardSetupModal.js";
import { HELP_SECTIONS, HELP_TITLE, HelpModal } from "../src/tui/modals/HelpModal.js";
import { HostModal } from "../src/tui/modals/HostModal.js";
import { Ide2RepoPickerModal } from "../src/tui/modals/Ide2RepoPickerModal.js";
import { ImportSessionModal } from "../src/tui/modals/ImportSessionModal.js";
import { NewTeamModal } from "../src/tui/modals/NewTeamModal.js";
import { PluginModal } from "../src/tui/modals/PluginModal.js";
import { SettingsModal, type SettingsModalProps } from "../src/tui/modals/SettingsModal.js";
import { TeamModeModal } from "../src/tui/modals/TeamModeModal.js";
import { TeamSettingsModal } from "../src/tui/modals/TeamSettingsModal.js";
import { TemplatesModal } from "../src/tui/modals/TemplatesModal.js";
import { loadPluginViewComponent, PluginFaultBoundary } from "../src/tui/plugin-runtime.js";
import { applyTheme, getActiveThemeName, T, THEMES } from "../src/tui/tokens.js";
import { renderTui } from "./helpers/tui.js";

const NOW = "2026-12-01T12:00:00.000Z";

const team: Team = {
  id: "team-1",
  name: "payments",
  templateName: "jam",
  boardChannel: "hq/payments",
  cwd: "/workspace/payments",
  createdAt: NOW,
};

const harness = (id: string, version?: string): HarnessProbeResult => ({
  id,
  name: id,
  available: true,
  binary: id,
  version,
  source: "builtin",
});

const hosts: HostRuntimeState[] = [
  { alias: "local", target: "localhost", status: "connected", harnesses: [harness("claude"), harness("codex")] },
  { alias: "mini", target: "dev@mini.tailnet", status: "connecting", rttMs: 41, harnesses: [harness("claude")] },
];

const plugins: InstalledPluginStatus[] = [
  {
    id: "desktop-notify",
    name: "Desktop Notify",
    version: "0.1.0",
    host: "daemon",
    enabled: true,
    linked: false,
    source: "./plugins/desktop-notify",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    permissions: ["exec"],
    state: "active",
    contributes: { harnesses: [], views: [], cli: ["notify"], templates: 0 },
  },
  {
    id: "broken-plugin-with-a-very-long-identifier",
    name: "Broken",
    version: "2.0.0",
    host: "client",
    enabled: false,
    linked: true,
    source: "./x",
    permissions: [],
    state: "error",
  },
];

const repos: Ide2RepoCandidate[] = Array.from({ length: 18 }, (_, i) => ({
  host: i % 3 === 0 ? "mini" : "local",
  path: `/workspace/very/long/path/to/repository-number-${i}`,
  name: `repo-${i}`,
  branch: i % 2 === 0 ? `feature/branch-${i}` : undefined,
  dirtyCount: i < 4 ? 4 - i : 0,
}));

const candidates: ExternalSessionCandidate[] = Array.from({ length: 30 }, (_, i) => ({
  harness: i % 2 === 0 ? "claude" : "codex",
  host: "local",
  sessionId: `sess-${i}`,
  cwd: `/workspace/project-${i}`,
  title: `Imported conversation number ${i} with a fairly long descriptive title`,
  updatedAt: NOW,
  isLiveElsewhere: i === 1,
  supportsFork: true,
}));

function settingsProps(overrides: Partial<SettingsModalProps> = {}): SettingsModalProps {
  return {
    cwd: "/workspace/payments",
    harnesses: [harness("claude", "2.1.0"), harness("codex")],
    templates: loadAllTemplatesAndPrompts({ hq2Home: "/tmp/nonexistent-hq2-home" }),
    plugins,
    hosts,
    onUpdateConfig: vi.fn(async () => {}),
    loadBoardStatus: vi.fn(async () => ({
      state: "unconfigured" as const,
      vercelCliAvailable: true,
      availableTeams: [],
      checkedAt: NOW,
    })),
    onRunVercelLogin: vi.fn(async () => {}),
    onConfigureBoard: vi.fn(async () => ({
      state: "ready" as const,
      vercelCliAvailable: true,
      availableTeams: [],
      checkedAt: NOW,
    })),
    onEditTemplate: vi.fn(async () => {}),
    onResetTemplate: vi.fn(async () => {}),
    onRefreshTemplates: vi.fn(async () => {}),
    onTogglePlugin: vi.fn(async () => {}),
    onRemovePlugin: vi.fn(async () => {}),
    onInstallPlugin: vi.fn(async () => {}),
    onAddHost: vi.fn(async () => {}),
    onRemoveHost: vi.fn(async () => {}),
    onClose: vi.fn(),
    ...overrides,
  };
}

const teamTemplates = loadAllTemplates({ hq2Home: "/tmp/nonexistent-hq2-home" });

/** Every modal, rendered standalone (ModalHost adds only backdrop + centering). */
const MODALS: Array<{ name: string; title: string; node: () => ReactNode }> = [
  {
    name: "NewTeamModal",
    title: "New Team",
    node: () => (
      <NewTeamModal
        cwd="/workspace"
        templates={teamTemplates}
        teams={[{ ...team, context: "Shared context" }]}
        hosts={hosts}
        availableHarnesses={["claude", "codex"]}
        onCreateTeam={vi.fn(async () => {})}
        onCreateSession={vi.fn(async () => {})}
        onEditTemplate={vi.fn(async () => {})}
        onEditContextInEditor={vi.fn(async () => null)}
        onClose={vi.fn()}
      />
    ),
  },
  {
    name: "ImportSessionModal",
    title: "Import Existing Session",
    node: () => (
      <ImportSessionModal
        teams={[team]}
        loadCandidates={async () => candidates}
        onImport={vi.fn(async () => {})}
        onClose={vi.fn()}
      />
    ),
  },
  {
    name: "AddTeammateModal",
    title: "Add Teammate",
    node: () => (
      <AddTeammateModal
        team={team}
        suggestedRoles={["driver", "navigator"]}
        hosts={hosts}
        availableHarnesses={["claude", "codex"]}
        onAdd={vi.fn(async () => {})}
        onClose={vi.fn()}
      />
    ),
  },
  {
    name: "TeamModeModal",
    title: "Cooperation Model",
    node: () => <TeamModeModal team={team} templates={teamTemplates} onSelect={vi.fn(async () => {})} onClose={vi.fn()} />,
  },
  {
    name: "SettingsModal",
    title: "hq2 Settings",
    node: () => <SettingsModal {...settingsProps()} />,
  },
  {
    name: "SettingsModal (agent-prompt)",
    title: "hq2 Settings · Agent prompt",
    node: () => <SettingsModal {...settingsProps({ initialSection: "agent-prompt" })} />,
  },
  {
    name: "SettingsModal (appearance)",
    title: "hq2 Settings · Appearance",
    node: () => <SettingsModal {...settingsProps({ initialSection: "appearance" })} />,
  },
  {
    name: "SettingsModal (teams)",
    title: "hq2 Settings · Teams",
    node: () => (
      <SettingsModal
        {...settingsProps({ initialSection: "teams", teams: [team], onOpenTeamSettings: vi.fn() })}
      />
    ),
  },
  {
    name: "SettingsModal (templates)",
    title: "Templates & System Prompts",
    node: () => <SettingsModal {...settingsProps({ initialSection: "templates" })} />,
  },
  {
    name: "Ide2RepoPickerModal",
    title: "Open in ide2",
    node: () => (
      <Ide2RepoPickerModal label="payments" repos={repos} onOpen={vi.fn(async () => {})} onOpenMany={vi.fn(async () => {})} onClose={vi.fn()} />
    ),
  },
  { name: "HelpModal", title: HELP_TITLE, node: () => <HelpModal onClose={vi.fn()} /> },
  {
    name: "PluginModal",
    title: "Installed Plugins",
    node: () => (
      <PluginModal plugins={plugins} onToggle={vi.fn(async () => {})} onRemove={vi.fn(async () => {})} onInstall={vi.fn(async () => {})} onClose={vi.fn()} />
    ),
  },
  {
    name: "HostModal",
    title: "Hosts",
    node: () => <HostModal hosts={hosts} onAddHost={vi.fn(async () => {})} onRemoveHost={vi.fn(async () => {})} onClose={vi.fn()} />,
  },
  {
    name: "BoardSetupModal",
    title: "Connect Vercel Board",
    node: () => (
      <BoardSetupModal
        cwd="/workspace/payments"
        loadStatus={async () => ({ state: "unconfigured", vercelCliAvailable: true, availableTeams: [], checkedAt: NOW })}
        onRunVercelLogin={vi.fn(async () => {})}
        onConfigure={vi.fn(async () => ({ state: "ready" as const, vercelCliAvailable: true, availableTeams: [], checkedAt: NOW }))}
        onClose={vi.fn()}
      />
    ),
  },
  {
    name: "TemplatesModal",
    title: "Templates & System Prompts",
    node: () => (
      <TemplatesModal
        data={loadAllTemplatesAndPrompts({ hq2Home: "/tmp/nonexistent-hq2-home" })}
        repoRoot="/workspace/payments"
        onEdit={vi.fn(async () => {})}
        onReset={vi.fn(async () => {})}
        onRefresh={vi.fn(async () => {})}
        onClose={vi.fn()}
      />
    ),
  },
];

/** Asserts the frame is one closed rounded box: `╭…╮`, `│…│` rows, `╰…╯`. */
function expectSingleClosedFrame(frame: string, columns: number): void {
  const lines = frame.split("\n");
  const top = lines.findIndex((l) => l.includes("╭"));
  const bottom = lines.findIndex((l) => l.includes("╰"));
  expect(top).toBeGreaterThanOrEqual(0);
  expect(bottom).toBeGreaterThan(top);
  expect(lines[top]!.trimEnd().endsWith("╮")).toBe(true);
  expect(lines[bottom]!.trimEnd().endsWith("╯")).toBe(true);
  for (let i = top + 1; i < bottom; i++) {
    const row = lines[i]!.trimEnd();
    expect(row.trimStart().startsWith("│"), `row ${i} left edge: ${row}`).toBe(true);
    expect(row.endsWith("│"), `row ${i} right edge: ${row}`).toBe(true);
  }
  // Exactly one top-left corner: frames never nest.
  expect(frame.split("╭").length - 1).toBe(1);
  for (const l of lines) expect([...l].length).toBeLessThanOrEqual(columns);
}

/** Bracketed key hints like `[Esc]`, `[Enter]`, `[e]`, `[Ctrl+N]` must not appear. */
function bracketedKeyHints(frame: string): string[] {
  return (frame.match(/\[[^\]\n]{1,16}\]/g) ?? []).filter((m) => m !== "[live→fork]");
}

describe("modal frames", () => {
  it.each(MODALS.map((m) => [m.name, m] as const))("%s renders inside one rounded frame at 80x24", async (_name, m) => {
    const tui = await renderTui(m.node(), { columns: 80, rows: 24 });
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain(m.title);
    expectSingleClosedFrame(frame, 80);
    expect(bracketedKeyHints(frame)).toEqual([]);
    await tui.unmount();
  });

  it.each(MODALS.map((m) => [m.name, m] as const))("%s has no bracketed key hints at 120x32", async (_name, m) => {
    const tui = await renderTui(m.node(), { columns: 120, rows: 32 });
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain(m.title);
    expectSingleClosedFrame(frame, 120);
    expect(bracketedKeyHints(frame)).toEqual([]);
    await tui.unmount();
  });

  it("marks list selection with ▸ and a focus-coloured marker, errors in coral", async () => {
    const tui = await renderTui(
      <TeamModeModal
        team={team}
        templates={teamTemplates}
        onSelect={async () => {
          throw new Error("switch failed");
        }}
        onClose={vi.fn()}
      />,
      { columns: 100, rows: 30 },
    );
    const marker = tui
      .spans()
      .flat()
      .find((s) => s.text.includes("▸"));
    expect(marker?.fg).toBe("accent"); // `accent` shares the `focus` hex and wins the reverse lookup
    tui.stdin.write("\r");
    await tui.settle();
    await tui.settle();
    const err = tui
      .spans()
      .flat()
      .find((s) => s.text.includes("switch failed"));
    expect(err?.fg).toBe("danger");
    await tui.unmount();
  });
});

describe("HelpModal", () => {
  it("exports its content as data with the new interaction model", () => {
    const all = HELP_SECTIONS.flatMap((s) => s.rows.map(([k, d]) => `${k} ${d}`)).join("\n");
    expect(all).toContain("Ctrl+O");
    expect(all).toMatch(/: in KEYS mode/);
    expect(all).toMatch(/TYPING/);
    expect(all).toMatch(/READER/);
    expect(all).toMatch(/KEYS/);
    expect(all).toMatch(/y confirms, Enter does not/);
    expect(all).toMatch(/Ctrl\+\]/);
    expect(all).toMatch(/even when a filter hides it/);
    expect(all).toMatch(/never treated as answers/);
    // Ctrl+Y is the copy binding that works in every mode; bare y / Y are KEYS-only.
    const global = HELP_SECTIONS.find((s) => s.title === "Global")!;
    const copyIdx = global.rows.findIndex(([k]) => k === "Ctrl+Y");
    const bareIdx = global.rows.findIndex(([k]) => k === "y · Y");
    expect(copyIdx).toBeGreaterThanOrEqual(0);
    expect(copyIdx).toBeLessThan(bareIdx);
    expect(global.rows[copyIdx]![1]).toMatch(/every mode/);
    expect(global.rows[bareIdx]![1]).toMatch(/KEYS/);
    expect(all).toContain("Long requests: ↑/↓ pick an option, Enter answers; scroll keys are shown on the card");
    expect(all).not.toMatch(/HOTKEYS|Hotkey mode/);
  });

  async function collectScrolled(size: { columns: number; rows: number }): Promise<{ first: string; all: string; last: string }> {
    const tui = await renderTui(<HelpModal onClose={vi.fn()} />, size);
    const first = tui.lastFrame();
    const frames = [first];
    for (let i = 0; i < 90; i++) {
      tui.stdin.write("j");
      await tui.settle();
      frames.push(tui.lastFrame());
    }
    tui.stdin.write("G");
    await tui.settle();
    const last = tui.lastFrame();
    frames.push(last);
    await tui.unmount();
    return { first, all: frames.join("\n"), last };
  }

  it("is single-column, aligned and scrollable at 80x24 with nothing lost", async () => {
    const { first, all, last } = await collectScrolled({ columns: 80, rows: 24 });
    expectSingleClosedFrame(first, 80);
    expect(first).toContain(HELP_TITLE);
    expect(first).not.toContain("█"); // no wordmark when cramped
    expect(first).toContain("MODES");
    expect(first).not.toContain("Follow mode");
    expect(last).toContain("Follow mode");
    expect(last).not.toContain("MODES");
    // Every key and the start of every description is visible somewhere while scrolling.
    for (const sec of HELP_SECTIONS) {
      expect(all).toContain(sec.title.toUpperCase().slice(0, 30));
      for (const [key, desc] of sec.rows) {
        if (key) expect(all).toContain(key);
        expect(all).toContain(desc.split(" ").slice(0, 3).join(" "));
      }
    }
    // Key column aligned: every description column starts at the same offset.
    const starts = new Set<number>();
    for (const line of first.split("\n")) {
      const m = /^│ (TYPING|READER|KEYS)(\s+)\S/.exec(line);
      if (m) starts.add(m[1]!.length + m[2]!.length);
    }
    expect(starts.size).toBe(1);
  });

  it("uses two columns at 120x32 and shows the wordmark only when there is room", async () => {
    const tui = await renderTui(<HelpModal onClose={vi.fn()} />, { columns: 120, rows: 32 });
    const frame = tui.lastFrame();
    expectSingleClosedFrame(frame, 120);
    const labels = HELP_SECTIONS.map((s) => s.title.toUpperCase());
    const twoLabelLine = frame.split("\n").some((l) => labels.filter((lab) => l.includes(lab)).length >= 2);
    const twoKeyLine = frame.split("\n").some((l) => /TYPING .* (Enter · Ctrl\+J|a · b · s|Ctrl\+O)/.test(l));
    expect(twoLabelLine || twoKeyLine).toBe(true);
    expect(frame).not.toContain("█");
    await tui.unmount();

    const big = await renderTui(<HelpModal onClose={vi.fn()} />, { columns: 120, rows: 40 });
    expect(big.lastFrame()).toContain("█");
    expectSingleClosedFrame(big.lastFrame(), 120);
    await big.unmount();
  });

  it("closes on esc / q / ? / h", async () => {
    for (const key of ["\x1b", "q", "?", "h"]) {
      const onClose = vi.fn();
      const tui = await renderTui(<HelpModal onClose={onClose} />, { columns: 80, rows: 24 });
      tui.stdin.write(key);
      await tui.settle();
      expect(onClose).toHaveBeenCalled();
      await tui.unmount();
    }
  });
});

describe("Settings → Appearance", () => {
  let home: string;
  const saved = { ...process.env };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hq2-tui-modals-"));
    process.env.HQ2_HOME = home;
    delete process.env.HQ2_THEME;
    delete process.env.HQ2_MOUSE;
    delete process.env.HQ2_REDUCED_MOTION;
  });
  afterEach(() => {
    process.env = { ...saved };
    applyTheme("obsidian");
    setReducedMotion(false);
    rmSync(home, { recursive: true, force: true });
  });

  it("applies + persists theme, mouse and reduced motion and notifies the host", async () => {
    const onAppearanceChange = vi.fn();
    const tui = await renderTui(
      <SettingsModal {...settingsProps({ initialSection: "appearance", onAppearanceChange })} />,
      { columns: 80, rows: 24 },
    );
    const frame = tui.lastFrame();
    expect(frame).toContain("Appearance");
    expect(frame).toContain("obsidian");
    expect(frame).toContain("Mouse support");
    expect(frame).toContain("Reduced motion");
    expect(frame).toMatch(/Shift/);
    // Helper notes wrap instead of truncating at 80 columns.
    expect(frame).toContain("HQ2_REDUCED_MOTION");
    expect(frame).toContain("always win.");
    expect(frame).not.toMatch(/HQ2_REDUCE…/);
    // The section nav carries a right hairline: shortcut letters sit left of a `│` seam.
    const navRows = frame.split("\n").filter((l) => /Board\s+B\s*│/.test(l));
    expect(navRows.length).toBe(1);

    // Theme: → cycles obsidian → high-contrast, applied live and saved.
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(getActiveThemeName()).toBe("high-contrast");
    expect(T.ink).toBe(THEMES["high-contrast"].ink);
    expect(onAppearanceChange).toHaveBeenLastCalledWith({ theme: "high-contrast" });
    expect(JSON.parse(readFileSync(join(home, "tui.json"), "utf8"))).toEqual({ theme: "high-contrast" });
    expect(tui.lastFrame()).toContain("high-contrast");

    // Mouse support: defaults on, ↓ then Space toggles off (persisted; applies on next launch).
    tui.stdin.write("\x1b[B");
    tui.stdin.write(" ");
    await tui.settle();
    expect(onAppearanceChange).toHaveBeenLastCalledWith({ theme: "high-contrast", mouse: false });

    // Reduced motion: ↓ then Space toggles on and calls setReducedMotion.
    tui.stdin.write("\x1b[B");
    tui.stdin.write(" ");
    await tui.settle();
    expect(isReducedMotion()).toBe(true);
    expect(onAppearanceChange).toHaveBeenLastCalledWith({ theme: "high-contrast", mouse: false, reducedMotion: true });
    expect(JSON.parse(readFileSync(join(home, "tui.json"), "utf8"))).toEqual({
      theme: "high-contrast",
      mouse: false,
      reducedMotion: true,
    });
    await tui.unmount();
  });

  it("shows env pins and refuses to change a pinned setting", async () => {
    process.env.HQ2_THEME = "soft";
    const onAppearanceChange = vi.fn();
    const tui = await renderTui(
      <SettingsModal {...settingsProps({ initialSection: "appearance", onAppearanceChange })} />,
      { columns: 100, rows: 28 },
    );
    expect(tui.lastFrame()).toContain("pinned by HQ2_THEME");
    expect(tui.lastFrame()).toContain("soft");
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(onAppearanceChange).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain("unset it");
    await tui.unmount();
  });

  it("keeps the ground pure black in every theme", () => {
    for (const p of Object.values(THEMES)) expect(p.paper).toBe("#0a0a0c");
  });

  it.each([
    [80, 24],
    [140, 36],
  ])("renders and toggles Antigravity & Grok: post without asking in Settings → Assistant & General Settings at %ix%i", async (columns, rows) => {
    const onUpdateConfig = vi.fn(async () => {});
    const tui = await renderTui(
      <SettingsModal
        {...settingsProps({
          initialSection: "assistant",
          agyAutoApproveHq2Tools: true,
          onUpdateConfig,
        })}
      />,
      { columns, rows },
    );
    await tui.settle();
    const frame = tui.lastFrame();
    expectSingleClosedFrame(frame, columns);
    expect(bracketedKeyHints(frame)).toEqual([]);
    expect(frame).toContain("Antigravity & Grok: post without asking");
    if (columns >= 140) {
      expect(frame).toContain("Board replies, posts, messages and artifacts by Antigravity & Grok.");
    }

    // Move down 7 fields (0..6 -> 7 Antigravity toggle), press Space to toggle off, Enter to save
    for (let i = 0; i < 7; i++) {
      tui.stdin.write("\x1b[B");
    }
    tui.stdin.write(" ");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    await tui.settle();
    expect(onUpdateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ agyAutoApproveHq2Tools: false }),
    );
    await tui.unmount();
  });
});

describe("TeamSettingsModal → Antigravity hq2 tools override", () => {
  it.each([
    [80, 24],
    [140, 36],
  ])("renders and saves Antigravity & Grok: post without asking override cleanly at %ix%i", async (columns, rows) => {
    const onSave = vi.fn(async () => {});
    const onClose = vi.fn();
    const tui = await renderTui(
      <TeamSettingsModal
        team={team}
        teamHarnesses={["agy", "claude"]}
        globalAgyAutoApproveHq2Tools={true}
        onSave={onSave}
        onClose={onClose}
      />,
      { columns, rows },
    );
    await tui.settle();
    const frame = tui.lastFrame();
    expectSingleClosedFrame(frame, columns);
    expect(bracketedKeyHints(frame)).toEqual([]);
    expect(frame).toContain("Antigravity & Grok: post without asking");
    expect(frame).toContain("Board replies, posts, messages and artifacts by Antigravity & Grok.");
    if (columns >= 140) {
      expect(frame).toContain("default (matches global: on)");
    }

    // Move down 4 rows (Subagents -> Helpers subagents -> Helpers per agent -> Effort -> Antigravity)
    // Cycle twice right: inherit -> on -> off, then press Enter to save
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    await tui.settle();

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        target: team.id,
        agyAutoApproveHq2Tools: "off",
      }),
    );
    await tui.unmount();
  });
});

describe("Settings → Teams", () => {
  const helperTeam: Team = {
    ...team,
    id: "team-2",
    name: "hq2-improve",
    ephemeralMaxPerAgent: 4,
    ephemeralEffort: "high",
    ephemeralSubagents: "off",
  };

  it.each([
    [80, 24],
    [140, 36],
  ])("lists every team with a helper summary and ↵ opens its Team Settings at %ix%i", async (columns, rows) => {
    const onOpenTeamSettings = vi.fn();
    const tui = await renderTui(
      <SettingsModal
        {...settingsProps({ initialSection: "teams", teams: [team, helperTeam], onOpenTeamSettings })}
      />,
      { columns, rows },
    );
    await tui.settle();
    const frame = tui.lastFrame();
    expectSingleClosedFrame(frame, columns);
    expect(bracketedKeyHints(frame)).toEqual([]);
    // Teams sits right after Board in the nav and has no single-letter shortcut.
    const lines = frame.split("\n");
    const boardRow = lines.findIndex((l) => /Board\s+B\s*│/.test(l));
    expect(lines[boardRow + 1]).toMatch(/Teams\s+│/);
    expect(frame).toContain("#payments");
    expect(frame).toContain("#hq2-improve");
    // Defaults: 10 helpers per team (0 active), effort inherit, helpers' subagents follow the team (on).
    if (columns === 80) {
      expect(frame).toContain("Helpers 0 of 10 active · effort inherit · subagents on");
      expect(frame).toContain("Helpers 0 of 4 active · effort high · subagents off");
    } else {
      expect(frame).toContain("Helpers 0 of 10 active · helper effort inherit · helpers may use subagents: on");
      expect(frame).toContain("Helpers 0 of 4 active · helper effort high · helpers may use subagents: off");
    }
    expect(frame).toMatch(/↵ team settings/);

    // ↓ then ↵ opens the second team's settings.
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(onOpenTeamSettings).toHaveBeenCalledTimes(1);
    expect(onOpenTeamSettings).toHaveBeenCalledWith(helperTeam);

    // Esc returns to the section list (does not close Settings).
    const onClose = vi.fn();
    await tui.unmount();
    const tui2 = await renderTui(
      <SettingsModal {...settingsProps({ initialSection: "teams", teams: [team], onOpenTeamSettings, onClose })} />,
      { columns, rows },
    );
    tui2.stdin.write("\x1b");
    await tui2.settle();
    expect(onClose).not.toHaveBeenCalled();
    expect(tui2.lastFrame()).toContain("↑↓ section");
    await tui2.unmount();
  });

  it("shows an empty state with no teams", async () => {
    const onOpenTeamSettings = vi.fn();
    const tui = await renderTui(
      <SettingsModal {...settingsProps({ initialSection: "teams", teams: [], onOpenTeamSettings })} />,
      { columns: 80, rows: 24 },
    );
    await tui.settle();
    expect(tui.lastFrame()).toContain("No teams yet. Create one with /team.");
    tui.stdin.write("\r");
    await tui.settle();
    expect(onOpenTeamSettings).not.toHaveBeenCalled();
    await tui.unmount();
  });

  it("hides the Teams section when the host cannot open Team Settings", async () => {
    const tui = await renderTui(<SettingsModal {...settingsProps({ teams: [team] })} />, { columns: 80, rows: 24 });
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Teams");
    await tui.unmount();
  });
});

describe("SettingsModal Agent prompt & grouped TemplatesModal", () => {
  const sampleSessions: AgentSession[] = [
    {
      id: "sess-neon",
      name: "neon",
      teamId: team.id,
      role: "lead",
      boardProfile: "payments-neon",
      host: "local",
      harness: "claude",
      settings: {},
      cwd: "/workspace/payments",
      repoRoot: "/workspace/payments",
      tmuxSession: "hq2-neon",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: NOW,
      lastActivityAt: NOW,
    },
    {
      id: "sess-miles",
      name: "miles",
      boardProfile: "miles",
      host: "local",
      harness: "codex",
      settings: {},
      cwd: "/workspace/other",
      tmuxSession: "hq2-miles",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: NOW,
      lastActivityAt: NOW,
    },
  ];

  const previews: Record<string, RenderedSystemPromptPreview> = {
    "sess-neon": {
      sessionId: "sess-neon",
      sessionName: "payments/neon",
      harness: "claude",
      kind: "agent",
      teamName: "payments",
      role: "lead",
      templateSource: "builtin",
      templatePath: "/repo/templates/system/agent-system-prompt.md",
      appliesNote: "Takes effect at each agent's next launch.",
      sections: [
        {
          id: "identity",
          label: "IDENTITY & RULES",
          source: "builtin",
          content:
            "hq2 Identity: You are `payments/neon`.\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8\nLine 9\nLine 10",
        },
        {
          id: "team-context",
          label: "SHARED TEAM CONTEXT",
          source: "team:payments",
          content: "Always check Stripe idempotency keys.",
        },
        {
          id: "team-rules",
          label: "TEAM COOPERATION & ROLE",
          source: "builtin:jam",
          content: "Collective Jam shared rules.",
        },
      ],
      fullText: "full text neon",
    },
    "sess-miles": {
      sessionId: "sess-miles",
      sessionName: "miles",
      harness: "codex",
      kind: "agent",
      templateSource: "user",
      templatePath: "~/.hq2/templates/system/agent-system-prompt.md",
      appliesNote: "Takes effect at each agent's next launch.",
      sections: [
        {
          id: "identity",
          label: "IDENTITY & RULES",
          source: "user",
          content: "hq2 Identity: You are `miles` (standalone).",
        },
        {
          id: "standalone-board-rules",
          label: "STANDALONE BOARD RULES",
          source: "builtin",
          content: "Use --as miles when posting on Vercel Board.",
        },
        {
          id: "harness-codex",
          label: "HARNESS EXTRAS (codex)",
          source: "builtin",
          content: "Safe hq2 commands permitted.",
        },
      ],
      fullText: "full text miles",
    },
  };

  for (const size of [
    { columns: 80, rows: 24 },
    { columns: 140, rows: 36 },
  ]) {
    it(`renders SettingsModal → Agent prompt cleanly with agent cycling and scrolling at ${size.columns}x${size.rows}`, async () => {
      const loadPreview = vi.fn(async (id: string) => previews[id]!);
      const onRestart = vi.fn(async () => ({ restarted: ["neon", "miles"], failed: [] }));
      const tui = await renderTui(
        <SettingsModal
          {...settingsProps({
            initialSection: "agent-prompt",
            teams: [team],
            sessions: sampleSessions,
            loadSystemPromptPreview: loadPreview,
            onRestartAgentsForPrompt: onRestart,
          })}
        />,
        size,
      );
      await tui.settle();
      const firstFrame = tui.lastFrame();
      expectSingleClosedFrame(firstFrame, size.columns);
      expect(bracketedKeyHints(firstFrame)).toEqual([]);
      expect(firstFrame).toContain("Agent System Prompt");
      expect(firstFrame).toContain("Takes effect at each agent's next launch.");
      expect(firstFrame).toContain("payments/neon");
      expect(firstFrame).toContain("IDENTITY & RULES");
      // Even at 80 columns, `R restart` stays visible in the key row
      expect(firstFrame).toContain("R");
      expect(firstFrame).toContain("restart");

      // Scroll down through the preview to reveal later sections
      for (let i = 0; i < 12; i++) {
        tui.stdin.write("j");
      }
      await tui.settle();
      const scrolledFrame = tui.lastFrame();
      expectSingleClosedFrame(scrolledFrame, size.columns);
      expect(scrolledFrame).toContain("SHARED TEAM CONTEXT");

      // Cycle to second persistent agent (`miles`)
      tui.stdin.write("]");
      await tui.settle();
      const secondFrame = tui.lastFrame();
      expectSingleClosedFrame(secondFrame, size.columns);
      expect(secondFrame).toContain("miles");
      expect(secondFrame).toContain("STANDALONE BOARD RULES");

      // Trigger restart running agents (`R`)
      tui.stdin.write("R");
      await tui.settle();
      expect(onRestart).toHaveBeenCalledTimes(1);
      expect(tui.lastFrame()).toContain("Restarted 2");

      await tui.unmount();
    });

    it(`renders TemplatesModal with 3 system prompt groups, descriptions, and cooperation label at ${size.columns}x${size.rows}`, async () => {
      const data = loadAllTemplatesAndPrompts({ hq2Home: "/tmp/nonexistent-hq2-home" });
      const tui = await renderTui(
        <TemplatesModal
          data={data}
          repoRoot="/workspace/payments"
          onEdit={vi.fn(async () => {})}
          onReset={vi.fn(async () => {})}
          onRefresh={vi.fn(async () => {})}
          onClose={vi.fn()}
        />,
        size,
      );
      await tui.settle();
      const frame = tui.lastFrame();
      expectSingleClosedFrame(frame, size.columns);
      expect(bracketedKeyHints(frame)).toEqual([]);

      // Cooperation templates header & description visible
      if (size.columns >= 140) {
        expect(frame).toContain("COOPERATION TEMPLATES (added into system prompt)");
        expect(frame).toContain("AGENT SYSTEM PROMPT");
        expect(frame).toContain("MESSAGES SENT TO AGENTS");
        expect(frame).toContain("BOARD NOTICES");
      } else {
        expect(frame).toContain("COOPERATION TEMPLATES");
        expect(frame).toContain("AGENT SYSTEM PROMPT");
      }

      // Navigate down into AGENT SYSTEM PROMPT and MESSAGES SENT TO AGENTS and BOARD NOTICES
      for (let i = 0; i < data.team.length + 12; i++) {
        tui.stdin.write("j");
      }
      await tui.settle();
      const lowerFrame = tui.lastFrame();
      expectSingleClosedFrame(lowerFrame, size.columns);
      expect(lowerFrame).toContain("BOARD NOTICES");

      await tui.unmount();
    });
  }

  it("binds repo edit and reset actions to the selected agent's actual repo and override source", async () => {
    const repoASession: AgentSession = {
      ...sampleSessions[0]!,
      id: "sess-repo-a",
      name: "alpha",
      cwd: "/workspace/repo-a",
      repoRoot: "/workspace/repo-a",
    };
    const repoBSession: AgentSession = {
      ...sampleSessions[1]!,
      id: "sess-repo-b",
      name: "beta",
      cwd: "/workspace/repo-b",
      repoRoot: "/workspace/repo-b",
    };
    const noGitSession: AgentSession = {
      ...sampleSessions[1]!,
      id: "sess-no-git",
      name: "gamma",
      cwd: "/Users/operator",
      repoRoot: undefined,
    };

    const perAgentPreviews: Record<string, RenderedSystemPromptPreview> = {
      "sess-repo-a": {
        ...previews["sess-neon"]!,
        sessionId: "sess-repo-a",
        sessionName: "payments/alpha",
        repoRoot: "/workspace/repo-a",
        templateSource: "repo",
        templatePath: "/workspace/repo-a/.hq2/templates/system/agent-system-prompt.md",
      },
      "sess-repo-b": {
        ...previews["sess-miles"]!,
        sessionId: "sess-repo-b",
        sessionName: "beta",
        repoRoot: "/workspace/repo-b",
        templateSource: "user",
        templatePath: "~/.hq2/templates/system/agent-system-prompt.md",
      },
      "sess-no-git": {
        ...previews["sess-miles"]!,
        sessionId: "sess-no-git",
        sessionName: "gamma",
        repoRoot: undefined,
        templateSource: "builtin",
        templatePath: "/hq2/templates/system/agent-system-prompt.md",
      },
    };

    const onEditTemplate = vi.fn(async () => {});
    const onResetTemplate = vi.fn(async () => {});
    const tui = await renderTui(
      <SettingsModal
        {...settingsProps({
          initialSection: "agent-prompt",
          repoRoot: "/workspace/outer-sidebar-repo",
          teams: [team],
          sessions: [repoASession, repoBSession, noGitSession],
          loadSystemPromptPreview: vi.fn(async (id: string) => perAgentPreviews[id]!),
          onEditTemplate,
          onResetTemplate,
        })}
      />,
      { columns: 120, rows: 32 },
    );
    await tui.settle();

    // Agent A has a repo override in /workspace/repo-a (different from outer sidebar repo)
    expect(tui.lastFrame()).toContain("Source: repo");
    tui.stdin.write("E");
    await tui.settle();
    expect(onEditTemplate).toHaveBeenLastCalledWith({
      kind: "system",
      name: "agent-system-prompt",
      scope: "repo",
      repoRoot: "/workspace/repo-a",
    });

    tui.stdin.write("x");
    await tui.settle();
    expect(onResetTemplate).toHaveBeenLastCalledWith({
      kind: "system",
      name: "agent-system-prompt",
      scope: "repo",
      repoRoot: "/workspace/repo-a",
    });

    // Switch to Agent B (/workspace/repo-b, user override)
    tui.stdin.write("]");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Source: user");

    tui.stdin.write("E");
    await tui.settle();
    expect(onEditTemplate).toHaveBeenLastCalledWith({
      kind: "system",
      name: "agent-system-prompt",
      scope: "repo",
      repoRoot: "/workspace/repo-b",
    });

    tui.stdin.write("x");
    await tui.settle();
    expect(onResetTemplate).toHaveBeenLastCalledWith({
      kind: "system",
      name: "agent-system-prompt",
      scope: "user",
      repoRoot: undefined,
    });

    // Switch to Agent C (not in a git repo) -> pressing E must NOT edit outer-sidebar-repo
    const editCallsBeforeC = onEditTemplate.mock.calls.length;
    tui.stdin.write("]");
    await tui.settle();
    tui.stdin.write("E");
    await tui.settle();
    expect(onEditTemplate.mock.calls.length).toBe(editCallsBeforeC);
    expect(tui.lastFrame()).toContain("not in a git repository");

    await tui.unmount();
  });

  it("keeps remote agent previews read-only for e/E/x and identifies the remote host", async () => {
    const remoteSession: AgentSession = {
      ...sampleSessions[0]!,
      id: "sess-remote-garcia",
      name: "reader",
      host: "secondary",
      cwd: "/srv/secondary/repo",
      repoRoot: "/srv/secondary/repo",
    };
    const remotePreview: RenderedSystemPromptPreview = {
      ...previews["sess-neon"]!,
      sessionId: "sess-remote-garcia",
      sessionName: "reader",
      repoRoot: "/srv/secondary/repo",
      templateSource: "user",
      templatePath: "/home/meir/.hq2/templates/system/agent-system-prompt.md",
      sections: [
        {
          id: "identity",
          label: "IDENTITY & RULES",
          source: "user",
          content: "secondary marker: remote prompt text.",
        },
      ],
      fullText: "secondary marker: remote prompt text.",
    };

    const onEditTemplate = vi.fn(async () => {});
    const onResetTemplate = vi.fn(async () => {});
    const tui = await renderTui(
      <SettingsModal
        {...settingsProps({
          initialSection: "agent-prompt",
          repoRoot: "/workspace/local-hub-repo",
          teams: [team],
          sessions: [remoteSession],
          loadSystemPromptPreview: vi.fn(async () => remotePreview),
          onEditTemplate,
          onResetTemplate,
        })}
      />,
      { columns: 110, rows: 30 },
    );
    await tui.settle();
    const initialFrame = tui.lastFrame();
    expect(initialFrame).toContain("secondary marker");
    expect(initialFrame).toContain("@secondary");
    expect(initialFrame).toContain("Read-only preview from host secondary");

    for (const key of ["e", "E", "x"]) {
      tui.stdin.write(key);
      await tui.settle();
    }
    expect(onEditTemplate).not.toHaveBeenCalled();
    expect(onResetTemplate).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain('Remote prompt on "secondary" is read-only');

    await tui.unmount();
  });
});

describe("plugin client SDK", () => {
  it("keeps legacy exports and adds shared primitives + live tokens", () => {
    expect(typeof clientSdk.defineClientPlugin).toBe("function");
    expect(typeof clientSdk.PluginPanel).toBe("function");
    expect(typeof clientSdk.PluginBadge).toBe("function");
    for (const k of ["paper", "pane", "elevated", "selection", "border", "ink", "dim", "muted", "working", "warn", "danger"] as const) {
      expect(clientSdk.PLUGIN_TOKENS[k]).toMatch(/^#[0-9a-f]{6}/);
    }
    for (const name of clientSdk.PLUGIN_CLIENT_EXPORTS) {
      expect(clientSdk, name).toHaveProperty(name);
    }
    applyTheme("high-contrast");
    expect(clientSdk.PLUGIN_TOKENS.muted).toBe(THEMES["high-contrast"].muted);
    expect(clientSdk.token("focus")).toBe(T.focus);
    expect(clientSdk.activeThemeName()).toBe("high-contrast");
    applyTheme("obsidian");
    expect(() => {
      (clientSdk.PLUGIN_TOKENS as Record<string, string>).ink = "#ffffff";
    }).toThrow();
  });

  it("renders bundled plugin views with the host React + shared primitives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-sdk-plugin-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      const manifest: Hq2PluginManifest = {
        id: "sdk-probe",
        name: "SDK Probe",
        version: "0.0.1",
        host: "client",
        permissions: [],
        client: "./src/client.tsx",
        contributes: { views: [{ id: "main", title: "Probe" }] },
      } as Hq2PluginManifest;
      writeFileSync(join(dir, "hq2-plugin.json"), JSON.stringify(manifest));
      writeFileSync(
        join(dir, "src", "client.tsx"),
        `import { useState } from "react";
import sdk, { defineClientPlugin, PluginPanel, PluginBadge, PLUGIN_TOKENS } from "@expect2/hq2-plugin/client";
const { Card, KeyHints, SectionLabel } = sdk;
export default defineClientPlugin((ctx) => {
  ctx.registerView("main", ({ snapshot, width }) => {
    const [n] = useState(snapshot.sessions.length);
    return (
      <PluginPanel title="SDK Probe" subtitle="v0.0.1">
        <SectionLabel label="probe status" count={n} />
        <PluginBadge label="all good" tone="working" />
        <Card title="Card from host">
          <text fg={PLUGIN_TOKENS.ink}>card body</text>
        </Card>
        <KeyHints hints={[{ key: "r", label: "refresh" }]} width={width - 4} />
      </PluginPanel>
    );
  });
});
`,
      );
      const out = await bundlePluginDirectory(dir, manifest);
      expect(out.clientOutPath).toBeTruthy();
      const View = await loadPluginViewComponent({
        pluginId: "sdk-probe",
        viewId: "main",
        title: "Probe",
        clientBundlePath: out.clientOutPath,
      });
      expect(View).toBeTruthy();
      const snapshot = { sessions: [{}, {}] } as unknown as DaemonSnapshot;
      const tui = await renderTui(
        <PluginFaultBoundary pluginId="sdk-probe">
          {View ? createElement(View, { snapshot, rpc: async () => undefined as never, width: 60, height: 14 }) : null}
        </PluginFaultBoundary>,
        { columns: 60, rows: 14 },
      );
      const frame = tui.lastFrame();
      expect(frame).toContain("SDK Probe");
      expect(frame).toContain("PROBE STATUS 2");
      expect(frame).toContain("● all good");
      expect(frame).toContain("Card from host");
      expect(frame).toContain("card body");
      expect(frame).toContain("r refresh");
      expect(frame).not.toContain("Plugin view error");
      await tui.unmount();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fault boundary renders a coral rounded card instead of crashing", async () => {
    const Boom = () => {
      throw new Error("kaboom");
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const tui = await renderTui(
      <PluginFaultBoundary pluginId="boom">
        <Boom />
      </PluginFaultBoundary>,
      { columns: 70, rows: 10 },
    );
    spy.mockRestore();
    const frame = tui.lastFrame();
    expect(frame).toContain("Plugin view error · boom");
    expect(frame).toContain("✕ kaboom");
    expect(frame).toContain("╭");
    await tui.unmount();
  });
});
