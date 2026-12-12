import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { formatBoardWakeSuppressionWarning } from "../src/cli/index.js";
import { DirectBoardHttpClient } from "../src/daemon/board-http.js";
import {
  BoardRouter,
  extractMentions,
  formatWakeupPrompt,
  resolveBoardTarget,
  type SuppressedWakeup,
} from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import { getDaemonLogPath } from "../src/shared/logger.js";
import type { AgentSession, BoardMessage, Team } from "../src/shared/protocol.js";
import { formatDeliveryStatusToast } from "../src/tui/redesign/model.js";

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: overrides.id ?? "s1",
    name: overrides.name ?? "miles",
    teamId: overrides.teamId ?? "t1",
    boardProfile: overrides.boardProfile ?? "billing-miles",
    host: "local",
    harness: "claude",
    settings: {},
    cwd: "/repo",
    tmuxSession: "hq2-billing-miles",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("Vercel Board resolution, wakeup triggers & anti-loop circuit breaker", () => {
  it("resolves Board target with zero hardcoded defaults", () => {
    const unconfigured = resolveBoardTarget(undefined, {});
    expect(unconfigured.configured).toBe(false);
    expect(unconfigured.flags).toEqual([]);

    const fromEnv = resolveBoardTarget(undefined, { BOARD_URL: "http://127.0.0.1:4321" });
    expect(fromEnv.configured).toBe(true);
    expect(fromEnv.env.BOARD_URL).toBe("http://127.0.0.1:4321");

    const fromCfg = resolveBoardTarget({ scope: "acme", name: "eng-board" }, {});
    expect(fromCfg.configured).toBe(true);
    expect(fromCfg.flags).toEqual(["--scope", "acme", "--name", "eng-board"]);
  });

  it("wakes only on @mention or human reply in agent's thread, and never on self-posts", () => {
    const team: Team = {
      id: "t1",
      name: "billing",
      templateName: "feature",
      boardChannel: "hq/billing",
      createdAt: new Date().toISOString(),
    };
    const miles = makeSession({ id: "s1", name: "miles", boardProfile: "billing-miles" });
    const jerry = makeSession({ id: "s2", name: "jerry", boardProfile: "billing-jerry" });

    const router = new BoardRouter({ chatterMaxWakeups: 8, chatterWindowMs: 300_000 });
    router.seedThreadParticipation("msg_1", "billing-miles");

    const messages: BoardMessage[] = [
      // Self-post mentioning self -> ignored!
      {
        id: "msg_self",
        channel: "hq/billing",
        text: "Note to @billing-miles",
        createdAt: "2026-11-28T10:00:00Z",
        by: { profile: "billing-miles" },
      },
      // Teammate @mentioning jerry -> wakes jerry only
      {
        id: "msg_mention",
        channel: "hq/billing",
        text: "@jerry please review branch hq/billing/miles",
        createdAt: "2026-11-28T10:01:00Z",
        by: { profile: "billing-miles" },
      },
      // Human reply (no by.profile) in msg_1 where miles participated -> wakes miles only
      {
        id: "msg_human",
        channel: "decisions",
        threadId: "msg_1",
        text: "Go with option A",
        createdAt: "2026-11-28T10:02:00Z",
        by: { handle: "dev" },
      },
      // Unrelated chatter with no @mention -> wakes nobody
      {
        id: "msg_noise",
        channel: "hq/billing",
        text: "Running test suite now",
        createdAt: "2026-11-28T10:03:00Z",
        by: { profile: "billing-lead" },
      },
    ];

    const wakeups = router.evaluateWakeups(messages, [miles, jerry], [team], 1_000_000);
    expect(wakeups).toHaveLength(2);
    expect(wakeups[0]!.sessionId).toBe("s2");
    expect(wakeups[0]!.event.reason).toBe("mention");
    expect(wakeups[1]!.sessionId).toBe("s1");
    expect(wakeups[1]!.event.reason).toBe("human_reply");
    expect(formatWakeupPrompt(wakeups[1]!.event)).toContain("vercel board read msg_1");
  });

  it("trips anti-loop chatter circuit breaker after >8 rapid agent wakeups, while still passing human replies", () => {
    const team: Team = {
      id: "t1",
      name: "billing",
      templateName: "feature",
      boardChannel: "hq/billing",
      createdAt: new Date().toISOString(),
    };
    const miles = makeSession({ id: "s1", name: "miles", boardProfile: "billing-miles" });
    const router = new BoardRouter({ chatterMaxWakeups: 3, chatterWindowMs: 60_000 });
    router.seedThreadParticipation("msg_root", "billing-miles");

    const now = 5_000_000;
    const rapidBotMessages: BoardMessage[] = Array.from({ length: 5 }, (_, i) => ({
      id: `m_${i}`,
      channel: "hq/billing",
      text: `@miles ping ${i}`,
      createdAt: new Date(now + i * 1000).toISOString(),
      by: { profile: "billing-jerry" },
    }));

    const botWakeups = router.evaluateWakeups(rapidBotMessages, [miles], [team], now);
    expect(botWakeups).toHaveLength(3);
    expect(router.isChannelChatterTripped("hq/billing", now)).toBe(true);

    // Human reply still bypasses chatter breaker!
    const humanWakeups = router.evaluateWakeups(
      [
        {
          id: "m_human",
          channel: "hq/billing",
          threadId: "msg_root",
          text: "Human override",
          createdAt: new Date(now + 6000).toISOString(),
          by: { handle: "dev" },
        },
      ],
      [miles],
      [team],
      now + 6000,
    );
    expect(humanWakeups).toHaveLength(1);
  });

  it("inspects Vercel CLI / auth / board states and verifies boards with --ensure", async () => {
    // 1. Missing CLI
    const missingRouter = new BoardRouter({
      runner: async () => {
        throw new Error("ENOENT");
      },
    });
    expect((await missingRouter.inspectAuthStatus()).state).toBe("missing_cli");

    // 2. Unauthenticated (`vercel whoami` fails)
    const unauthRouter = new BoardRouter({
      runner: async (_cmd, args) => {
        if (args[0] === "--version") return { stdout: "Vercel CLI 66.2.0", stderr: "" };
        throw new Error("Error: No existing credentials found. Please run `vercel login`");
      },
    });
    const unauth = await unauthRouter.inspectAuthStatus();
    expect(unauth.state).toBe("unauthenticated");

    // 3. Authenticated + teams listed + --ensure verify
    const calls: string[][] = [];
    const readyRouter = new BoardRouter({
      boardConfig: { scope: "acme", name: "hq2" },
      runner: async (_cmd, args) => {
        calls.push(args);
        if (args[0] === "--version") return { stdout: "Vercel CLI 66.2.0", stderr: "" };
        if (args[0] === "whoami") return { stdout: "alice\n", stderr: "" };
        if (args[0] === "teams") {
          return { stdout: JSON.stringify({ teams: [{ slug: "acme", name: "Acme" }] }), stderr: "" };
        }
        if (args[0] === "board" && args[1] === "whoami") {
          return { stdout: JSON.stringify({ board: { scope: "acme", name: "hq2" } }), stderr: "" };
        }
        return { stdout: "[]", stderr: "" };
      },
    });

    const status = await readyRouter.inspectAuthStatus({ includeTeams: true });
    expect(status.state).toBe("ready");
    expect(status.vercelUser).toBe("alice");
    expect(status.availableTeams).toEqual([{ slug: "acme", name: "Acme" }]);

    const ensured = await readyRouter.ensureAndVerifyBoard({ scope: "acme", name: "hq2", ensure: true });
    expect(ensured.ok).toBe(true);
    expect(calls.some((c) => c.includes("--ensure") && c.includes("hq2"))).toBe(true);

    // 4. Logged in to Vercel but no board configured yet -> returns `unconfigured` (never silently ready!)
    const unconfCalls: string[][] = [];
    const unconfRouter = new BoardRouter({
      runner: async (_cmd, args) => {
        unconfCalls.push(args);
        if (args[0] === "--version") return { stdout: "Vercel CLI 66.2.0", stderr: "" };
        if (args[0] === "whoami") return { stdout: "alice\n", stderr: "" };
        if (args[0] === "teams") {
          return { stdout: JSON.stringify({ teams: [{ slug: "acme", name: "Acme" }] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    const unconfStatus = await unconfRouter.inspectAuthStatus({ includeTeams: true });
    expect(unconfStatus.state).toBe("unconfigured");
    expect(unconfStatus.vercelUser).toBe("alice");
    expect(unconfStatus.availableTeams).toEqual([{ slug: "acme", name: "Acme" }]);
    // ensure defaults to false (no --ensure flag unless explicitly requested)
    await unconfRouter.ensureAndVerifyBoard({ scope: "acme", name: "existing-board" });
    const verifyCall = unconfCalls.find((c) => c[0] === "board" && c[1] === "whoami");
    expect(verifyCall).toBeDefined();
    expect(verifyCall).not.toContain("--ensure");
  });

  it("populates exact vercelUserId from `vercel api /v2/user` when available and omits it cleanly on failure (astra 946, fable 949)", async () => {
    const calls: string[][] = [];
    const withUserId = new BoardRouter({
      boardConfig: { scope: "acme", name: "hq2" },
      runner: async (_cmd, args) => {
        calls.push(args);
        if (args[0] === "--version") return { stdout: "Vercel CLI 66.2.0", stderr: "" };
        if (args[0] === "whoami") return { stdout: "alice\n", stderr: "" };
        if (args[0] === "api" && args[1] === "/v2/user") {
          return {
            stdout: JSON.stringify({ user: { id: "Aa12Bb34Cc56Dd78Ee90Ff12", username: "alice" } }),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "whoami") {
          return { stdout: JSON.stringify({ board: { scope: "acme", name: "hq2" } }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    const ready = await withUserId.inspectAuthStatus();
    expect(ready.state).toBe("ready");
    expect(ready.vercelUser).toBe("alice");
    expect(ready.vercelUserId).toBe("Aa12Bb34Cc56Dd78Ee90Ff12");
    expect(calls).toContainEqual(["api", "/v2/user", "--scope", "acme"]);

    // Failure of `vercel api /v2/user` must NOT fail auth; vercelUserId stays undefined
    const failingUserApi = new BoardRouter({
      boardConfig: { scope: "acme", name: "hq2" },
      runner: async (_cmd, args) => {
        if (args[0] === "--version") return { stdout: "Vercel CLI 66.2.0", stderr: "" };
        if (args[0] === "whoami") return { stdout: "alice\n", stderr: "" };
        if (args[0] === "api" && args[1] === "/v2/user") {
          throw new Error("network timeout");
        }
        if (args[0] === "board" && args[1] === "whoami") {
          return { stdout: JSON.stringify({ board: { scope: "acme", name: "hq2" } }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    const fallback = await failingUserApi.inspectAuthStatus();
    expect(fallback.state).toBe("ready");
    expect(fallback.vercelUser).toBe("alice");
    expect(fallback.vercelUserId).toBeUndefined();
  });

  it("parses real Vercel Board thread listings, single-thread reads, CLI banners, and uses positional channel args", async () => {
    const calls: string[][] = [];
    const router = new BoardRouter({
      boardConfig: { scope: "acme-projects", name: "demo" },
      runner: async (_cmd, args) => {
        calls.push(args);
        if (args[0] === "board" && args[1] === "read" && args[2] === "msg_root_1") {
          return {
            stdout: [
              '<claude-code-hint v="1" type="plugin" value="vercel@claude-plugins-official" />',
              JSON.stringify({
                message: {
                  id: "msg_root_1",
                  channel: "decisions",
                  text: "Ship v2?",
                  re: null,
                  replyTo: null,
                  labels: { status: "open" },
                  by: { actor: "u+lead", profile: "lead" },
                  author: { handle: "alice/lead", name: "lead" },
                  createdAt: "2026-11-28T10:00:00.000Z",
                },
                replies: [
                  {
                    id: "msg_root_2",
                    channel: "decisions",
                    text: "Yes, ship it.",
                    re: "msg_root_1",
                    replyTo: null,
                    labels: {},
                    by: { actor: "u", profile: null },
                    author: { handle: "alice", name: "alice" },
                    createdAt: "2026-11-28T10:05:00.000Z",
                  },
                ],
                cursor: "cur_2",
              }),
            ].join("\n"),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "read") {
          return {
            stdout: JSON.stringify({
              threads: [
                {
                  message: {
                    id: "msg_root_1",
                    channel: "decisions",
                    text: "Ship v2?",
                    re: null,
                    replyTo: null,
                    labels: { status: "open" },
                    by: { actor: "u+lead", profile: "lead" },
                    author: { handle: "alice/lead", name: "lead" },
                    createdAt: "2026-11-28T10:00:00.000Z",
                  },
                  replies: 1,
                  last: {
                    id: "msg_root_2",
                    channel: "decisions",
                    text: "Yes, ship it.",
                    re: "msg_root_1",
                    replyTo: null,
                    labels: {},
                    by: { actor: "u", profile: null },
                    author: { handle: "alice", name: "alice" },
                    createdAt: "2026-11-28T10:05:00.000Z",
                  },
                },
              ],
              cursor: "cur_1",
            }),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "channels") {
          return {
            stdout: JSON.stringify({
              channels: [{ path: "decisions" }, { path: "cli" }, { path: "general" }],
            }),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "post") {
          return {
            stdout: JSON.stringify({
              message: {
                id: "msg_new_1",
                channel: "decisions",
                text: "Posted!",
                createdAt: "2026-11-28T10:10:00.000Z",
                by: { profile: "hq2" },
              },
            }),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "whoami") {
          return {
            stdout: JSON.stringify({
              status: "error",
              reason: "board_not_found",
              message: "no board named nope on this team",
            }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const threads = await router.listThreads({ channel: "#decisions" });
    expect(threads).toHaveLength(1);
    expect(threads[0]!.id).toBe("msg_root_1");
    expect(threads[0]!.title).toBe("Ship v2?");
    expect(threads[0]!.preview).toBe("Yes, ship it.");
    expect(threads[0]!.replyCount).toBe(1);
    expect(threads[0]!.authorLabel).toBe("@lead");
    // Channel must be passed positionally, never as --channel
    expect(calls[0]).toEqual([
      "board",
      "read",
      "decisions",
      "--json",
      "--limit",
      "200",
      "--scope",
      "acme-projects",
      "--name",
      "demo",
    ]);

    const thread = await router.readThread("msg_root_1");
    expect(thread).not.toBeNull();
    expect(thread!.root.id).toBe("msg_root_1");
    expect(thread!.replies).toHaveLength(1);
    expect(thread!.replies[0]!.by?.handle).toBe("alice");
    expect(thread!.replies[0]!.by?.profile).toBeUndefined();

    const posted = await router.postMessage({ channel: "decisions", text: "Posted!", asProfile: "hq2" });
    expect(posted?.id).toBe("msg_new_1");
    expect(calls[2]).toEqual([
      "board",
      "post",
      "decisions",
      "Posted!",
      "--json",
      "--as",
      "hq2",
      "--scope",
      "acme-projects",
      "--name",
      "demo",
    ]);

    const channels = await router.listChannels();
    expect(channels).toEqual(["cli", "decisions", "general"]);

    const missing = await router.ensureAndVerifyBoard({ scope: "acme-projects", name: "nope", ensure: false });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("no board named nope");
  });

  it("matches Vercel Board canonical @[vercel:user:...+profile] mentions, @handle/profile mentions, and standalone boardProfiles without re-firing stale wakeups after restart", async () => {
    const extracted = extractMentions(
      "Audit request: @[vercel:user:FakeUser1234567890abcdef+red-team-keith] @[vercel:user:FakeUser1234567890abcdef+red-team-donna] @alice/red-team-brent and cc @expect2-dogfooding-strategy",
    );
    expect(extracted.has("red-team-keith")).toBe(true);
    expect(extracted.has("red-team-donna")).toBe(true);
    expect(extracted.has("red-team-brent")).toBe(true);
    expect(extracted.has("alice/red-team-brent")).toBe(true);
    expect(extracted.has("expect2-dogfooding-strategy")).toBe(true);

    const team: Team = {
      id: "t-rt",
      name: "red-team",
      templateName: "red-team",
      boardChannel: "hq/red-team",
      createdAt: "2026-11-29T11:00:00Z",
    };
    const keith = makeSession({ id: "s-k", name: "keith", teamId: team.id, boardProfile: "red-team-keith" });
    const donna = makeSession({ id: "s-d", name: "donna", teamId: team.id, boardProfile: "red-team-donna" });
    const brent = makeSession({ id: "s-b", name: "brent", teamId: team.id, boardProfile: "red-team-brent" });
    const vince = makeSession({
      id: "s-v",
      name: "vince",
      teamId: undefined,
      boardProfile: "expect2-dogfooding-strategy",
    });

    const router = new BoardRouter();
    const wakeups = router.evaluateWakeups(
      [
        {
          id: "msg_eval",
          channel: "hq/red-team",
          text: "@[vercel:user:FakeUser1234567890abcdef+red-team-keith] @[vercel:user:FakeUser1234567890abcdef+red-team-donna] @[vercel:user:FakeUser1234567890abcdef+red-team-brent] audit please",
          createdAt: "2026-11-29T15:10:27Z",
          by: { profile: "expect2-dogfooding-strategy" },
        },
        // Reply tagging back the standalone sender by its unique boardProfile!
        {
          id: "msg_reply_back",
          channel: "hq/red-team",
          threadId: "msg_eval",
          text: "@[vercel:user:FakeUser1234567890abcdef+expect2-dogfooding-strategy] findings posted!",
          createdAt: "2026-11-29T15:15:00Z",
          by: { profile: "red-team-keith" },
        },
      ],
      [keith, donna, brent, vince],
      [team],
    );

    expect(wakeups.map((w) => w.sessionId)).toEqual(["s-k", "s-d", "s-b", "s-v"]);
    expect(formatWakeupPrompt(wakeups[0]!.event, "--scope acme --name eng")).toContain(
      "vercel board read msg_eval --scope acme --name eng",
    );

    // Persisted cursor + empty seenMessageIds across daemon restart must NOT fire duplicate wakeups on full sync!
    const restartedRouter = new BoardRouter({
      runner: async () => ({
        stdout: JSON.stringify({
          threads: [
            {
              message: {
                id: "msg_old_1",
                channel: "hq/red-team",
                text: "@red-team-keith old thread",
                createdAt: "2026-11-29T11:25:00Z",
                by: { profile: "red-team-donna" },
              },
              replies: 0,
              last: null,
            },
          ],
          cursor: "cur_after_full_sync",
        }),
        stderr: "",
      }),
    });
    restartedRouter.setCursor("cur_restored_from_disk");
    // Simulate persisted seen IDs preventing duplicate wakeup even on incremental poll
    restartedRouter.seedSeenMessageIds(["msg_old_1"]);
    const pollRes = await restartedRouter.pollOnce([keith], [team]);
    expect(pollRes.wakeups).toHaveLength(0);
  });

  it("falls back to per-channel reads when channel-less read fails, and handles human post/reply wakeups without --as", async () => {
    const calls: string[][] = [];
    const team: Team = {
      id: "t1",
      name: "billing",
      boardChannel: "hq/billing",
      createdAt: "2026-11-30T10:00:00Z",
    };
    const miles = makeSession({ id: "s1", name: "miles", teamId: "t1", boardProfile: "billing-miles" });

    const router = new BoardRouter({
      boardConfig: { scope: "acme", name: "eng" },
      runner: async (_cmd, args) => {
        calls.push(args);
        // Channel-less `board read` rejected on hosted team board
        if (args[0] === "board" && args[1] === "read" && args[2] === "--json") {
          return {
            stdout: JSON.stringify({ status: "error", message: "Channel is required" }),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "channels") {
          return {
            stdout: JSON.stringify({ channels: [{ path: "hq/billing" }] }),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "read" && args[2] === "hq/billing") {
          return {
            stdout: JSON.stringify({
              threads: [
                {
                  message: {
                    id: "msg_root",
                    channel: "hq/billing",
                    text: "Ready for review",
                    by: { profile: "billing-miles" },
                    createdAt: "2026-11-30T10:05:00Z",
                  },
                  replies: 0,
                  last: null,
                },
              ],
            }),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "reply") {
          return {
            stdout: JSON.stringify({
              message: {
                id: "msg_human_reply",
                channel: "hq/billing",
                text: "Looks good, ship it!",
                by: { handle: "meir" },
                createdAt: "2026-11-30T10:10:00Z",
              },
            }),
            stderr: "",
          };
        }
        if (args[0] === "board" && args[1] === "post") {
          return {
            stdout: JSON.stringify({
              message: {
                id: "msg_human_post",
                channel: "hq/billing",
                text: "@miles please check invoices",
                by: { handle: "meir" },
                createdAt: "2026-11-30T10:12:00Z",
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // 1. listThreads() fans out to channels when global read fails
    const threads = await router.listThreads();
    expect(threads).toHaveLength(1);
    expect(threads[0]!.id).toBe("msg_root");
    expect(router.hasThreadParticipants("msg_root")).toBe(true);

    // 2. Human reply posts without --as, sets threadId, marks seen, and wakes thread participant
    const replyMsg = await router.replyToThread({
      threadId: "msg_root",
      text: "Looks good, ship it!",
    });
    expect(replyMsg?.threadId).toBe("msg_root");
    const replyCall = calls.find((c) => c[0] === "board" && c[1] === "reply");
    expect(replyCall).toBeDefined();
    expect(replyCall).not.toContain("--as");
    expect(router.getSeenMessageIds()).toContain("msg_human_reply");

    const replyWakeups = router.evaluateWakeups([replyMsg!], [miles], [team]);
    expect(replyWakeups).toHaveLength(1);
    expect(replyWakeups[0]!.sessionId).toBe("s1");
    expect(replyWakeups[0]!.event.reason).toBe("human_reply");

    // 3. Human channel post posts without --as and wakes mentioned teammate
    const postMsg = await router.postMessage({
      channel: "#hq/billing",
      text: "@miles please check invoices",
    });
    expect(postMsg?.channel).toBe("hq/billing");
    const postCall = calls.find((c) => c[0] === "board" && c[1] === "post");
    expect(postCall).toBeDefined();
    expect(postCall).not.toContain("--as");
    expect(postCall![2]).toBe("hq/billing");

    const postWakeups = router.evaluateWakeups([postMsg!], [miles], [team]);
    expect(postWakeups).toHaveLength(1);
    expect(postWakeups[0]!.sessionId).toBe("s1");
    expect(postWakeups[0]!.event.reason).toBe("mention");
  });

  it("wakes all running members of a team when @<team-name> or @team/<team-name> is tagged in any channel (never waking self)", () => {
    const teamBilling: Team = {
      id: "t-billing",
      name: "billing-v2",
      boardChannel: "hq/billing-v2",
      createdAt: "2026-11-30T10:00:00Z",
    };
    const teamQa: Team = {
      id: "t-qa",
      name: "web-e2e-tests",
      boardChannel: "hq/web-e2e-tests",
      createdAt: "2026-11-30T10:00:00Z",
    };

    const miles = makeSession({
      id: "s-miles",
      name: "miles",
      teamId: "t-billing",
      boardProfile: "billing-v2-miles",
    });
    const jerry = makeSession({
      id: "s-jerry",
      name: "jerry",
      teamId: "t-billing",
      boardProfile: "billing-v2-jerry",
    });
    const stoppedMember = makeSession({
      id: "s-stopped",
      name: "old",
      teamId: "t-billing",
      boardProfile: "billing-v2-old",
      desiredState: "stopped",
      status: "stopped",
    });
    const qaAgent = makeSession({
      id: "s-qa",
      name: "scout",
      teamId: "t-qa",
      boardProfile: "web-e2e-tests-scout",
    });

    const router = new BoardRouter({});

    // 1. Human tags `@billing-v2` inside `#general` (NOT the team's own channel!) -> wakes all running members of billing-v2, NOT qaAgent or stoppedMember
    const crossChannelWakeups = router.evaluateWakeups(
      [
        {
          id: "m-team-1",
          channel: "general",
          text: "Hey @billing-v2 please review the deploy checklist",
          createdAt: "2026-11-30T12:00:00Z",
          by: { handle: "meir" },
        },
      ],
      [miles, jerry, stoppedMember, qaAgent],
      [teamBilling, teamQa],
    );
    expect(crossChannelWakeups.map((w) => w.sessionId).sort()).toEqual(["s-jerry", "s-miles"]);
    expect(crossChannelWakeups.every((w) => w.event.reason === "mention")).toBe(true);

    // 2. `@team/web-e2e-tests` also works and suppresses self-wakeup if a member tags their own team
    const selfTeamWakeups = router.evaluateWakeups(
      [
        {
          id: "m-team-2",
          channel: "decisions",
          text: "@billing-v2 and @team/web-e2e-tests sync up here",
          createdAt: "2026-11-30T12:05:00Z",
          by: { profile: "billing-v2-miles" },
        },
      ],
      [miles, jerry, stoppedMember, qaAgent],
      [teamBilling, teamQa],
    );
    // miles authored the message so miles is NOT woken; jerry + qaAgent ARE woken
    expect(selfTeamWakeups.map((w) => w.sessionId).sort()).toEqual(["s-jerry", "s-qa"]);
  });

  it("never replays stale historical wakeups on 5-minute full sync or old thread roots returned as context for new replies", async () => {
    const team: Team = {
      id: "t-dogfood",
      name: "dogfooding",
      boardChannel: "hq/dogfooding",
      createdAt: "2026-12-01T14:00:00Z",
    };
    const merl = makeSession({
      id: "s-merl",
      name: "merl",
      teamId: team.id,
      boardProfile: "dogfooding-merl",
    });
    const jerry = makeSession({
      id: "s-jerry",
      name: "jerry",
      teamId: undefined,
      boardProfile: "expect2-lead",
    });

    const t0 = Date.parse("2026-12-02T12:00:00.000Z");
    let pollStep = 0;

    const router = new BoardRouter({
      boardConfig: { scope: "acme", name: "eng" },
      runner: async (_cmd, args) => {
        pollStep += 1;
        // Step 1 (incremental --after): fresh reply arrives on a 2-day-old thread whose root ID rotated out of seenMessageIds!
        if (pollStep === 1) {
          expect(args).toContain("--after");
          return {
            stdout: JSON.stringify({
              threads: [
                {
                  message: {
                    id: "msg_old_root_evicted",
                    channel: "hq/dogfooding",
                    text: "@hq2/dogfooding-merl original 2-day-old root post",
                    createdAt: "2026-11-30T15:00:00.000Z",
                    by: { profile: "dogfooding-miles" },
                  },
                  replies: 140,
                  last: {
                    id: "msg_old_root_evicted_141",
                    channel: "hq/dogfooding",
                    re: "msg_old_root_evicted",
                    text: "@hq2/expect2-lead fresh reply mentioning only jerry",
                    createdAt: "2026-12-02T11:59:50.000Z",
                    by: { profile: "dogfooding-trane" },
                  },
                },
              ],
              cursor: "cur_2",
            }),
            stderr: "",
          };
        }

        // Step 2 (5 minutes later -> isFullSync with --limit 500): returns 18h-old, 6h-old, and 2m-old unseen messages
        expect(args).toContain("--limit");
        return {
          stdout: JSON.stringify({
            threads: [
              {
                message: {
                  id: "msg_stale_18h",
                  channel: "hq/dogfooding",
                  text: "@hq2/dogfooding-merl 18h old handoff",
                  createdAt: "2026-12-01T18:00:00.000Z",
                  by: { profile: "hq2" },
                },
                replies: 0,
                last: null,
              },
              {
                message: {
                  id: "msg_stale_6h",
                  channel: "hq/dogfooding",
                  text: "@hq2/dogfooding-merl 6h old report",
                  createdAt: "2026-12-02T06:00:00.000Z",
                  by: { profile: "dogfooding-miles" },
                },
                replies: 0,
                last: null,
              },
              {
                message: {
                  id: "msg_fresh_2m",
                  channel: "hq/dogfooding",
                  text: "@hq2/dogfooding-merl genuinely new message 2m ago",
                  createdAt: "2026-12-02T12:03:00.000Z",
                  by: { profile: "dogfooding-miles" },
                },
                replies: 0,
                last: null,
              },
            ],
            cursor: "cur_3",
          }),
          stderr: "",
        };
      },
    });

    // Simulate daemon restart with persisted cursor and partial seen IDs (old IDs evicted)
    router.setCursor("cur_1");
    router.seedSeenMessageIds(["msg_some_recent_id"]);

    // 1. Incremental poll: wakes ONLY jerry (fresh reply), NOT merl (2-day-old evicted root)!
    const r1 = await router.pollOnce([merl, jerry], [team], t0);
    expect(r1.wakeups.map((w) => w.sessionId)).toEqual(["s-jerry"]);
    expect(r1.lastMessageAt).toBe("2026-12-02T11:59:50.000Z");
    // Root author participation was still recorded for future human replies
    expect(router.hasThreadParticipants("msg_old_root_evicted")).toBe(true);

    // 2. Full sync 5+ minutes later: wakes ONLY merl on msg_fresh_2m, ignoring 18h & 6h stale messages!
    const r2 = await router.pollOnce([merl, jerry], [team], t0 + 5 * 60_000 + 5_000);
    expect(r2.wakeups).toHaveLength(1);
    expect(r2.wakeups[0]!.sessionId).toBe("s-merl");
    expect(r2.wakeups[0]!.event.threadId).toBe("msg_fresh_2m");
    expect(router.getSeenMessageIds(2000)).toEqual(
      expect.arrayContaining(["msg_stale_18h", "msg_stale_6h", "msg_fresh_2m"]),
    );
  });

  it("still delivers messages posted during daemon downtime on incremental --after poll using persisted watermark", async () => {
    const team: Team = {
      id: "t-dogfood",
      name: "dogfooding",
      boardChannel: "hq/dogfooding",
      createdAt: "2026-12-01T14:00:00Z",
    };
    const merl = makeSession({
      id: "s-merl",
      name: "merl",
      teamId: team.id,
      boardProfile: "dogfooding-merl",
    });

    const router = new BoardRouter({
      runner: async () => ({
        stdout: JSON.stringify({
          threads: [
            {
              message: {
                id: "msg_during_downtime",
                channel: "hq/dogfooding",
                text: "@hq2/dogfooding-merl posted 1h ago while hq2d was offline",
                createdAt: "2026-12-02T11:00:00.000Z",
                by: { profile: "dogfooding-miles" },
              },
              replies: 0,
              last: null,
            },
            {
              message: {
                id: "msg_ancient_before_watermark",
                channel: "hq/dogfooding",
                text: "@hq2/dogfooding-merl from yesterday before watermark",
                createdAt: "2026-12-01T16:00:00.000Z",
                by: { profile: "dogfooding-miles" },
              },
              replies: 0,
              last: null,
            },
          ],
          cursor: "cur_after_downtime",
        }),
        stderr: "",
      }),
    });

    // Daemon went down at 10:00Z and came back at 12:00Z
    router.setCursor("cur_before_downtime");
    router.setLastMessageAt("2026-12-02T10:00:00.000Z");
    router.seedSeenMessageIds(["msg_before_downtime"]);

    const res = await router.pollOnce([merl], [team], Date.parse("2026-12-02T12:00:00.000Z"));
    expect(res.wakeups).toHaveLength(1);
    expect(res.wakeups[0]!.event.threadId).toBe("msg_during_downtime");
  });

  it("inlines triggering message text/author/id in wakeup events and prompts", () => {
    const team: Team = {
      id: "t1",
      name: "billing",
      boardChannel: "hq/billing",
      createdAt: "2026-12-03T10:00:00Z",
    };
    const jerry = makeSession({ id: "s2", name: "jerry", teamId: "t1", boardProfile: "billing-jerry" });
    const router = new BoardRouter();
    const wakeups = router.evaluateWakeups(
      [
        {
          id: "msg_abc_12",
          threadId: "msg_abc_1",
          channel: "hq/billing",
          text: "@hq2/billing-jerry please check line 42 of billing.ts",
          createdAt: "2026-12-03T10:05:00.000Z",
          by: { profile: "billing-miles" },
        },
      ],
      [jerry],
      [team],
    );

    expect(wakeups).toHaveLength(1);
    const ev = wakeups[0]!.event;
    expect(ev.messageId).toBe("msg_abc_12");
    expect(ev.messages).toEqual([
      {
        id: "msg_abc_12",
        author: "billing-miles",
        createdAt: "2026-12-03T10:05:00.000Z",
        text: "@hq2/billing-jerry please check line 42 of billing.ts",
      },
    ]);

    const prompt = formatWakeupPrompt(ev, "--scope acme --name eng");
    expect(prompt).toContain("[billing-miles · msg_abc_12 · 2026-12-03T10:05:00.000Z]");
    expect(prompt).toContain("@hq2/billing-jerry please check line 42 of billing.ts");
    expect(prompt).toContain('hq2 board reply msg_abc_1 "..."');
    expect(prompt).toContain("hq2 board read msg_abc_1 --tail 10");
    expect(prompt).toContain("vercel board read msg_abc_1 --scope acme --name eng");
  });

  it("caches resolved BOARD_URL from whoami, injects VERCEL_TELEMETRY_DISABLED, and omits --scope/--name on internal CLI calls", async () => {
    const resolvedUrl =
      "https://api.vercel.com/v1/messageboard/boards/brd_12345678-1234-1234-1234-1234567890ab?teamId=team_abc";
    const calls: Array<{ args: string[]; env?: Record<string, string | undefined> }> = [];
    const router = new BoardRouter({
      boardConfig: { scope: "acme", name: "eng" },
      useDirectHttp: false,
      runner: async (_cmd, args, opts) => {
        calls.push({ args, env: opts?.env });
        if (args[0] === "board" && args[1] === "whoami") {
          return { stdout: JSON.stringify({ board: resolvedUrl }), stderr: "" };
        }
        if (args[0] === "board" && args[1] === "channels") {
          return { stdout: JSON.stringify({ channels: [{ path: "general" }] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // Before whoami: cliFlags still include --scope and --name
    expect(router.getResolvedTarget().cliFlags).toEqual(["--scope", "acme", "--name", "eng"]);
    expect(router.getResolvedTarget().env.VERCEL_TELEMETRY_DISABLED).toBe("1");

    await router.checkWhoami();
    const targetAfter = router.getResolvedTarget();
    expect(targetAfter.boardUrl).toBe(resolvedUrl);
    expect(targetAfter.env.BOARD_URL).toBe(resolvedUrl);
    expect(targetAfter.env.VERCEL_TELEMETRY_DISABLED).toBe("1");
    // Internal CLI calls drop --scope/--name so Vercel CLI skips team resolution
    expect(targetAfter.cliFlags).toEqual([]);
    // Display/compat flags stay preserved
    expect(targetAfter.flags).toEqual(["--scope", "acme", "--name", "eng"]);

    await router.listChannels();
    expect(calls[1]!.args).toEqual(["board", "channels", "--json"]);
    expect(calls[1]!.env?.BOARD_URL).toBe(resolvedUrl);
  });

  it("uses direct Vercel Messageboard HTTPS API for fast tail read, post, reply, conflict propagation, and falls back to CLI on error", async () => {
    const boardUrl =
      "https://api.vercel.com/v1/messageboard/boards/brd_656e456b-2efe-42b7-a576-743e6fa08f54?teamId=team_123";
    const uuid = "d4a445ad-fc98-444f-b07d-41ee0a29f7b9";
    const rootId = `msg_${uuid}_1`;
    const fetchCalls: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    const cliCalls: string[][] = [];
    let failHttp = false;

    const router = new BoardRouter({
      boardConfig: { url: boardUrl },
      tokenProvider: () => "tok_test_123",
      runner: async (_cmd, args) => {
        cliCalls.push(args);
        if (args[0] === "board" && args[1] === "post") {
          return {
            stdout: JSON.stringify({
              message: {
                id: "msg_cli_fallback_1",
                channel: "hq/demo",
                text: "fallback post",
                createdAt: "2026-12-03T10:15:00.000Z",
                by: { profile: "demo-miles" },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        fetchCalls.push({ url, method, headers, body });

        if (failHttp) {
          return new Response(JSON.stringify({ error: "upstream error" }), { status: 500 });
        }

        if (method === "GET" && url.includes("/channels")) {
          return new Response(
            JSON.stringify({ channels: [{ id: "chn_1", name: "hq/demo" }] }),
            { status: 200 },
          );
        }
        if (method === "GET" && url.includes(`/threads/thr_${uuid}/messages`) && url.includes("order=desc")) {
          return new Response(
            JSON.stringify({
              messages: [
                {
                  id: `msg_${uuid}_60`,
                  threadId: `thr_${uuid}`,
                  sequence: 60,
                  text: "latest reply",
                  createdAt: 1796290724675,
                  createdBy: { profile: { name: "demo-jerry" } },
                },
                {
                  id: `msg_${uuid}_59`,
                  threadId: `thr_${uuid}`,
                  sequence: 59,
                  text: "second latest",
                  createdAt: 1796290700000,
                  createdBy: { profile: { name: "demo-miles" } },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (method === "GET" && url.includes(`/threads/thr_${uuid}/messages`) && url.includes("limit=1")) {
          return new Response(
            JSON.stringify({
              messages: [
                {
                  id: rootId,
                  threadId: `thr_${uuid}`,
                  sequence: 1,
                  text: "thread root",
                  createdAt: 1796286893712,
                  createdBy: { principal: { userId: "usr_human" } },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (method === "GET" && url.includes(`/threads/thr_${uuid}?`)) {
          return new Response(
            JSON.stringify({
              thread: { id: `thr_${uuid}`, channelId: "chn_1", messageCount: 60 },
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.includes(`/threads/thr_${uuid}/messages`)) {
          if (body?.after === 58) {
            return new Response(JSON.stringify({ message: "Conflict: newer messages exist" }), {
              status: 409,
            });
          }
          return new Response(
            JSON.stringify({
              message: {
                id: `msg_${uuid}_61`,
                threadId: `thr_${uuid}`,
                sequence: 61,
                text: body?.text,
                createdAt: 1796290800000,
                createdBy: { profile: { name: headers["x-board-profile"] } },
              },
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.includes("/threads?")) {
          return new Response(
            JSON.stringify({
              message: {
                id: `msg_11111111-1111-1111-1111-111111111111_1`,
                sequence: 1,
                channel: body?.channel,
                text: body?.text,
                createdAt: 1796290900000,
                createdBy: { profile: { name: headers["x-board-profile"] } },
              },
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });

    // 1. Tail read uses direct HTTP without spawning vercel CLI
    const thread = await router.readThread(rootId, { tail: 2 });
    expect(cliCalls).toHaveLength(0);
    expect(thread).not.toBeNull();
    expect(thread!.root.id).toBe(rootId);
    expect(thread!.root.channel).toBe("hq/demo");
    expect(thread!.replies.map((r) => r.id)).toEqual([`msg_${uuid}_59`, `msg_${uuid}_60`]);
    expect(thread!.truncated).toBe(true);
    expect(thread!.totalReplies).toBe(59);

    // 2. Direct reply sends x-board-profile and replyTo when targeting a non-root message
    const reply = await router.replyToThread({
      threadId: `msg_${uuid}_60`,
      text: "@hq2/demo-jerry ack",
      asProfile: "demo-miles",
    });
    expect(cliCalls).toHaveLength(0);
    expect(reply?.id).toBe(`msg_${uuid}_61`);
    expect(reply?.by?.profile).toBe("demo-miles");
    const replyCall = fetchCalls.find((c) => c.method === "POST" && c.url.includes("/messages"));
    expect(replyCall?.headers["x-board-profile"]).toBe("demo-miles");
    expect((replyCall?.body as Record<string, unknown>)?.replyTo).toBe(60);

    // 3. HTTP 409 conflict with --after propagates instead of silently falling back
    await expect(
      router.replyToThread({
        threadId: rootId,
        text: "race reply",
        asProfile: "demo-miles",
        after: `msg_${uuid}_58`,
      }),
    ).rejects.toThrow(/Conflict/i);
    expect(cliCalls).toHaveLength(0);

    // 4. Direct post sends channel, text, labels, and x-board-profile
    const posted = await router.postMessage({
      channel: "hq/demo",
      text: "hello direct",
      asProfile: "demo-miles",
      labels: { kind: "status" },
    });
    expect(cliCalls).toHaveLength(0);
    expect(posted?.id).toBe("msg_11111111-1111-1111-1111-111111111111_1");
    expect(posted?.channel).toBe("hq/demo");

    // 5. Seamless fallback to CLI runner when direct HTTP fails (500)
    failHttp = true;
    const fallback = await router.postMessage({
      channel: "hq/demo",
      text: "fallback post",
      asProfile: "demo-miles",
    });
    expect(cliCalls).toHaveLength(1);
    expect(fallback?.id).toBe("msg_cli_fallback_1");
  });

  it("preserves principal.userId in by.handle and principal.username in by.name when both are present on HTTP reads (astra 953)", async () => {
    const accountId = "Aa12Bb34Cc56Dd78Ee90Ff12";
    const otherId = "Gg12Hh34Ii56Jj78Kk90Ll12";
    const rootId = "msg_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee_1";
    const raw = [
      { id: rootId, sequence: 1, text: "Review" },
      {
        id: "r1",
        sequence: 2,
        text: "Original author",
        createdBy: { principal: { userId: accountId, username: "former-reader" } },
      },
      {
        id: "r2",
        sequence: 3,
        text: "Another author",
        createdBy: { principal: { userId: otherId, username: "current-reader" } },
      },
    ];
    const client = new DirectBoardHttpClient({
      fetchImpl: (async () => Response.json({ messages: raw })) as unknown as typeof fetch,
    });
    const thread = await client.readThread(
      "https://example.test/v1/messageboard/boards/brd_fixture",
      "fixture",
      rootId,
      { cachedChannel: "hq/demo" },
    );
    expect(thread).toBeTruthy();
    expect(thread!.replies.map((r) => r.by?.handle)).toEqual([accountId, otherId]);
    expect(thread!.replies.map((r) => r.by?.name)).toEqual(["former-reader", "current-reader"]);

    // Also prefers principal.userId when mixed payloads include readable author.handle or by.handle (astra 958)
    for (const source of ["principal", "author", "by"] as const) {
      const mixed = {
        id: rootId,
        text: "Ready for review",
        createdBy: { principal: { userId: accountId, username: "reader-one" } },
        ...(source === "principal" ? {} : { [source]: { handle: "reader-one", name: "Reader One" } }),
      };
      const mixedClient = new DirectBoardHttpClient({
        fetchImpl: (async () => Response.json({ messages: [mixed] })) as unknown as typeof fetch,
      });
      const mixedThread = await mixedClient.readThread(
        "https://example.test/v1/messageboard/boards/brd_fixture",
        "fixture",
        rootId,
        { cachedChannel: "hq/core" },
      );
      expect(mixedThread?.root.by?.handle).toBe(accountId);
      expect(mixedThread?.root.by?.name).toBe(source === "principal" ? "reader-one" : "Reader One");
    }
  });
});

class AutoAckProtocolChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly receivedMessages: string[] = [];

  constructor() {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { message?: { content?: string } };
          if (parsed.message?.content) {
            this.receivedMessages.push(parsed.message.content);
          }
        } catch {
          // ignore
        }
        queueMicrotask(() => {
          this.stdout.write(
            `${JSON.stringify({
              type: "result",
              subtype: "success",
              session_id: "claude-sid-chatter",
              result: "ack",
            })}\n`,
          );
        });
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("close", 0, null);
    return true;
  }
}

function makeFakeTmux(hq2Home: string): TmuxController {
  return {
    ensureConfig: () => join(hq2Home, "tmux.conf"),
    listSessions: async () => [],
    hasSession: async () => false,
    createSession: async () => {},
    killSession: async () => {},
    capturePane: async () => "",
    sendText: async () => {},
    sendKey: async () => {},
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
  } as unknown as TmuxController;
}

describe("Per-message chatter breaker, resets on progress & structured board.wake logging", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function createChatterDaemonHarness(options?: { chatterMaxWakeups?: number; chatterWindowMs?: number }) {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-chatter-wake-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const threadChannels = new Map<string, string>();
    const pollQueue: BoardMessage[] = [];
    let msgSeq = 1;

    const boardRouter = new BoardRouter({
      boardConfig: { scope: "acme", name: "hq2" },
      chatterMaxWakeups: options?.chatterMaxWakeups ?? 8,
      chatterWindowMs: options?.chatterWindowMs ?? 5 * 60_000,
      runner: async (_cmd, args) => {
        const sub = args[1];
        if (sub === "post") {
          const channel = args[2]!;
          const text = args[3]!;
          const asIdx = args.indexOf("--as");
          const asProfile = asIdx >= 0 ? args[asIdx + 1] : undefined;
          const id = `msg_post_${msgSeq++}`;
          threadChannels.set(id, channel);
          return {
            stdout: JSON.stringify({
              id,
              channel,
              text,
              createdAt: new Date().toISOString(),
              by: asProfile ? { profile: asProfile } : { handle: "operator" },
            }),
            stderr: "",
          };
        }
        if (sub === "reply") {
          const threadId = args[2]!;
          const text = args[3]!;
          const asIdx = args.indexOf("--as");
          const asProfile = asIdx >= 0 ? args[asIdx + 1] : undefined;
          const channel = threadChannels.get(threadId) ?? "hq/improve";
          const id = `msg_reply_${msgSeq++}`;
          return {
            stdout: JSON.stringify({
              id,
              channel,
              threadId,
              parentId: threadId,
              text,
              createdAt: new Date().toISOString(),
              by: asProfile ? { profile: asProfile } : { handle: "operator" },
            }),
            stderr: "",
          };
        }
        if (sub === "read") {
          const targetArg = args[2];
          if (targetArg && !targetArg.startsWith("-") && threadChannels.has(targetArg)) {
            const ch = threadChannels.get(targetArg)!;
            return {
              stdout: JSON.stringify({
                message: {
                  id: targetArg,
                  channel: ch,
                  text: "Root thread",
                  re: null,
                  replyTo: null,
                  labels: {},
                  by: { actor: "operator", profile: null },
                  author: { handle: "operator", name: "operator" },
                  createdAt: new Date().toISOString(),
                },
                replies: [],
                cursor: "cur_thread",
              }),
              stderr: "",
            };
          }
          const batch = pollQueue.splice(0);
          return {
            stdout: JSON.stringify({
              messages: batch.map((m) => ({
                id: m.id,
                channel: m.channel,
                re: m.threadId ?? m.parentId ?? null,
                text: m.text,
                createdAt: m.createdAt,
                by: m.by?.profile
                  ? { actor: `u+${m.by.profile}`, profile: m.by.profile }
                  : { actor: m.by?.handle ?? "operator", profile: null },
                author: m.by?.profile
                  ? { handle: `operator/${m.by.profile}`, name: m.by.profile }
                  : { handle: m.by?.handle ?? "operator", name: m.by?.name ?? "operator" },
              })),
              cursor: batch.at(-1)?.id ?? "cur_seed",
            }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const childrenBySession = new Map<string, AutoAckProtocolChild>();
    const protocolSpawner: SpawnProcessFn = (_cmd, _args, spawnOpts) => {
      const sid = spawnOpts.env?.HQ2_SESSION_ID ?? `anon_${childrenBySession.size}`;
      const child = new AutoAckProtocolChild();
      childrenBySession.set(sid, child);
      return child as unknown as ChildProcess;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(hq2Home),
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      spawnProtocolProcess: protocolSpawner,
    });
    cleanups.push(async () => {
      await daemon.shutdown({ stopSessions: true }).catch(() => {});
    });

    return { hq2Home, daemon, boardRouter, threadChannels, pollQueue, childrenBySession };
  }

  it("counts 4-agent multi-mention handoffs per message (not per recipient): 4 x 3 recipients = 12 wakeups with default limit 8 -> zero drops", () => {
    const team: Team = {
      id: "t-improve",
      name: "hq2-improve",
      templateName: "jam",
      boardChannel: "hq/hq2-improve",
      createdAt: "2026-12-12T09:00:00Z",
    };
    const neon = makeSession({ id: "s-neon", name: "neon", teamId: team.id, boardProfile: "hq2-improve-neon" });
    const fable = makeSession({ id: "s-fable", name: "fable", teamId: team.id, boardProfile: "hq2-improve-fable" });
    const astra = makeSession({ id: "s-astra", name: "astra", teamId: team.id, boardProfile: "hq2-improve-astra" });
    const nova = makeSession({ id: "s-nova", name: "nova", teamId: team.id, boardProfile: "hq2-improve-nova" });
    const sessions = [neon, fable, astra, nova];

    // Default chatterMaxWakeups=8, chatterWindowMs=5m
    const router = new BoardRouter();
    const now = 10_000_000;
    const handoffs: BoardMessage[] = [
      {
        id: "msg_50",
        channel: "hq/hq2-improve",
        threadId: "th_batch_b",
        text: "Batch B kickoff @fable @astra @nova",
        createdAt: new Date(now).toISOString(),
        by: { profile: "hq2-improve-neon" },
      },
      {
        id: "msg_51",
        channel: "hq/hq2-improve",
        threadId: "th_batch_b",
        text: "Spec drafted @neon @astra @nova",
        createdAt: new Date(now + 10_000).toISOString(),
        by: { profile: "hq2-improve-fable" },
      },
      {
        id: "msg_52",
        channel: "hq/hq2-improve",
        threadId: "th_batch_b",
        text: "Implementation pushed @neon @fable @nova",
        createdAt: new Date(now + 20_000).toISOString(),
        by: { profile: "hq2-improve-astra" },
      },
      {
        id: "msg_54",
        channel: "hq/hq2-improve",
        threadId: "th_batch_b",
        text: "Review sign-off @neon @fable @astra",
        createdAt: new Date(now + 30_000).toISOString(),
        by: { profile: "hq2-improve-nova" },
      },
    ];

    const res = router.evaluateWakeupsDetailed(handoffs, sessions, [team], now + 30_000);
    expect(res.wakeups).toHaveLength(12);
    expect(res.suppressed).toEqual([]);
    expect(router.isChannelChatterTripped("hq/hq2-improve", now + 30_000)).toBe(false);
  });

  it("trips chatter_limit on 9th back-to-back agent message in 5m, emits suppressedSessionIds + reason, and logs structured WARN in hq2d.log", async () => {
    const { hq2Home, daemon, boardRouter, threadChannels, pollQueue } = createChatterDaemonHarness();
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({ name: "improve", cwd: hq2Home, slots: [] });
    const neon = await daemon.createSession({
      name: "neon",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "improve-neon",
    });
    const fable = await daemon.createSession({
      name: "fable",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "improve-fable",
    });
    const astra = await daemon.createSession({
      name: "astra",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "improve-astra",
    });

    const threadId = "msg_loop_root";
    threadChannels.set(threadId, team.boardChannel);
    boardRouter.setCursor("cur_seed");
    boardRouter.seedSeenMessageIds(["cur_seed"]);

    const now = Date.now();
    // 9 rapid back-to-back agent messages in the same 5m window (default chatterMaxWakeups = 8)
    for (let i = 1; i <= 9; i++) {
      const fromAstra = i % 2 === 1;
      pollQueue.push({
        id: `msg_loop_${i}`,
        channel: team.boardChannel,
        threadId,
        text: fromAstra
          ? `@neon @fable secret-body-should-never-log ping ${i}`
          : `@astra secret-body-should-never-log pong ${i}`,
        createdAt: new Date(now + i * 1_000).toISOString(),
        by: { profile: fromAstra ? astra.boardProfile : neon.boardProfile },
      });
    }

    const pollRes = await daemon.pollBoardOnce(now + 10_000);
    // Messages 1..8 produce wakeups (4 messages * 2 + 4 messages * 1 = 12 wakeups); message 9 is suppressed!
    expect(pollRes.wakeups).toHaveLength(12);
    expect(pollRes.suppressed).toHaveLength(1);
    expect(pollRes.suppressed![0]).toMatchObject({
      messageId: "msg_loop_9",
      threadId,
      channel: team.boardChannel,
      author: astra.boardProfile,
      sessionIds: expect.arrayContaining([neon.id, fable.id]),
      reason: "chatter_limit",
    });
    expect(pollRes.suppressed![0]!.sessionIds).toHaveLength(2);

    const logContent = readFileSync(getDaemonLogPath(hq2Home), "utf8");
    // Structured INFO line for normal wakeups and WARN line for the 9th suppressed message
    expect(logContent).toContain("[INFO] [board.wake]");
    expect(logContent).toContain("msgId=msg_loop_1");
    expect(logContent).toContain("[WARN] [board.wake]");
    expect(logContent).toContain("msgId=msg_loop_9");
    expect(logContent).toContain(`threadId=${threadId}`);
    expect(logContent).toContain(`channel=${team.boardChannel}`);
    expect(logContent).toContain(`author=${astra.boardProfile}`);
    expect(logContent).toContain("wakeCount=0");
    expect(logContent).toContain("suppressed=2");
    expect(logContent).toContain("reason=chatter_limit");
    // Never leak message bodies into hq2d.log!
    expect(logContent).not.toContain("secret-body-should-never-log");
  });

  it("resets channel chatter counter on authorized human reply, artifact publish/revise, Living Page commit, and helper pass completion", async () => {
    const { hq2Home, daemon, boardRouter, threadChannels, pollQueue } = createChatterDaemonHarness({
      chatterMaxWakeups: 2,
      chatterWindowMs: 5 * 60_000,
    });
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({ name: "improve", cwd: hq2Home, slots: [] });
    const neon = await daemon.createSession({
      name: "neon",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "improve-neon",
    });
    const fable = await daemon.createSession({
      name: "fable",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "improve-fable",
    });
    const threadId = "msg_reset_root";
    threadChannels.set(threadId, team.boardChannel);
    boardRouter.setCursor("cur_seed");
    boardRouter.seedSeenMessageIds(["cur_seed"]);

    const tripChatter = async (tag: string) => {
      const r1 = await daemon.replyBoardThread(threadId, `@fable ${tag} 1`, { asProfile: neon.boardProfile });
      expect(r1?.hq2Delivery?.suppressedSessionIds).toBeUndefined();
      const r2 = await daemon.replyBoardThread(threadId, `@neon ${tag} 2`, { asProfile: fable.boardProfile });
      expect(r2?.hq2Delivery?.suppressedSessionIds).toBeUndefined();
      expect(boardRouter.isChannelChatterTripped(team.boardChannel)).toBe(true);
    };

    // (a) Direct human reply resets channel chatter so next agent handoff wakes immediately
    await tripChatter("before-human");
    await daemon.replyBoardThread(threadId, "Looks good, keep going");
    expect(boardRouter.isChannelChatterTripped(team.boardChannel)).toBe(false);
    const afterHuman = await daemon.replyBoardThread(threadId, "@fable continuing after human", {
      asProfile: neon.boardProfile,
    });
    expect(afterHuman?.hq2Delivery?.suppressedSessionIds).toBeUndefined();
    expect(
      (afterHuman?.hq2Delivery?.deliveredSessionIds.length ?? 0) +
        (afterHuman?.hq2Delivery?.queuedSessionIds.length ?? 0),
    ).toBeGreaterThan(0);

    // (a2) Polled authorized human reply also resets channel chatter
    boardRouter.resetChannelChatter(team.boardChannel);
    await tripChatter("before-poll-human");
    pollQueue.push({
      id: "msg_poll_human_1",
      channel: team.boardChannel,
      threadId,
      text: "Human poll reply",
      createdAt: new Date().toISOString(),
      by: { handle: "operator" },
    });
    await daemon.pollBoardOnce(Date.now());
    expect(boardRouter.isChannelChatterTripped(team.boardChannel)).toBe(false);

    // (b) Publishing/revising an artifact in the channel resets channel chatter
    await tripChatter("before-artifact");
    const pub = await daemon.publishArtifact({
      callerSessionId: neon.id,
      author: neon.boardProfile!,
      conversationId: `team:${team.id}`,
      channel: team.boardChannel,
      threadId,
      title: "Fix summary",
      summary: "Per-message chatter accounting",
      texts: [{ name: "notes.md", content: "# Notes\nClean fix" }],
    });
    expect(pub.artifact.ref).toBeTruthy();
    expect(boardRouter.isChannelChatterTripped(team.boardChannel)).toBe(false);

    // (c) Living Page commit in a thread in the channel resets channel chatter
    await tripChatter("before-page-commit");
    const pageReceipt = await daemon.pageStore.pageApply(
      {
        actorId: neon.boardProfile!,
        kind: "agent",
        handle: neon.boardProfile!,
        displayName: neon.name,
      },
      {
        threadBinding: {
          workspaceId: "default",
          source: team.boardChannel,
          threadId,
          teamId: team.id,
        },
        opId: "op_reset_chatter_1",
        ops: [{ op: "propose_block", key: "k1", block: { type: "paragraph", text: "Updated plan" } }],
      },
    );
    expect(pageReceipt.ok).toBe(true);
    expect(boardRouter.isChannelChatterTripped(team.boardChannel)).toBe(false);

    // (e) Unauthorized external human reply does NOT reset channel chatter
    await tripChatter("before-unauth-human");
    const unauthRes = boardRouter.evaluateWakeupsDetailed(
      [
        {
          id: "msg_unauth_ext_1",
          channel: team.boardChannel,
          threadId,
          text: "@fable external stranger message",
          createdAt: new Date().toISOString(),
          by: { handle: "stranger-external", actor: "slack:U_STRANGER" },
        },
      ],
      daemon.getSnapshot().sessions,
      daemon.getSnapshot().teams,
      Date.now(),
      {
        groups: [],
        removedGroupChannels: [],
        pointPersonByConversation: {},
        removedThreadGuests: {},
        authorizedHumanIds: new Set(["operator"]),
        requireAuthorizedHuman: true,
      },
    );
    expect(unauthRes.wakeups).toHaveLength(0);
    expect(boardRouter.isChannelChatterTripped(team.boardChannel)).toBe(true);
    boardRouter.resetChannelChatter(team.boardChannel);

    // (d) Ephemeral helper completing a pass for a thread in the channel resets channel chatter
    await tripChatter("before-helper-pass");
    const fakeHelper: AgentSession = {
      id: "work-helper-1",
      name: "w123456",
      kind: "work",
      teamId: team.id,
      host: "local",
      harness: "claude",
      settings: {},
      cwd: hq2Home,
      tmuxSession: "hq2-work-1",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      work: {
        workId: "w123456",
        ownerSessionId: neon.id,
        ownerName: neon.name,
        threadId,
        channel: team.boardChannel,
        title: "Investigate chatter",
        brief: "Fix chatter",
        worktreePath: hq2Home,
        branch: "hq2-work/w123456",
        baseRef: "main",
        state: "running",
        subagentsAllowed: true,
        passSeq: 1,
        activePass: {
          passSeq: 1,
          requesterSessionId: neon.id,
          requesterKind: "agent",
          requesterName: neon.name,
          issueThreadId: threadId,
          acceptedAt: new Date().toISOString(),
        },
      },
    };
    await (
      daemon as unknown as {
        handleWorkTurnCompleted(s: AgentSession, info?: { succeeded?: boolean }): Promise<void>;
      }
    ).handleWorkTurnCompleted(fakeHelper, { succeeded: true });
    expect(boardRouter.isChannelChatterTripped(team.boardChannel)).toBe(false);
  });

  it("surfaces suppressedSessionIds & suppressedReason on replyBoardThread hq2Delivery, CLI warning formatter, TUI toast, and onWakeupSuppressed callback", async () => {
    const { hq2Home, daemon, threadChannels } = createChatterDaemonHarness({
      chatterMaxWakeups: 1,
      chatterWindowMs: 5 * 60_000,
    });
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({ name: "improve", cwd: hq2Home, slots: [] });
    const neon = await daemon.createSession({
      name: "neon",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "improve-neon",
    });
    const fable = await daemon.createSession({
      name: "fable",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "improve-fable",
    });
    const astra = await daemon.createSession({
      name: "astra",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "improve-astra",
    });

    const threadId = "msg_cli_suppressed_root";
    threadChannels.set(threadId, team.boardChannel);

    // 1st agent reply consumes the single chatter slot (max=1)
    const first = await daemon.replyBoardThread(threadId, "@fable first handoff", {
      asProfile: neon.boardProfile,
    });
    expect(first?.hq2Delivery?.suppressedSessionIds).toBeUndefined();

    // 2nd agent reply mentioning @neon and @fable is suppressed by chatter_limit -> NEVER silent!
    const second = await daemon.replyBoardThread(threadId, "@neon @fable second handoff", {
      asProfile: astra.boardProfile,
    });
    expect(second?.hq2Delivery?.suppressedReason).toBe("chatter_limit");
    expect(second?.hq2Delivery?.suppressedSessionIds).toEqual(
      expect.arrayContaining([neon.id, fable.id]),
    );
    expect(second?.hq2Delivery?.suppressedSessionIds).toHaveLength(2);

    // CLI warning helper formats clear non-silent warning with teammate profiles
    const sessions = daemon.getSnapshot().sessions;
    const cliWarn = formatBoardWakeSuppressionWarning(second, sessions);
    expect(cliWarn).toContain("chatter_limit");
    expect(cliWarn).toContain("@improve-neon");
    expect(cliWarn).toContain("@improve-fable");

    // MCP board_reply also includes a clear warning + suppressedSessionIds when chatter-suppressed
    const mcpResult = await (
      daemon as unknown as {
        mcpServer: {
          executeTool(
            toolName: string,
            args: Record<string, unknown>,
            session: AgentSession,
          ): Promise<{ text: string; isError?: boolean }>;
        };
      }
    ).mcpServer.executeTool(
      "board_reply",
      { threadId, text: "@neon @fable mcp handoff while tripped" },
      astra,
    );
    const mcpPayload = JSON.parse(mcpResult.text) as BoardMessage & { warning?: string };
    expect(mcpPayload.hq2Delivery?.suppressedReason).toBe("chatter_limit");
    expect(mcpPayload.hq2Delivery?.suppressedSessionIds).toEqual(
      expect.arrayContaining([neon.id, fable.id]),
    );
    expect(mcpPayload.warning).toContain("chatter_limit");
    expect(mcpPayload.warning).toContain("@improve-neon");
    expect(mcpPayload.warning).toContain("@improve-fable");

    // TUI delivery toast also reflects suppression honestly
    const toast = formatDeliveryStatusToast(second?.hq2Delivery, sessions);
    expect(toast).toContain("chatter_limit");
    expect(toast).toContain("neon");
    expect(toast).toContain("fable");

    // Daemon log records structured WARN for immediate dispatch suppression too
    const logContent = readFileSync(getDaemonLogPath(hq2Home), "utf8");
    expect(logContent).toContain("[WARN] [board.wake]");
    expect(logContent).toContain("source=immediate");
    expect(logContent).toContain("suppressed=2");
    expect(logContent).toContain("reason=chatter_limit");

    // Direct onWakeupSuppressed callback fires on BoardRouter.evaluateWakeups
    const suppressedEvents: SuppressedWakeup[] = [];
    const callbackRouter = new BoardRouter({ chatterMaxWakeups: 1, chatterWindowMs: 60_000 });
    const now = 20_000_000;
    callbackRouter.evaluateWakeups(
      [
        {
          id: "cb_1",
          channel: team.boardChannel,
          threadId,
          text: "@fable msg 1",
          createdAt: new Date(now).toISOString(),
          by: { profile: neon.boardProfile },
        },
        {
          id: "cb_2",
          channel: team.boardChannel,
          threadId,
          text: "@neon @fable msg 2",
          createdAt: new Date(now + 1000).toISOString(),
          by: { profile: astra.boardProfile },
        },
      ],
      sessions,
      [team],
      now + 1000,
      {
        groups: [],
        removedGroupChannels: [],
        pointPersonByConversation: {},
        removedThreadGuests: {},
        onWakeupSuppressed: (s) => suppressedEvents.push(s),
      },
    );
    expect(suppressedEvents).toHaveLength(1);
    expect(suppressedEvents[0]).toMatchObject({
      messageId: "cb_2",
      reason: "chatter_limit",
      sessionIds: expect.arrayContaining([neon.id, fable.id]),
    });
  });
});
