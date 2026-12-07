import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { AgentSession, Team } from "../src/shared/protocol.js";
import { DEFAULT_POINT_PERSON_RANKING } from "../src/shared/workspace.js";

const createdAt = new Date(0).toISOString();
const teams: Team[] = ["alpha", "beta"].map(name => ({
  id: name, name, boardChannel: "hq/" + name, createdAt,
}));
const temporaryHomes: string[] = [];

afterEach(() => {
  for (const home of temporaryHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function agent(teamId: string, name: string): AgentSession {
  const id = teamId + "-" + name;
  return {
    id, teamId, name, boardProfile: id, host: "local", harness: "claude", settings: {},
    cwd: tmpdir(), tmuxSession: "tmux-" + id, desiredState: "running", status: "completed",
    attachedClients: 1, queuedWakeups: [], restartCountWindow: [], createdAt, lastActivityAt: createdAt,
  };
}

function fixture(sessions: AgentSession[] = []) {
  const home = mkdtempSync(join(tmpdir(), "hq2-callsigns-"));
  temporaryHomes.push(home);
  writeFileSync(join(home, "state.json"), JSON.stringify({ version: 1, sessions, teams, hosts: [] }));
  const daemon = new Hq2Daemon({
    hq2Home: home, enableBoardPolling: false, enablePlugins: false, installGlobalHooks: false,
    spawnProtocolProcess: () => { throw new Error("Fixture has no harness"); },
  });
  return { daemon, home };
}

describe("callsign allocation and recipient identity", () => {
  it.each(["alpha", "beta"])("refuses an ambiguous direct send with %s first in a restored roster", async first => {
    const second = first === "alpha" ? "beta" : "alpha";
    const { daemon } = fixture([agent(first, "monk"), agent(second, "monk"), agent("beta", "ella")]);
    const send = (target: string, senderSessionId?: string) =>
      daemon.agentSend({ target, senderSessionId, message: "receipt", mirrorToBoard: false });
    await expect(send("monk")).rejects.toThrow(/ambiguous.*alpha-monk.*beta-monk/i);
    expect(daemon.getSnapshot().sessions.every(s => s.queuedWakeups.length === 0)).toBe(true);

    expect((await send("beta/monk")).recipientId).toBe("beta-monk");
    expect((await send("@hq2/alpha-monk")).recipientId).toBe("alpha-monk");
    expect((await send("monk", "beta-ella")).recipientId).toBe("beta-monk");
  });

  it.each([{ handle: "operator" }, { profile: "third-agent" }])("disambiguates Board mentions for %o", by => {
    const sessions = teams.map(team => agent(team.id, "monk"));
    const group = {
      id: "g", name: "Joint", boardChannel: "hq-group/g", memberSessionIds: [], memberTeamIds: ["alpha", "beta"], createdAt,
    };
    const onAmbiguousMention = vi.fn();
    const workspace = {
      groups: [group], removedGroupChannels: [], removedThreadGuests: {}, pointPersonByConversation: {},
      pointPersonRanking: DEFAULT_POINT_PERSON_RANKING, onAmbiguousMention,
    };
    function recipients(channel: string, text: string) {
      return new BoardRouter().evaluateWakeups(
        [{ id: "post", channel, text, by, createdAt }], sessions, teams, 1, workspace,
      ).map(w => w.sessionId);
    }
    expect(recipients("hq/beta", "@monk please confirm")).toEqual(["beta-monk"]);
    expect(recipients(group.boardChannel, "@hq2/beta-monk please confirm")).toEqual(["beta-monk"]);
    expect(recipients(group.boardChannel, "@monk please confirm")).toEqual([]);
    expect(onAmbiguousMention).toHaveBeenCalledWith(expect.stringMatching(/alpha-monk.*beta-monk/));
    expect(recipients(group.boardChannel, "@all please confirm")).toEqual(["alpha-monk", "beta-monk"]);
  });

  it("stores no message when a local group has two matching members", async () => {
    const { daemon } = fixture(teams.map(team => agent(team.id, "monk")));
    const group = daemon.workspaceStore.createGroup({ name: "Joint", memberTeamIds: teams.map(team => team.id) });
    const conversationId = "group:" + group.id;
    await expect(daemon.sendLocalConversationPost({ conversationId, text: "@monk please confirm" })).rejects.toThrow(/alpha-monk.*beta-monk/);
    expect(daemon.workspaceStore.getLocalMessages(conversationId)).toEqual([]);
    expect(daemon.getSnapshot().sessions.every(s => s.queuedWakeups.length === 0)).toBe(true);
  });

  it("refuses to guess the author of feedback on a legacy group artifact", async () => {
    const { daemon } = fixture(teams.map(team => agent(team.id, "monk")));
    const group = daemon.workspaceStore.createGroup({ name: "Joint", memberTeamIds: teams.map(team => team.id) });
    const { artifact } = daemon.artifactStore.publish({
      title: "Plan", summary: "Plan for review", author: "monk", conversationId: "group:" + group.id,
      channel: group.boardChannel, texts: [{ name: "plan.md", content: "First step" }],
    });
    const result = await daemon.sendArtifactReviewBatch({
      artifactRef: artifact.ref, revisionNumber: 1, author: "you", notes: [{ text: "Please revise the first step." }],
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ambiguous.*alpha-monk.*beta-monk/i);
    expect(result.annotations).toEqual([]);
    expect(daemon.getSnapshot().sessions.every(s => s.queuedWakeups.length === 0)).toBe(true);
  });

  it("reserves generated names across concurrent starts and refuses normalized duplicates", async () => {
    const { daemon, home } = fixture();
    const params = { harness: "claude", cwd: home } as const;
    const pair = await Promise.all([daemon.createSession(params), daemon.createSession(params)]);
    expect(new Set(pair.map(s => s.name)).size).toBe(2);
    await expect(daemon.createSession({ ...params, name: pair[0]!.name.toUpperCase() })).rejects.toThrow(/already in use/);
  });

  it("keeps stopped names reserved and rejects duplicate team slots before the team is stored", async () => {
    const stopped = { ...agent("alpha", "monk"), desiredState: "stopped", status: "stopped" } as const;
    const { daemon, home } = fixture([stopped]);
    await expect(daemon.createSession({ name: "Monk", cwd: home, harness: "claude" })).rejects.toThrow(/already in use/);
    const slot = { name: "Miles", harness: "claude" } as const;
    await expect(daemon.createTeam({ name: "new", cwd: home, slots: [slot, { ...slot, name: "miles" }] })).rejects.toThrow(/already in use/);
    expect(daemon.getSnapshot().teams.map(t => t.id)).toEqual(["alpha", "beta"]);
  });
});
