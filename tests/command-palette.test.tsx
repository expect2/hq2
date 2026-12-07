import { describe, expect, it, vi } from "vitest";
import type { AgentSession, DaemonSnapshot } from "../src/shared/protocol.js";
import { Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import { type CommandPaletteItem, filterPaletteCommands } from "../src/tui/shell/CommandPalette.js";
import { fuzzyFilter, fuzzyScore } from "../src/tui/shell/fuzzy.js";
import { renderTui } from "./helpers/tui.js";

function agent(id: string, name: string, opts: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    settings: {},
    cwd: `/repo/${name}`,
    tmuxSession: `hq2-${name}`,
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-11-28T10:00:00Z",
    lastActivityAt: "2026-11-28T10:00:00Z",
    ...opts,
  } as AgentSession;
}

function setup(sessions: AgentSession[]) {
  const snapshot = {
    daemonPid: 1,
    hostAlias: "local",
    sessions,
    teams: [],
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [],
    boardConfigured: true,
    boardStatus: "eng-board",
    pluginViews: [],
    plugins: [],
  } as DaemonSnapshot;
  const backend: Hq2TuiBackend = {
    getSnapshot: async () => snapshot,
    subscribe: () => () => {},
    capturePane: async (id) => `PANE_${id}`,
    sendInput: vi.fn(async () => {}),
    createSession: async () => sessions[0]!,
    createTeam: async () => ({ team: undefined as never, sessions: [] }),
    addTeamMember: async () => sessions[0]!,
    stopSession: async () => {},
    startSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    discoverExternalSessions: async () => [],
    importSession: async () => sessions[0]!,
    listTemplates: async () => [],
    listBoardThreads: async () => [],
    readBoardThread: async () => null,
    replyBoardThread: async () => {},
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    invokePluginRpc: async () => ({}),
    attachSession: async () => {},
    openInIde2: async () => {},
  };
  return { snapshot, backend };
}

describe("fuzzy", () => {
  it("matches subsequences case-insensitively and rejects non-matches", () => {
    expect(fuzzyScore("gtb", "Go to Board")).not.toBeNull();
    expect(fuzzyScore("GTB", "go to board")).not.toBeNull();
    expect(fuzzyScore("xyz", "Go to Board")).toBeNull();
    expect(fuzzyScore("", "anything")).toBe(0);
  });

  it("ranks prefix / word-start / contiguous hits above scattered ones", () => {
    const items = ["Toggle verbose transcript", "Go to Board", "Settings: Board", "Board"];
    expect(fuzzyFilter(items, "board", (s) => s)[0]).toBe("Board");
    expect(fuzzyFilter(items, "set", (s) => s)[0]).toBe("Settings: Board");
    expect(fuzzyFilter(items, "", (s) => s)).toEqual(items);
  });

  it("filterPaletteCommands groups by section (teams and agents before actions) and puts the best hit first", () => {
    const run = () => {};
    const cmds: CommandPaletteItem[] = [
      { id: "1", section: "Agents", title: "team/atlas", run },
      { id: "2", section: "Actions", title: "Go to Agents", run },
      { id: "3", section: "Board", title: "#general", run },
    ];
    expect(filterPaletteCommands(cmds, "").map((c) => c.id)).toEqual(["1", "2", "3"]);
    expect(filterPaletteCommands(cmds, "atlas")[0]!.id).toBe("1");
  });
});

describe("command palette", () => {
  it("opens with `:` in keys mode, filters, runs an action, and closes with Esc", async () => {
    const { snapshot, backend } = setup([agent("s-1", "atlas")]);
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />);
    tui.stdin.write(":");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Commands");
    expect(tui.lastFrame()).toContain("Go to Board");
    // shortcut shown right-aligned for actions that have one
    expect(tui.lastFrame()).toMatch(/Go to Board\s+b\s/);

    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Go to Board");

    tui.stdin.write(":");
    await tui.settle();
    tui.stdin.write("go board");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Commands");
    expect(tui.lastFrame()).toContain("Channels");
    await tui.unmount();
  });

  it("Ctrl+O opens the palette even while typing, without touching the draft", async () => {
    const { snapshot, backend } = setup([agent("s-1", "atlas")]);
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />);
    tui.stdin.write("\x1b[C"); // focus composer
    await tui.settle();
    tui.stdin.write("draft:");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Commands"); // `:` while typing is text
    tui.stdin.write("\x0f"); // Ctrl+O
    await tui.settle();
    expect(tui.lastFrame()).toContain("Commands");
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).toContain("draft:");
    await tui.unmount();
  });

  it("jumps to an agent hidden by the `/` filter (reveal) and keeps the filter", async () => {
    const { snapshot, backend } = setup([agent("s-a", "atlas"), agent("s-b", "birch")]);
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />);
    tui.stdin.write("/");
    await tui.settle();
    tui.stdin.write("birch");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("atlas");

    tui.stdin.write(":");
    await tui.settle();
    tui.stdin.write("atlas");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).not.toContain("Commands");
    expect(frame).toContain("atlas");
    expect(frame).toContain("PANE_s-a"); // atlas is selected (its preview is shown)
    expect(frame).toContain("birch"); // filter text kept
    await tui.unmount();
  });
});
