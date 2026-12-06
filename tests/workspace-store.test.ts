import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hq2Daemon } from "../src/daemon/index.js";
import { WorkspaceStore } from "../src/daemon/workspace-store.js";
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
    (daemon as unknown as { sendWakeupToSession: (id: string) => Promise<void> }).sendWakeupToSession = async (id) => {
      woken.push(id);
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
});
