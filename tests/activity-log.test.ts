import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import {
  formatActivityLogReport,
  generateActivityLogReport,
  summarizeActivityEvents,
} from "../src/shared/activity-log-report.js";
import { readAnalyticsEvents, recordAnalyticsEvent, sanitizeAnalyticsEvent } from "../src/shared/analytics.js";
import { getHq2Paths } from "../src/shared/paths.js";
import type { DaemonEvent, DaemonSnapshot } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";
import {
  activityLogEventToAnalytics,
  activityLogKey,
  createActivityLogTracker,
  newActivityLogClientId,
  type ActivityLogItem,
} from "../src/tui/redesign/activity-log.js";

const OPEN = Date.parse("2026-12-15T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function permission(sessionId = "sess-1", interactionId = "int-1", createdMs = OPEN + 1_000): ActivityLogItem {
  return {
    id: `interaction:${sessionId}:${interactionId}`,
    group: "awaiting",
    kind: "permission",
    createdAt: iso(createdMs),
    sessionId,
    target: { kind: "session", sessionId, returnTo: { kind: "team", teamId: "team-1" } },
  };
}

function mention(threadId: string, updatedMs: number): ActivityLogItem {
  return {
    id: `board:${threadId}:${iso(updatedMs)}`,
    group: "for_you",
    kind: "mention",
    createdAt: iso(updatedMs),
    threadId,
    target: { kind: "team", teamId: "team-1" },
  };
}

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "hq2-activity-log-"));
  temps.push(dir);
  return dir;
}

describe("activity log tracker", () => {
  it("reports rows already there on the first computation as present_at_open", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN });
    const evs = t.update([permission("s", "i", OPEN - 60_000)], OPEN + 10);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ stage: "present_at_open", group: "awaiting", itemKind: "permission", ageMs: 60_010 });
    expect(evs[0]).toMatchObject({ sessionId: "s", teamId: "team-1" });
  });

  it("reports a new row as appeared, and a late-loaded row that predates the TUI as present_at_open", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN });
    expect(t.update([], OPEN)).toEqual([]);
    const evs = t.update([permission("s", "new", OPEN + 5_000), mention("th-old", OPEN - 3_600_000)], OPEN + 6_000);
    expect(evs.map((e) => [e.itemKind, e.stage])).toEqual([
      ["permission", "appeared"],
      ["mention", "present_at_open"],
    ]);
  });

  it("emits nothing when the set does not change", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN });
    t.update([permission()], OPEN);
    expect(t.update([permission()], OPEN + 1_000)).toEqual([]);
    expect(t.update([permission()], OPEN + 2_000)).toEqual([]);
    expect(t.nextFlushAt()).toBeNull();
    expect(t.flush(OPEN + 60_000)).toEqual([]);
  });

  it("reports a row the human answered here as cleared by you, after the grace period", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN, graceMs: 5_000 });
    t.update([], OPEN);
    t.update([permission("s", "i", OPEN + 1_000)], OPEN + 2_000);
    expect(t.update([], OPEN + 32_000)).toEqual([]); // still inside the grace period
    t.markClearedByYou(["interaction:s:i"], OPEN + 33_000); // the respond call resolves after the snapshot
    expect(t.nextFlushAt()).toBe(OPEN + 37_000);
    expect(t.flush(OPEN + 36_999)).toEqual([]);
    const evs = t.flush(OPEN + 37_000);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({
      stage: "cleared",
      clearedBy: "you",
      visibleMs: 30_000,
      ageMs: 31_000,
      atMs: OPEN + 32_000,
    });
    expect(t.nextFlushAt()).toBeNull();
  });

  it("reports a row that left without action here as cleared elsewhere", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN, graceMs: 5_000 });
    t.update([permission()], OPEN);
    t.markClearedByYou(["interaction:other:i"], OPEN + 1_000); // a different request
    t.update([], OPEN + 10_000);
    const evs = t.flush(OPEN + 20_000);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ stage: "cleared", clearedBy: "elsewhere", visibleMs: 10_000 });
  });

  it("counts reading a NEW FOR YOU thread as cleared by you", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN, graceMs: 1_000 });
    const row: ActivityLogItem = {
      id: "new:th-9",
      group: "for_you",
      kind: "new_replies",
      createdAt: iso(OPEN),
      threadId: "th-9",
      target: { kind: "activity" },
    };
    t.update([row], OPEN);
    t.markClearedByYou(["thread:th-9"], OPEN + 5_000);
    t.update([], OPEN + 5_100);
    expect(t.flush(OPEN + 7_000)[0]).toMatchObject({ itemKind: "new_replies", clearedBy: "you", threadId: "th-9" });
  });

  it("does not log a row that flaps out and back inside the grace period", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN, graceMs: 5_000 });
    t.update([permission()], OPEN);
    expect(t.update([], OPEN + 1_000)).toEqual([]);
    expect(t.update([permission()], OPEN + 2_000)).toEqual([]);
    expect(t.flush(OPEN + 60_000)).toEqual([]);
    expect(t.nextFlushAt()).toBeNull();
  });

  it("treats a Board row whose id re-keys on update as the same row (normalised by thread)", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN, graceMs: 1_000 });
    t.update([], OPEN);
    const first = t.update([mention("th-1", OPEN + 1_000)], OPEN + 1_000);
    expect(first.map((e) => e.stage)).toEqual(["appeared"]);
    // A new reply bumps updatedAt, so the id changes: no clear, no new appearance.
    expect(t.update([mention("th-1", OPEN + 9_000)], OPEN + 9_000)).toEqual([]);
    expect(t.flush(OPEN + 20_000)).toEqual([]);
    expect(activityLogKey(mention("th-1", OPEN))).toBe("for_you|mention|board:th-1");
    // When it does leave, visible time runs from its first appearance and age from its first timestamp.
    t.update([], OPEN + 21_000);
    expect(t.flush(OPEN + 23_000)[0]).toMatchObject({ stage: "cleared", visibleMs: 20_000, ageMs: 20_000 });
  });

  it("logs a row that comes back after it cleared as appeared again (never present_at_open)", () => {
    const t = createActivityLogTracker({ openedAtMs: OPEN, graceMs: 1_000 });
    t.update([permission("s", "i", OPEN - 10_000)], OPEN);
    t.update([], OPEN + 1_000);
    expect(t.flush(OPEN + 3_000).map((e) => e.stage)).toEqual(["cleared"]);
    expect(t.update([permission("s", "i", OPEN - 10_000)], OPEN + 4_000).map((e) => e.stage)).toEqual(["appeared"]);
  });

  it("maps events to privacy-safe analytics input with only ids, kinds and timings", () => {
    const home = tempHome();
    const clientId = newActivityLogClientId();
    expect(clientId).toMatch(/^c_[0-9a-f]{12}$/);
    const t = createActivityLogTracker({ openedAtMs: OPEN });
    const [ev] = t.update([permission("sess-secret", "int-secret")], OPEN + 2_000);
    const input = activityLogEventToAnalytics(ev!, clientId);
    const stored = sanitizeAnalyticsEvent({ ...input, src: "tui", ui: "redesign" }, home);
    expect(stored).toMatchObject({
      type: "activity.item",
      stage: "present_at_open",
      group: "awaiting",
      itemKind: "permission",
      anonClientId: clientId,
      ageMs: 1_000,
    });
    expect(stored?.anonSessionId).toMatch(/^s_[0-9a-f]{12}$/);
    expect(stored?.anonTeamId).toMatch(/^t_[0-9a-f]{12}$/);
    expect((stored as { anonItemId?: string }).anonItemId).toMatch(/^i_[0-9a-f]{12}$/);
    const json = JSON.stringify(stored);
    expect(json).not.toContain("secret");
    expect(json).not.toContain("interaction:");
    expect(json).not.toContain("team-1");
  });
});

describe("activity.item sanitizer", () => {
  it("drops visible time and clearedBy except on cleared, and unknown keys always", () => {
    const home = tempHome();
    const appeared = sanitizeAnalyticsEvent(
      {
        type: "activity.item",
        src: "tui",
        stage: "appeared",
        group: "for_you",
        itemKind: "mention",
        visibleMs: 5,
        clearedBy: "you",
        // @ts-expect-error unknown keys must be stripped
        title: "private title",
      },
      home,
    );
    expect(appeared).not.toHaveProperty("visibleMs");
    expect(appeared).not.toHaveProperty("clearedBy");
    expect(JSON.stringify(appeared)).not.toContain("private");
    const cleared = sanitizeAnalyticsEvent(
      { type: "activity.item", src: "tui", stage: "cleared", group: "awaiting", itemKind: "bogus", visibleMs: 7 },
      home,
    );
    expect(cleared).toMatchObject({ itemKind: "other", clearedBy: "elsewhere", visibleMs: 7 });
    expect(
      sanitizeAnalyticsEvent({ type: "activity.item", src: "tui", stage: "nope", group: "awaiting" }, home),
    ).toBeNull();
    expect(
      sanitizeAnalyticsEvent(
        { type: "activity.item", src: "tui", stage: "cleared", group: "awaiting", anonClientId: "not-a-client" },
        home,
      ),
    ).not.toHaveProperty("anonClientId");
  });
});

describe("activity log report", () => {
  function seed(home: string, now: number) {
    const base = { type: "activity.item" as const, src: "tui" as const, ui: "redesign" as const };
    const at = (minsAgo: number) => iso(now - minsAgo * 60_000);
    const a = "c_aaaaaaaaaaaa";
    const b = "c_bbbbbbbbbbbb";
    const rec = (input: Record<string, unknown>) =>
      recordAnalyticsEvent({ ...base, ...input } as Parameters<typeof recordAnalyticsEvent>[0], {
        hq2Home: home,
        configEnabled: true,
      });
    // Permission p1 seen by two TUIs, answered in A (B sees it leave elsewhere): one row, cleared by you.
    rec({ ts: at(60), stage: "appeared", group: "awaiting", itemKind: "permission", itemKey: "p1", anonClientId: a });
    rec({ ts: at(60), stage: "appeared", group: "awaiting", itemKind: "permission", itemKey: "p1", anonClientId: b });
    rec({ ts: at(58), stage: "cleared", group: "awaiting", itemKind: "permission", itemKey: "p1", anonClientId: b, clearedBy: "elsewhere", visibleMs: 120_000 });
    rec({ ts: at(58), stage: "cleared", group: "awaiting", itemKind: "permission", itemKey: "p1", anonClientId: a, clearedBy: "you", visibleMs: 120_000 });
    // Permission p2: the agent moved on.
    rec({ ts: at(50), stage: "appeared", group: "awaiting", itemKind: "permission", itemKey: "p2", anonClientId: a });
    rec({ ts: at(40), stage: "cleared", group: "awaiting", itemKind: "permission", itemKey: "p2", anonClientId: a, clearedBy: "elsewhere", visibleMs: 600_000 });
    // A session error there at open, still showing.
    rec({ ts: at(30), stage: "present_at_open", group: "awaiting", itemKind: "session_error", itemKey: "e1", anonClientId: a });
    // Replies read here.
    rec({ ts: at(20), stage: "appeared", group: "for_you", itemKind: "new_replies", itemKey: "n1", anonClientId: a });
    rec({ ts: at(19), stage: "cleared", group: "for_you", itemKind: "new_replies", itemKey: "n1", anonClientId: a, clearedBy: "you", visibleMs: 60_000 });
    // Outside the window.
    rec({ ts: iso(now - 9 * 86_400_000), stage: "appeared", group: "awaiting", itemKind: "decision", itemKey: "d1", anonClientId: a });
  }

  it("merges several TUIs into one row per episode and splits clears by who cleared them", () => {
    const home = tempHome();
    const now = Date.parse("2026-12-15T12:00:00.000Z");
    seed(home, now);
    const report = generateActivityLogReport(home, { days: 7, now: new Date(now) });
    expect(report.clients).toBe(2);
    const perm = report.kinds.find((k) => k.kind === "permission");
    expect(perm).toMatchObject({ appeared: 2, atOpen: 0, clearedByYou: 1, clearedElsewhere: 1, stillOpen: 0 });
    expect(perm?.visibleP50Ms).toBe(360_000);
    expect(perm?.visibleMaxMs).toBe(600_000);
    expect(report.kinds.find((k) => k.kind === "session_error")).toMatchObject({ atOpen: 1, stillOpen: 1 });
    expect(report.kinds.find((k) => k.kind === "decision")).toBeUndefined();
    const text = formatActivityLogReport(report);
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
    expect(text).toContain("NEEDS YOU");
    expect(text).toContain("NEW FOR YOU");
    expect(text).toMatch(/permission\s+2\s+0\s+1\s+1\s+0\s+6m\s+10m/);
  });

  it("prints an empty-state message with no events", () => {
    const report = summarizeActivityEvents([], 7);
    expect(formatActivityLogReport(report)).toContain("No Activity rows logged yet");
  });

  it("is reachable as hq2 activity-log and hq2 analytics activity", async () => {
    const home = tempHome();
    const now = Date.now();
    seed(home, now);
    const prev = process.env.HQ2_HOME;
    process.env.HQ2_HOME = home;
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.join(" "));
    });
    try {
      await runCli(["activity-log", "--days", "3"]);
      await runCli(["analytics", "activity", "--json"]);
    } finally {
      if (prev === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = prev;
    }
    expect(lines[0]).toContain("Activity log — last 3 days");
    expect(JSON.parse(lines[1]!).kinds.length).toBeGreaterThan(0);
    // The stored log holds no raw keys.
    const raw = readFileSync(getHq2Paths(home).analyticsEventsPath, "utf8");
    expect(raw).not.toMatch(/"p1"|itemKey/);
    expect(readAnalyticsEvents(home).length).toBe(10);
  });
});

describe("activity log in WorkspaceApp", () => {
  it("logs a row once at open and nothing more while the TUI re-renders", async () => {
    const home = tempHome();
    const prev = process.env.HQ2_HOME;
    process.env.HQ2_HOME = home;
    const snap: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [],
      teams: [],
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
      boardConfigured: false,
      pluginViews: [],
      plugins: [],
      workspace: createEmptyWorkspaceState(),
      artifacts: [],
      analyticsEnabled: true,
      pendingNotificationAuthRequests: [
        {
          id: "na-1",
          sessionId: "sess-private",
          agentLabel: "Private Agent",
          agentName: "private-agent",
          title: "Private title",
          message: "private message body",
          priority: "normal",
          requestedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
    } as DaemonSnapshot;
    const backend = {
      getSnapshot: async () => snap,
      subscribe: (_l: (evt: DaemonEvent) => void) => () => {},
      capturePane: async () => "",
      getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
      sendInput: async () => {},
      listTemplates: async () => [],
      listAllTemplates: async () => ({ team: [], system: [] }),
      listBoardChannels: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      setLastConversation: async () => {},
      markActivityRead: async () => {},
    } as unknown as WorkspaceRedesignBackend;
    try {
      const tui = await renderTui(createElement(WorkspaceApp, { initialSnapshot: snap, backend }));
      await tui.settle();
      for (const key of ["j", "k", "j"]) {
        tui.stdin.write(key);
        await tui.settle();
      }
      await tui.unmount();
    } finally {
      if (prev === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = prev;
    }
    const events = readAnalyticsEvents(home).filter((e) => e.type === "activity.item");
    expect(events).toEqual([
      expect.objectContaining({ stage: "present_at_open", group: "awaiting", itemKind: "notify_auth", src: "tui" }),
    ]);
    const raw = readFileSync(getHq2Paths(home).analyticsEventsPath, "utf8");
    expect(raw).not.toMatch(/private|Private|sess-private|na-1/);
  });
});
