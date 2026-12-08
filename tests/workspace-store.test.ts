import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createConnection } from "node:net";
import { Hq2Client } from "../src/daemon/client.js";
import { formatWakeupPrompt } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { buildSshAttachArgs, resolveRemoteHq2Cli } from "../src/daemon/ssh-host.js";
import { TmuxController } from "../src/daemon/tmux.js";
import { WorkspaceStore } from "../src/daemon/workspace-store.js";
import { NdjsonRpcPeer } from "../src/shared/rpc-stdio.js";
import { getHq2Paths } from "../src/shared/paths.js";
import type { AgentSession, Team } from "../src/shared/protocol.js";
import {
  classifyAgentModel,
  DEFAULT_POINT_PERSON_RANKING,
  groupConversationId,
  resolveConversationPointPerson,
  resolveGroupMemberSessions,
} from "../src/shared/workspace.js";

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "hq2-ws-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: overrides.id ?? "s1",
    name: overrides.name ?? "miles",
    host: "local",
    harness: overrides.harness ?? "claude",
    settings: overrides.settings ?? {},
    cwd: "/repo",
    tmuxSession: `hq2-${overrides.name ?? "miles"}`,
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-06T10:00:00Z",
    lastActivityAt: "2026-12-06T10:00:00Z",
    ...overrides,
  };
}

describe("WorkspaceStore & alternation safety", () => {
  it("persists redesign state strictly in workspace.json without touching legacy state.json", () => {
    const home = tempHome();
    const paths = getHq2Paths(home);
    const legacyState = { version: 1, sessions: [], teams: [], hosts: [] };
    writeFileSync(paths.statePath, JSON.stringify(legacyState), "utf8");

    const store = new WorkspaceStore(home);
    const grp = store.createGroup({
      name: "Release Sync",
      memberTeamIds: ["t1"],
      memberSessionIds: ["s_solo"],
      includesAssistant: true,
    });
    store.setPointPerson(groupConversationId(grp.id), "s_solo");
    store.removeThreadGuest("msg_42", "@hq2/ext-guest");
    store.updatePointPersonRanking({ primaryOrder: "size-first" });

    // Legacy state.json is completely untouched
    expect(JSON.parse(readFileSync(paths.statePath, "utf8"))).toEqual(legacyState);

    // Reloading WorkspaceStore restores every field cleanly
    const reloaded = new WorkspaceStore(home);
    const st = reloaded.getState();
    expect(st.groups).toHaveLength(1);
    expect(st.groups[0]!.name).toBe("Release Sync");
    expect(st.groups[0]!.includesAssistant).toBe(true);
    expect(st.pointPersonByConversation[groupConversationId(grp.id)]).toBe("s_solo");
    expect(st.removedThreadGuests["msg_42"]).toEqual(["ext-guest"]);
    expect(st.pointPersonRanking.primaryOrder).toBe("size-first");
  });

  it("enforces permanent regular team conversations in daemon while allowing group removal", async () => {
    const home = tempHome();
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });

    // Seed a team into daemon state
    const team: Team = {
      id: "team_alpha",
      name: "alpha",
      boardChannel: "hq/alpha",
      createdAt: "2026-12-06T10:00:00Z",
    };
    (daemon as unknown as { state: { teams: Team[] } }).state.teams.push(team);

    expect(() => daemon.removeGroupConversation("team:team_alpha")).toThrow(
      /Regular team conversations cannot be removed/i,
    );
    expect(() => daemon.removeGroupConversation("team_alpha")).toThrow(
      /Regular team conversations cannot be removed/i,
    );
    expect(() => daemon.removeGroupConversation("alpha")).toThrow(
      /Regular team conversations cannot be removed/i,
    );

    const created = (daemon as unknown as { workspaceStore: WorkspaceStore }).workspaceStore.createGroup({
      name: "Incident 42",
      memberSessionIds: ["s1"],
    });
    const removed = daemon.removeGroupConversation(created.id);
    expect(removed).toEqual({ ok: true, removedId: created.id });

    const snap = daemon.getSnapshot();
    expect(snap.workspace?.groups).toHaveLength(0);
    expect(snap.workspace?.removedGroupChannels).toContain(created.boardChannel);
    await daemon.shutdown();
  });

  it("resolves dynamic group members deduplicated across teams, individuals, and optional hq2", () => {
    const t1Member = makeSession({ id: "s1", name: "ella", teamId: "t1" });
    const t1Member2 = makeSession({ id: "s2", name: "miles", teamId: "t1" });
    const solo = makeSession({ id: "s3", name: "nina" });
    const asst = makeSession({ id: "asst", name: "hq2-assistant", kind: "assistant" });

    const group = {
      id: "g1",
      name: "Cross-Team",
      boardChannel: "hq/group-g1",
      memberTeamIds: ["t1"],
      // s1 is ALSO listed directly — must be deduplicated!
      memberSessionIds: ["s1", "s3"],
      includesAssistant: false,
      createdAt: "2026-12-06T10:00:00Z",
    };

    const withoutAsst = resolveGroupMemberSessions(group, [t1Member, t1Member2, solo], asst);
    expect(withoutAsst.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);

    const withAsst = resolveGroupMemberSessions(
      { ...group, includesAssistant: true },
      [t1Member, t1Member2, solo],
      asst,
    );
    expect(withAsst.map((s) => s.id)).toEqual(["s1", "s2", "s3", "asst"]);
  });
});

describe("Point person model classification & configurable ranking", () => {
  it("classifies by actual model (not CLI binary) and treats unknown models as last/not small", () => {
    // Gemini running inside the `claude` CLI harness must classify as Gemini!
    const geminiOnClaudeCli = makeSession({
      id: "s1",
      harness: "claude",
      model: "gemini-3-flash",
      settings: { effort: "low" },
    });
    expect(classifyAgentModel(geminiOnClaudeCli)).toEqual({
      family: "gemini",
      sizeTier: 0,
      effortTier: 0,
      known: true,
    });

    const astra = makeSession({
      id: "s2",
      harness: "codex",
      model: "gpt-6.2-astra",
      settings: { effort: "xhigh" },
    });
    expect(classifyAgentModel(astra)).toEqual({
      family: "astra",
      sizeTier: 2,
      effortTier: 3,
      known: true,
    });

    const unknown = makeSession({
      id: "s3",
      harness: "claude",
      model: "custom-internal-v1",
    });
    expect(classifyAgentModel(unknown)).toEqual({
      family: "other",
      sizeTier: 3,
      effortTier: 5,
      known: false,
    });

    // Review 453 B: "mini" inside "gemini" MUST NOT classify Gemini Pro / Neon as small!
    const geminiPro = makeSession({
      id: "s4",
      harness: "agy",
      model: "gemini-3-pro",
      settings: { effort: "low" },
    });
    expect(classifyAgentModel(geminiPro).sizeTier).toBe(1);
    const geminiNeon = makeSession({
      id: "s5",
      harness: "agy",
      model: "gemini-4-neon",
      settings: { effort: "low" },
    });
    expect(classifyAgentModel(geminiNeon).sizeTier).toBe(2);

    // Review 449: unlisted model with known family prefix MUST be unknown and rank after known Gemini Flash
    const unlistedClaude = makeSession({
      id: "s6",
      harness: "claude",
      model: "claude-undocumented-preview",
      settings: { effort: "low" },
    });
    const knownFlash = makeSession({
      id: "s7",
      harness: "agy",
      model: "gemini-3-flash",
      settings: { effort: "medium" },
    });
    expect(classifyAgentModel(unlistedClaude).known).toBe(false);
    expect(
      resolveConversationPointPerson({
        conversationId: "team:t1",
        participants: [unlistedClaude, knownFlash],
        ranking: DEFAULT_POINT_PERSON_RANKING,
      })?.id,
    ).toBe("s7");

    // Review 453 B: agent with unset effort MUST NOT outrank one with explicit high effort
    const unsetEffort = makeSession({ id: "s8", model: "claude-sonnet-4-6", settings: {} });
    const explicitHigh = makeSession({
      id: "s9",
      model: "claude-sonnet-4-6",
      settings: { effort: "high" },
    });
    expect(
      resolveConversationPointPerson({
        conversationId: "team:t1",
        participants: [unsetEffort, explicitHigh],
        ranking: DEFAULT_POINT_PERSON_RANKING,
      })?.id,
    ).toBe("s9");

    // Review 449: 3-criteria order can put thinking effort first!
    const claudeHigh = makeSession({
      id: "s10",
      model: "claude-haiku-4-5",
      settings: { effort: "high" },
    });
    const astraLow = makeSession({
      id: "s11",
      model: "gpt-6.2-astra",
      settings: { effort: "low" },
    });
    expect(
      resolveConversationPointPerson({
        conversationId: "team:t1",
        participants: [claudeHigh, astraLow],
        ranking: {
          ...DEFAULT_POINT_PERSON_RANKING,
          criteriaOrder: ["effort", "size", "family"],
        },
      })?.id,
    ).toBe("s11");
  });

  it("ranks family-first by default (Claude > Gemini > Astra, then size, then thinking) and supports size-first config", () => {
    const claudeOpusHigh = makeSession({
      id: "claude-opus",
      name: "fable",
      model: "claude-opus-4-6",
      settings: { effort: "high" },
    });
    const claudeHaikuLow = makeSession({
      id: "claude-haiku",
      name: "ella",
      model: "claude-haiku-4-5",
      settings: { effort: "low" },
    });
    const geminiFlashLow = makeSession({
      id: "gemini-flash",
      name: "neon",
      model: "gemini-3-flash",
      settings: { effort: "low" },
    });
    const astraMiniLow = makeSession({
      id: "astra-mini",
      name: "astra",
      model: "gpt-5-mini",
      settings: { effort: "low" },
    });
    const unknownAgent = makeSession({
      id: "unknown",
      name: "mystery",
      model: "proprietary-model",
    });

    // Family-first: Claude Opus (large/high) still beats Gemini Flash (small/low)
    const familyFirstPick = resolveConversationPointPerson({
      conversationId: "team:t1",
      participants: [unknownAgent, astraMiniLow, geminiFlashLow, claudeOpusHigh],
      ranking: DEFAULT_POINT_PERSON_RANKING,
    });
    expect(familyFirstPick?.id).toBe("claude-opus");

    // Within Claude family: smaller + lower effort wins
    const withinClaude = resolveConversationPointPerson({
      conversationId: "team:t1",
      participants: [claudeOpusHigh, claudeHaikuLow, geminiFlashLow],
      ranking: DEFAULT_POINT_PERSON_RANKING,
    });
    expect(withinClaude?.id).toBe("claude-haiku");

    // Size-first config: Gemini Flash (small/low) beats Claude Opus (large/high)
    const sizeFirstPick = resolveConversationPointPerson({
      conversationId: "team:t1",
      participants: [unknownAgent, claudeOpusHigh, geminiFlashLow],
      ranking: { ...DEFAULT_POINT_PERSON_RANKING, primaryOrder: "size-first" },
    });
    expect(sizeFirstPick?.id).toBe("gemini-flash");

    // Unknown model never wins over a known model
    const vsUnknown = resolveConversationPointPerson({
      conversationId: "team:t1",
      participants: [unknownAgent, astraMiniLow],
      ranking: DEFAULT_POINT_PERSON_RANKING,
    });
    expect(vsUnknown?.id).toBe("astra-mini");
  });

  it("restricts point person strictly to current participants (ignoring stale or non-member overrides)", () => {
    const ella = makeSession({ id: "s1", name: "ella", model: "claude-sonnet-4-6" });
    const neon = makeSession({ id: "s2", name: "neon", model: "gemini-3-pro" });
    const outsider = makeSession({ id: "s_out", name: "hq2-assistant", kind: "assistant" });

    // Override pointing to non-member (e.g. hq2 not in this conversation) MUST be ignored
    const picked = resolveConversationPointPerson({
      conversationId: "team:t1",
      participants: [ella, neon],
      overrideSessionId: outsider.id,
      ranking: DEFAULT_POINT_PERSON_RANKING,
    });
    expect(picked?.id).toBe("s1");

    // Override pointing to a real participant IS respected
    const manual = resolveConversationPointPerson({
      conversationId: "team:t1",
      participants: [ella, neon],
      overrideSessionId: neon.id,
      ranking: DEFAULT_POINT_PERSON_RANKING,
    });
    expect(manual?.id).toBe("s2");
  });

  it("preserves corrupt workspace.json backup, disables global hooks in preview/non-default home, and protects permissions from text-only input", async () => {
    const home = tempHome();
    const paths = getHq2Paths(home);
    writeFileSync(paths.workspacePath, "{corrupt json!!!", "utf8");

    const store = new WorkspaceStore(home);
    expect(store.loadWarning).toContain("corrupt");

    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
    });
    // Non-default HQ2_HOME MUST enable previewMode and disable global hook writes (reviews 453, 465, 466)
    expect(daemon.getSnapshot().previewMode).toBe(true);
    expect((daemon as unknown as { installGlobalHooks: boolean }).installGlobalHooks).toBe(false);

    // Local post validation: removed group and vanished standalone session are rejected BEFORE saving (reviews 457, 458)
    const grp = daemon.workspaceStore.createGroup({ name: "Temp", memberSessionIds: ["s_missing"] });
    daemon.removeGroupConversation(grp.id);
    await expect(
      daemon.sendLocalConversationPost({ conversationId: groupConversationId(grp.id), text: "late msg" }),
    ).rejects.toThrow(/group removed/i);
    expect(daemon.workspaceStore.getLocalMessages(groupConversationId(grp.id))).toHaveLength(0);

    await expect(
      daemon.sendLocalConversationPost({ conversationId: "standalone:s_vanished", text: "hello" }),
    ).rejects.toThrow(/no longer exists/i);
    expect(daemon.workspaceStore.getLocalMessages("standalone:s_vanished")).toHaveLength(0);

    // Text-only composer input ("y") MUST NOT settle a pending permission (reviews 457, 458)!
    const solo = makeSession({ id: "s_perm", name: "ella", status: "waiting_for_input", runtimeMode: "protocol" });
    (daemon as unknown as { state: { sessions: AgentSession[] } }).state.sessions.push(solo);
    let settled = false;
    (daemon.protocolManager as unknown as { hasPendingPermission: () => boolean }).hasPendingPermission = () => true;
    (daemon.protocolManager as unknown as { respondInteraction: () => boolean }).respondInteraction = () => {
      settled = true;
      return true;
    };
    (daemon.protocolManager as unknown as { sendMessage: () => Promise<void> }).sendMessage = async () => {};
    await daemon.sendInputToSession("s_perm", "y", { literal: true, enter: true, textOnly: true });
    expect(settled).toBe(false);

    // Local threads support hq2 board read / reply directly and stay local (reviews 462, 463)
    const liveSolo = makeSession({ id: "s_live", name: "miles", status: "completed", runtimeMode: "protocol" });
    (daemon as unknown as { state: { sessions: AgentSession[] } }).state.sessions.push(liveSolo);
    const woken: string[] = [];
    (daemon as unknown as { sendWakeupToSession: (id: string) => Promise<{ delivered: boolean; queued: boolean }> }).sendWakeupToSession = async (id) => {
      woken.push(id);
      return { delivered: true, queued: false };
    };
    const posted = await daemon.sendLocalConversationPost({
      conversationId: "standalone:s_live",
      text: "Check status",
    });
    expect(posted.message.id).toMatch(/^local_/);
    expect(woken).toEqual(["s_live"]);

    await daemon.replyBoardThread(posted.message.id, "All green!", { asProfile: "miles" });
    const readBack = await daemon.readBoardThread(posted.message.id);
    expect(readBack?.root.text).toBe("Check status");
    expect(readBack?.replies).toHaveLength(1);
    expect(readBack?.replies[0]!.text).toBe("All green!");

    await daemon.shutdown();
  });

  it("persists settled decisions across restarts", () => {
    const home = tempHome();
    const store = new WorkspaceStore(home);
    expect(store.isDecisionSettled("th_dec_1")).toBe(false);
    store.markDecisionSettled("th_dec_1");
    expect(store.isDecisionSettled("th_dec_1")).toBe(true);

    const reloaded = new WorkspaceStore(home);
    expect(reloaded.isDecisionSettled("th_dec_1")).toBe(true);
    expect(reloaded.getSnapshotState().settledDecisionIds).toContain("th_dec_1");
  });

  it("enforces preview CLI/daemon greeting, rejects HQ2_SOCKET vs HQ2_HOME mismatch, and binds preview CLI commands (reviews 472, 474)", async () => {
    // 1. HQ2_SOCKET vs HQ2_HOME mismatch MUST fail loud
    const origHome = process.env.HQ2_HOME;
    const origSocket = process.env.HQ2_SOCKET;
    const origPreview = process.env.HQ2_PREVIEW;
    try {
      process.env.HQ2_HOME = "/tmp/hq2-home-a";
      process.env.HQ2_SOCKET = "/tmp/hq2-home-b/hq2d.sock";
      expect(() => new Hq2Client()).toThrow(/mismatch/i);
    } finally {
      if (origHome === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = origHome;
      if (origSocket === undefined) delete process.env.HQ2_SOCKET;
      else process.env.HQ2_SOCKET = origSocket;
      if (origPreview === undefined) delete process.env.HQ2_PREVIEW;
      else process.env.HQ2_PREVIEW = origPreview;
    }

    // 2. Preview daemon rejects un-greeted legacy peer and accepts greeted preview Hq2Client
    const home = tempHome();
    const sockPath = getHq2Paths(home).socketPath;
    process.env.HQ2_PREVIEW = "1";
    let daemon: Hq2Daemon | null = null;
    try {
      daemon = new Hq2Daemon({
        hq2Home: home,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });
      await daemon.start({ listenSocket: true });
      // Raw peer without `client.hello` simulates legacy `5d37857` CLI hitting a preview daemon
      const rawSock = await new Promise<ReturnType<typeof createConnection>>((resolve, reject) => {
        const s = createConnection(sockPath, () => resolve(s));
        s.once("error", reject);
      });
      const legacyPeer = new NdjsonRpcPeer(rawSock, rawSock, { role: "client" });
      await legacyPeer.waitForHandshake(3_000);
      await expect(legacyPeer.call("snapshot", {})).rejects.toThrow(/version mismatch/i);
      rawSock.destroy();

      // Current redesigned Hq2Client greets automatically and succeeds
      const client = new Hq2Client({ hq2Home: home, autoStart: false });
      try {
        const snap = await client.snapshot();
        expect(snap.previewMode).toBe(true);
      } finally {
        client.close();
      }
    } finally {
      if (origPreview === undefined) delete process.env.HQ2_PREVIEW;
      else process.env.HQ2_PREVIEW = origPreview;
      await daemon?.shutdown();
    }

    // 3. TmuxController & formatWakeupPrompt embed bound preview CLI command instead of bare `hq2`
    const tmuxHome = tempHome();
    const boundCli = 'HQ2_HOME="/tmp/p" HQ2_PREVIEW=1 "/abs/hq2"';
    const tmux = new TmuxController({ hq2Home: tmuxHome, hq2CliCommand: boundCli });
    const confPath = tmux.ensureConfig();
    const conf = readFileSync(confPath, "utf8");
    expect(conf).toContain('/abs/hq2');
    expect(conf).toContain("internal next-waiting");

    const prompt = formatWakeupPrompt(
      {
        id: "w_1",
        channel: "hq/alpha",
        threadId: "th_1",
        reason: "mention",
        summary: "ping",
        receivedAt: "2026-12-06T10:00:00Z",
      },
      undefined,
      boundCli,
    );
    expect(prompt).toContain(`${boundCli} board reply th_1`);
    expect(prompt).toContain(`${boundCli} board read th_1`);
  });

  it("opens only a still-waiting live native pane for an Activity handoff", async () => {
    let paneAlive = true;
    let paneDead = false;
    const tmux = {
      hasSession: async () => paneAlive,
      listSessions: async () => paneAlive ? [{ name: "hq2-miles", paneDead }] : [],
    } as unknown as TmuxController;
    const daemon = new Hq2Daemon({ hq2Home: tempHome(), tmux, enableBoardPolling: false, enablePlugins: false });
    const session = makeSession({ runtimeMode: "interactive", status: "waiting_for_input" });
    daemon["state"].sessions.push(session);
    const options = { allowInterrupt: false, nativePromptOnly: true };
    try {
      expect((await daemon.prepareAttachSession(session.id, options)).tmuxSession).toBe(session.tmuxSession);
      session.status = "completed";
      await expect(daemon.prepareAttachSession(session.id, options)).rejects.toThrow(/no longer waiting/i);
      session.status = "waiting_for_input";
      paneAlive = false;
      await expect(daemon.prepareAttachSession(session.id, options)).rejects.toThrow(/no longer waiting/i);
      paneAlive = true;
      paneDead = true;
      await expect(daemon.prepareAttachSession(session.id, options)).rejects.toThrow(/no longer waiting/i);
      paneDead = false;
      session.runtimeMode = "protocol";
      await expect(daemon.prepareAttachSession(session.id, options)).rejects.toThrow(/no longer waiting/i);
    } finally {
      await daemon.shutdown();
    }
  });

  it("keeps the remote host on a native prompt handoff so the CLI attaches to the right machine", async () => {
    const daemon = new Hq2Daemon({
      hq2Home: tempHome(),
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
    });
    const session = makeSession({ id: "remote-agent", host: "local", runtimeMode: "interactive", status: "waiting_for_input" });
    daemon["remoteSnapshots"].set("studio", { ...daemon.getSnapshot(), sessions: [session] });
    const calls: unknown[] = [];
    const proxy = {
      call: async (method: string, params: unknown) => {
        calls.push([method, params]);
        return { session, host: "local", tmuxSession: session.tmuxSession };
      },
      dispose: () => {},
    };
    daemon["remoteProxies"].set("studio", proxy as unknown as import("../src/daemon/ssh-host.js").RemoteHostProxy);
    try {
      const prepared = await daemon.prepareAttachSession(session.id, { allowInterrupt: false, nativePromptOnly: true });
      expect(calls).toEqual([["session.prepareNativePrompt", { target: session.id }]]);
      expect(buildSshAttachArgs({ alias: "studio", target: "remote", addedAt: "" }, session.id, {
        nativePromptOnly: true, previewMode: false,
      }).at(-1)).toContain("attach-native-prompt");
      expect(prepared.session.host).toBe("studio");
      expect(prepared.host).toBe("studio");
    } finally {
      await daemon.shutdown();
    }
  });

  it("builds local conversation receipts from actual delivery results and forwards remote sessions over RemoteHostProxy (reviews 479 #1, 480 #1)", async () => {
    const home = tempHome();
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      const remoteParker = makeSession({
        id: "s_parker",
        name: "parker",
        host: "mini",
        status: "working",
        desiredState: "running",
      });
      // Inject remote snapshot containing Parker on "mini"
      (daemon as unknown as {
        remoteSnapshots: Map<string, { sessions: AgentSession[]; teams: Team[]; hosts: unknown[]; harnesses: unknown[] }>;
      }).remoteSnapshots.set("mini", {
        sessions: [remoteParker],
        teams: [],
        hosts: [],
        harnesses: [],
      });

      // Case 1: Remote proxy is NOT connected -> MUST NOT emit a false "queued" receipt!
      const noProxy = await daemon.sendLocalConversationPost({
        conversationId: "standalone:s_parker",
        text: "Hello Parker while offline",
      });
      expect(noProxy.deliveredSessionIds).toEqual([]);
      expect(noProxy.queuedSessionIds).toEqual([]);

      // Case 2: Remote proxy IS connected -> forwards `session.wakeup` with `mirrorLocalRoot` and returns real queued receipt!
      const remoteCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      (daemon as unknown as {
        remoteProxies: Map<string, { state: { status: string }; call: (m: string, p: Record<string, unknown>) => Promise<unknown>; dispose: () => void }>;
      }).remoteProxies.set("mini", {
        state: { status: "connected" },
        call: async (method, params) => {
          remoteCalls.push({ method, params });
          return { delivered: false, queued: true };
        },
        dispose: () => {},
      });
      const withProxy = await daemon.sendLocalConversationPost({
        conversationId: "standalone:s_parker",
        text: "Hello Parker while busy",
      });
      expect(withProxy.queuedSessionIds).toEqual(["s_parker"]);
      expect(remoteCalls).toHaveLength(1);
      expect(remoteCalls[0]!.method).toBe("session.wakeup");
      expect(remoteCalls[0]!.params.sessionId).toBe("s_parker");
      expect(remoteCalls[0]!.params.mirrorLocalRoot).toBeTruthy();

      // Case 3: Follow-up reply mirrors BOTH root and follow-up messages to remote host (review 484 #1)
      await daemon.sendLocalConversationPost({
        conversationId: "standalone:s_parker",
        threadId: withProxy.message.id,
        text: "Please include the Friday run",
      });
      const followupMirror = remoteCalls[1]!.params.mirrorLocalRoot as {
        messages?: Array<{ text: string }>;
      };
      expect(followupMirror.messages?.map((m) => m.text)).toContain("Please include the Friday run");

      // Case 4: Reconcile missed replies on reconnect & honor removed-group tombstones (review 484 #1 & #2)
      const grp = daemon.workspaceStore.createGroup({ name: "CrossHost", memberSessionIds: ["s_parker"] });
      const removedChannel = grp.boardChannel;
      daemon.removeGroupConversation(grp.id);
      const purgedChannels: string[][] = [];
      (daemon as unknown as {
        remoteProxies: Map<string, { state: { status: string }; call: (m: string, p: Record<string, unknown>) => Promise<unknown>; dispose: () => void }>;
      }).remoteProxies.set("mini", {
        state: { status: "connected" },
        call: async (method, params) => {
          if (method === "workspace.purgeRemovedChannels") {
            purgedChannels.push(params.channels as string[]);
            return { purgedWakeups: 1 };
          }
          if (method === "workspace.getAllLocalConversations") {
            return {
              "standalone:s_parker": {
                conversationId: "standalone:s_parker",
                updatedAt: "2026-12-06T12:00:00Z",
                messages: [
                  {
                    id: "local_offline_reply",
                    channel: "standalone:s_parker",
                    threadId: withProxy.message.id,
                    text: "Offline reply recovered on reconnect",
                    createdAt: "2026-12-06T12:00:00Z",
                    by: { profile: "parker", name: "parker" },
                    localOnly: true,
                  },
                ],
              },
              [`group:${grp.id}`]: {
                conversationId: `group:${grp.id}`,
                updatedAt: "2026-12-06T12:01:00Z",
                messages: [
                  {
                    id: "local_removed_reply",
                    channel: removedChannel,
                    text: "Should be dropped by tombstone",
                    createdAt: "2026-12-06T12:01:00Z",
                    by: { profile: "parker", name: "parker" },
                    localOnly: true,
                  },
                ],
              },
            };
          }
          return { ok: true };
        },
        dispose: () => {},
      });
      await daemon.reconcileRemoteHost("mini");
      // Tombstones pushed to remote; offline standalone reply recovered; removed-group reply dropped!
      expect(purgedChannels.flat()).toContain(removedChannel);
      expect(
        daemon.workspaceStore.getLocalMessages("standalone:s_parker").some((m) => m.id === "local_offline_reply"),
      ).toBe(true);
      expect(daemon.workspaceStore.getLocalMessages(`group:${grp.id}`)).toHaveLength(0);
    } finally {
      await daemon.shutdown();
    }

    // Case 5: Preview mode blocks live SSH remote commands (including addHost before save/bootstrap!) unless an isolated remotePreviewCommand is configured (reviews 484 #4, 492 #1, 493)
    const liveHost = {
      alias: "builder",
      target: "meir@builder.tailnet",
      addedAt: "2026-12-06T10:00:00Z",
    };
    expect(() => resolveRemoteHq2Cli(liveHost, true)).toThrow(/preview mode blocks ssh/i);
    expect(() => buildSshAttachArgs(liveHost, "s_parker", { previewMode: true })).toThrow(
      /preview mode blocks ssh/i,
    );
    const previewDaemon = new Hq2Daemon({
      hq2Home: tempHome(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      await expect(previewDaemon.addHost(liveHost)).rejects.toThrow(/preview mode blocks ssh/i);
      // Host MUST NOT have been saved or left in "connecting" state!
      expect(previewDaemon.getSnapshot().hosts.some((h) => h.alias === "builder")).toBe(false);
    } finally {
      await previewDaemon.shutdown();
    }
    const previewHost = {
      ...liveHost,
      remotePreviewCommand: "HQ2_HOME=/tmp/p HQ2_PREVIEW=1 /opt/hq2-preview/bin/hq2",
    };
    expect(buildSshAttachArgs(previewHost, "s_parker", { previewMode: true }).at(-1)).toContain(
      "/opt/hq2-preview/bin/hq2 attach s_parker",
    );

    // Case 6: Large model with "fast" suffix is NOT misclassified as small (review 483 #3)
    const opusFast = classifyAgentModel(
      makeSession({ id: "s_fast", model: "claude-opus-4-6-fast" }),
    );
    expect(opusFast.sizeTier).toBe(2);
  });
});
