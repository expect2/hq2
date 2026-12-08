import { afterEach, describe, expect, it } from "vitest";
import {
  formatTeleportResult,
  parseTeleportArgs,
  runCli,
} from "../src/cli/index.js";
import type { AgentSession, TeleportSessionResult } from "../src/shared/protocol.js";

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-1",
    name: "miles",
    host: "mini",
    harness: "claude",
    settings: {},
    cwd: "/srv/work/hq",
    branch: "feat/remote-teleport",
    tmuxSession: "hq2-miles",
    desiredState: "running",
    status: "waiting_for_input",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-05-01T10:00:00.000Z",
    lastActivityAt: "2026-05-01T10:05:00.000Z",
    ...overrides,
  };
}

describe("parseTeleportArgs", () => {
  it("parses minimal target + host with clean defaults", () => {
    const parsed = parseTeleportArgs(["miles", "mini"]);
    expect(parsed.help).toBe(false);
    expect(parsed.json).toBe(false);
    expect(parsed.params).toEqual({
      target: "miles",
      toHost: "mini",
    });
    expect("syncMemory" in parsed.params).toBe(false);
    expect("gitMode" in parsed.params).toBe(false);
  });

  it("parses all supported options including flags placed before positionals", () => {
    const parsed = parseTeleportArgs([
      "--interrupt",
      "--no-memory",
      "--handoff",
      "--force",
      "--force-detach",
      "--team",
      "--json",
      "--git",
      "patch",
      "--path",
      "/srv/work/core-sync",
      "sync-protocol",
      "mini",
    ]);

    expect(parsed.help).toBe(false);
    expect(parsed.json).toBe(true);
    expect(parsed.params).toEqual({
      target: "sync-protocol",
      toHost: "mini",
      targetKind: "team",
      toCwd: "/srv/work/core-sync",
      gitMode: "patch",
      interruptIfBusy: true,
      syncMemory: false,
      allowContextHandoffFallback: true,
      forceOverwrite: true,
      forceDetach: true,
    });
  });

  it("supports --allow-handoff, --session, and --flag=value syntax for every git mode", () => {
    for (const mode of ["patch", "wip-commit", "branch", "none"] as const) {
      const res = parseTeleportArgs([
        "miles",
        "local",
        `--git=${mode}`,
        "--path=/Users/alice/git/hq",
        "--allow-handoff",
        "--session",
      ]);
      expect(res.params.gitMode).toBe(mode);
      expect(res.params.toCwd).toBe("/Users/alice/git/hq");
      expect(res.params.allowContextHandoffFallback).toBe(true);
      expect(res.params.targetKind).toBe("session");
    }
  });

  it("returns help: true for --help and -h", () => {
    expect(parseTeleportArgs(["--help"]).help).toBe(true);
    expect(parseTeleportArgs(["miles", "-h"]).help).toBe(true);
  });

  it("strictly validates --git, --path, conflicting target kinds, unknown flags, and missing args", () => {
    expect(() => parseTeleportArgs([])).toThrow(/Usage: hq2 teleport/);
    expect(() => parseTeleportArgs(["miles"])).toThrow(/Usage: hq2 teleport/);
    expect(() => parseTeleportArgs(["miles", "mini", "extra"])).toThrow(/Unexpected extra argument/);
    expect(() => parseTeleportArgs(["miles", "mini", "--git", "rebase"])).toThrow(
      /Invalid --git value "rebase"/,
    );
    expect(() => parseTeleportArgs(["miles", "mini", "--git"])).toThrow(/Missing value for --git/);
    expect(() => parseTeleportArgs(["miles", "mini", "--path"])).toThrow(/Missing value for --path/);
    expect(() => parseTeleportArgs(["miles", "mini", "--team", "--session"])).toThrow(
      /Cannot combine --team and --session/,
    );
    expect(() => parseTeleportArgs(["miles", "mini", "--unknown-flag"])).toThrow(
      /Unknown option "--unknown-flag"/,
    );
  });
});

describe("formatTeleportResult", () => {
  it("formats single-session native resume with host arrow, cwd, branch@shortSha, gen, and native resume label", () => {
    const result: TeleportSessionResult = {
      ok: true,
      kind: "session",
      targetName: "miles",
      toHost: "mini",
      moved: [
        {
          sessionId: "sess-1",
          sessionName: "miles",
          harness: "claude",
          fromHost: "local",
          toHost: "mini",
          fromCwd: "/Users/alice/git/hq",
          toCwd: "/srv/work/hq",
          branch: "feat/remote-teleport",
          headSha: "391f027abcdef1234567890",
          gitMode: "patch",
          resumeMode: "native",
          generation: 2,
          moveId: "mv-1",
          session: makeSession(),
        },
      ],
    };

    const output = formatTeleportResult(result);
    expect(output).toContain("miles (claude)  local -> mini  /srv/work/hq");
    expect(output).toContain("feat/remote-teleport@391f027");
    expect(output).toContain("git: patch");
    expect(output).toContain("gen 2");
    expect(output).toContain("native resume");
    expect(output).not.toContain("context handoff");
  });

  it("explicitly labels context-handoff sessions as context handoff (fresh harness session)", () => {
    const result: TeleportSessionResult = {
      ok: true,
      kind: "session",
      targetName: "coltrane",
      toHost: "gpu-box",
      moved: [
        {
          sessionId: "sess-2",
          sessionName: "coltrane",
          harness: "custom-pi",
          fromHost: "local",
          toHost: "gpu-box",
          fromCwd: "/Users/alice/app",
          toCwd: "/home/bob/app",
          gitMode: "none",
          resumeMode: "context-handoff",
          generation: 1,
          moveId: "mv-2",
          session: makeSession({ id: "sess-2", name: "coltrane", harness: "custom-pi" }),
        },
      ],
    };

    const output = formatTeleportResult(result);
    expect(output).toContain("coltrane (custom-pi)  local -> gpu-box  /home/bob/app");
    expect(output).toContain("gen 1");
    expect(output).toContain("context handoff (fresh harness session)");
    expect(output).not.toContain("native resume");
  });

  it("formats team teleport with both succeeded and failed members clearly", () => {
    const result: TeleportSessionResult = {
      ok: false,
      kind: "team",
      targetName: "sync-protocol",
      toHost: "mini",
      moved: [
        {
          sessionId: "sess-1",
          sessionName: "miles",
          harness: "claude",
          fromHost: "local",
          toHost: "mini",
          fromCwd: "/Users/alice/git/hq",
          toCwd: "/srv/work/hq",
          branch: "main",
          headSha: "abcdef123456",
          gitMode: "branch",
          resumeMode: "native",
          generation: 1,
          moveId: "mv-10",
          session: makeSession(),
        },
      ],
      failed: [
        {
          sessionId: "sess-2",
          sessionName: "evans",
          error: "Attached client active; pass --force-detach to continue",
        },
        {
          sessionId: "sess-3",
          sessionName: "davis",
          error: "Target harness codex unavailable on mini",
        },
      ],
    };

    const output = formatTeleportResult(result);
    expect(output).toContain('Teleported team "sync-protocol" -> mini (1 moved, 2 failed):');
    expect(output).toContain("miles (claude)  local -> mini  /srv/work/hq");
    expect(output).toContain("main@abcdef1");
    expect(output).toContain("native resume");
    expect(output).toContain("Failed (2):");
    expect(output).toContain("evans (sess-2): Attached client active; pass --force-detach to continue");
    expect(output).toContain("davis (sess-3): Target harness codex unavailable on mini");
  });
});

describe("hq2 teleport operator-only session guard", () => {
  const prevKind = process.env.HQ2_SESSION_KIND;
  const prevId = process.env.HQ2_SESSION_ID;
  const prevProfile = process.env.HQ2_BOARD_PROFILE;

  afterEach(() => {
    if (prevKind === undefined) delete process.env.HQ2_SESSION_KIND;
    else process.env.HQ2_SESSION_KIND = prevKind;
    if (prevId === undefined) delete process.env.HQ2_SESSION_ID;
    else process.env.HQ2_SESSION_ID = prevId;
    if (prevProfile === undefined) delete process.env.HQ2_BOARD_PROFILE;
    else process.env.HQ2_BOARD_PROFILE = prevProfile;
  });

  it("refuses running `hq2 teleport` when HQ2_SESSION_KIND=work", async () => {
    delete process.env.HQ2_SESSION_ID;
    delete process.env.HQ2_BOARD_PROFILE;
    process.env.HQ2_SESSION_KIND = "work";
    await expect(runCli(["teleport", "miles", "mini"])).rejects.toThrow(
      /Refused to run `hq2 teleport` from inside an ephemeral work session/,
    );

    process.env.HQ2_SESSION_KIND = " WORK ";
    await expect(runCli(["teleport", "miles", "mini", "--force"])).rejects.toThrow(
      /ephemeral work session/,
    );
  });

  it("refuses running `hq2 teleport` from persistent agent, profile-only agent, and assistant sessions", async () => {
    delete process.env.HQ2_SESSION_KIND;
    delete process.env.HQ2_BOARD_PROFILE;
    process.env.HQ2_SESSION_ID = "s_miles";
    await expect(runCli(["teleport", "miles", "mini"])).rejects.toThrow(
      /Refused to run `hq2 teleport` from inside an agent session.*reserved for the human operator/,
    );

    delete process.env.HQ2_SESSION_ID;
    process.env.HQ2_BOARD_PROFILE = "hq2-improve-neon";
    await expect(runCli(["teleport", "hq2-improve", "mini", "--team"])).rejects.toThrow(
      /Refused to run `hq2 teleport` from inside an agent session/,
    );

    delete process.env.HQ2_BOARD_PROFILE;
    process.env.HQ2_SESSION_KIND = "assistant";
    process.env.HQ2_SESSION_ID = "s_assistant";
    await expect(runCli(["teleport", "miles", "mini"])).rejects.toThrow(
      /Refused to run `hq2 teleport` from inside the hq2 Assistant session/,
    );
  });
});
