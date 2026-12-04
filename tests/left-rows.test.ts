import { describe, expect, it } from "vitest";
import type { AgentSession, SessionRuntimeStatus, Team } from "../src/shared/protocol.js";
import { buildLeftRows, computeScrollWindow, type LeftRow } from "../src/tui/shell/left-rows.js";
import { compareSessionsForSidebar } from "../src/tui/tokens.js";

function team(id: string, name: string, createdAt = "2026-11-01T00:00:00Z"): Team {
  return { id, name, task: "", boardChannel: `hq/${name}`, createdAt } as Team;
}

function agent(
  id: string,
  status: SessionRuntimeStatus,
  opts: Partial<AgentSession> = {},
): AgentSession {
  return {
    id,
    name: id,
    host: "local",
    harness: "claude",
    settings: {},
    cwd: `/repo/${id}`,
    tmuxSession: `hq2-${id}`,
    desiredState: "running",
    status,
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-11-01T00:00:00Z",
    lastActivityAt: "2026-11-01T00:00:00Z",
    ...opts,
  } as AgentSession;
}

const ids = (rows: LeftRow[]) => rows.map((r) => r.id);

describe("buildLeftRows", () => {
  const teams = [
    team("t-recent", "recent"),
    team("t-work", "worky"),
    team("t-wait", "waity"),
    team("t-empty", "empty", "2026-10-01T00:00:00Z"),
  ];
  const sessions = [
    agent("r1", "completed", { teamId: "t-recent", lastActivityAt: "2026-11-20T00:00:00Z" }),
    agent("w1", "working", { teamId: "t-work", lastActivityAt: "2026-11-02T00:00:00Z" }),
    agent("q1", "completed", { teamId: "t-wait", lastActivityAt: "2026-11-03T00:00:00Z" }),
    agent("q2", "waiting_for_input", { teamId: "t-wait", lastActivityAt: "2026-11-01T00:00:00Z" }),
    agent("s-old", "completed", { lastActivityAt: "2026-11-01T00:00:00Z" }),
    agent("s-wait", "waiting_for_input", { lastActivityAt: "2026-11-01T00:00:00Z" }),
    agent("s-new", "completed", { lastActivityAt: "2026-11-25T00:00:00Z", model: "opus-x", branch: "feat/zzz" }),
  ];

  it("pulls waiting agents into a top \"Needs you\" group, then orders teams waiting → working → most recent, solos last", () => {
    const rows = buildLeftRows({ teams, sessions, filterQuery: "", moveMode: null });
    expect(ids(rows)).toEqual([
      // "Needs you": oldest waiting first (ties keep snapshot order), each agent exactly once
      "agent:q2",
      "agent:s-wait",
      "team:t-wait",
      "agent:q1",
      "team:t-work",
      "agent:w1",
      "team:t-recent",
      "agent:r1",
      "team:t-empty",
      ...[sessions[4]!, sessions[6]!].sort(compareSessionsForSidebar).map((s) => `agent:${s.id}`),
    ]);
    expect(new Set(ids(rows)).size).toBe(rows.length);

    const needsTeamAgent = rows[0]!;
    expect(needsTeamAgent).toMatchObject({ kind: "agent", group: "needs-you", indented: false });
    // `team` is still set on "Needs you" rows so the UI can show `team/name`.
    expect(needsTeamAgent.kind === "agent" && needsTeamAgent.team?.id).toBe("t-wait");
    const needsSolo = rows[1]!;
    expect(needsSolo).toMatchObject({ kind: "agent", group: "needs-you" });
    expect(needsSolo.kind === "agent" && needsSolo.team).toBeUndefined();

    // Team header rows keep counting members shown in "Needs you".
    const waitTeam = rows.find((r) => r.id === "team:t-wait")!;
    expect(waitTeam).toMatchObject({ kind: "team", memberCount: 2, waitingCount: 1, workingCount: 0 });
    expect(rows.find((r) => r.id === "team:t-work")).toMatchObject({ workingCount: 1 });
    const teamMember = rows.find((r) => r.id === "agent:w1")!;
    expect(teamMember).toMatchObject({ kind: "agent", indented: true, group: "team" });
    const solo = rows.find((r) => r.id === "agent:s-old")!;
    expect(solo).toMatchObject({ kind: "agent", indented: false, group: "solo" });
    expect(solo.kind === "agent" && solo.team).toBeUndefined();
  });

  it("uses an explicit needs-you order (e.g. pending notification auth) and omits the group when empty", () => {
    const rows = buildLeftRows({
      teams,
      sessions,
      filterQuery: "",
      moveMode: null,
      needsYouSessionIds: ["w1", "s-wait"],
    });
    expect(ids(rows).slice(0, 2)).toEqual(["agent:w1", "agent:s-wait"]);
    // q2 is not in the explicit set → stays under its team
    expect(rows.find((r) => r.id === "agent:q2")).toMatchObject({ group: "team", indented: true });
    expect(rows.find((r) => r.id === "team:t-work")).toMatchObject({ memberCount: 1, workingCount: 1 });

    const none = buildLeftRows({ teams, sessions, filterQuery: "", moveMode: null, needsYouSessionIds: [] });
    expect(none.some((r) => r.kind === "agent" && r.group === "needs-you")).toBe(false);
    expect(ids(none)[0]).toBe("team:t-wait");
  });

  it("filters by agent fields and team name; keeps team header when any member matches", () => {
    const byModel = buildLeftRows({ teams, sessions, filterQuery: "OPUS-X", moveMode: null });
    expect(ids(byModel)).toEqual(["agent:s-new"]);

    const byBranch = buildLeftRows({ teams, sessions, filterQuery: "zzz", moveMode: null });
    expect(ids(byBranch)).toEqual(["agent:s-new"]);

    // Team-name match: the waiting member appears (once) in "Needs you", the rest under the header.
    const byTeamName = buildLeftRows({ teams, sessions, filterQuery: "waity", moveMode: null });
    expect(ids(byTeamName)).toEqual(["agent:q2", "team:t-wait", "agent:q1"]);

    const byMember = buildLeftRows({ teams, sessions, filterQuery: "w1", moveMode: null });
    expect(ids(byMember)).toEqual(["team:t-work", "agent:w1"]);
    // memberCount still reflects the full team, not the filtered view.
    expect(byMember[0]).toMatchObject({ memberCount: 1 });
  });

  it("reveals sessions hidden by the filter (Ctrl+] / palette jump target)", () => {
    const hidden = buildLeftRows({ teams, sessions, filterQuery: "zzz", moveMode: null });
    expect(ids(hidden)).not.toContain("agent:s-wait");
    const revealed = buildLeftRows({
      teams,
      sessions,
      filterQuery: "zzz",
      moveMode: null,
      revealSessionIds: new Set(["s-wait", "r1"]),
    });
    expect(ids(revealed)).toEqual(["agent:s-wait", "team:t-recent", "agent:r1", "agent:s-new"]);
  });

  it("shows the moving agent under its target team (or solo)", () => {
    const toTeam = buildLeftRows({
      teams,
      sessions,
      filterQuery: "",
      moveMode: { sessionId: "s-old", originalTeamId: null, targetTeamId: "t-empty" },
    });
    const emptyIdx = ids(toTeam).indexOf("team:t-empty");
    expect(ids(toTeam)[emptyIdx + 1]).toBe("agent:s-old");
    expect(toTeam[emptyIdx + 1]).toMatchObject({ indented: true });

    const toSolo = buildLeftRows({
      teams,
      sessions,
      filterQuery: "",
      moveMode: { sessionId: "w1", originalTeamId: "t-work", targetTeamId: null },
    });
    expect(toSolo.find((r) => r.id === "agent:w1")).toMatchObject({ indented: false });
    expect(toSolo.find((r) => r.id === "team:t-work")).toMatchObject({ memberCount: 0 });

    // A waiting agent being moved is NOT regrouped into "Needs you" (it follows its move target).
    const movingWaiting = buildLeftRows({
      teams,
      sessions,
      filterQuery: "",
      moveMode: { sessionId: "q2", originalTeamId: "t-wait", targetTeamId: "t-work" },
    });
    const workIdx = ids(movingWaiting).indexOf("team:t-work");
    expect(ids(movingWaiting)).toContain("agent:q2");
    expect(movingWaiting.find((r) => r.id === "agent:q2")).toMatchObject({ group: "team", indented: true });
    expect(ids(movingWaiting).slice(workIdx + 1, workIdx + 3)).toContain("agent:q2");
    expect(ids(movingWaiting)[0]).toBe("agent:s-wait");
  });
});

describe("computeScrollWindow", () => {
  it("keeps the selection inside the window", () => {
    expect(computeScrollWindow(5, 4, 10)).toBe(0);
    expect(computeScrollWindow(20, 3, 6)).toBe(0);
    expect(computeScrollWindow(20, 5, 6)).toBe(0);
    expect(computeScrollWindow(20, 6, 6)).toBe(1);
    expect(computeScrollWindow(20, 19, 6)).toBe(14);
  });
});
