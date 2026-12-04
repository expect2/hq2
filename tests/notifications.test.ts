import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hq2Daemon } from "../src/daemon/index.js";
import {
  generateNtfyTopic,
  mapPriorityToNtfy,
  sendNtfyNotification,
  type NotifyFetchFn,
} from "../src/daemon/notifications.js";
import { buildHq2SkillMarkdown } from "../src/daemon/skill-install.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentNotifyRequestResult,
  AgentNotifyResult,
  AgentSession,
  NotificationStatusSnapshot,
} from "../src/shared/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeFakeTmux(): TmuxController {
  return {
    listSessions: async () => [],
    hasSession: async () => false,
    createSession: async () => {},
    killSession: async () => {},
    sendText: async () => {},
    sendKey: async () => {},
    capturePane: async () => "",
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
    switchClient: async () => {},
  } as unknown as TmuxController;
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-1",
    name: "monk",
    host: "local",
    harness: "claude",
    settings: { permissions: "auto" },
    cwd: "/tmp",
    tmuxSession: "hq2-e2e-monk",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-02T10:00:00Z",
    lastActivityAt: "2026-12-02T10:00:00Z",
    ...overrides,
  };
}

describe("ntfy notification transport", () => {
  it("generates high-entropy topic names and posts properly formatted ntfy requests", async () => {
    const topic = generateNtfyTopic();
    expect(topic).toMatch(/^hq2-[0-9a-f]{24}$/);
    expect(mapPriorityToNtfy("low")).toBe("2");
    expect(mapPriorityToNtfy("normal")).toBe("3");
    expect(mapPriorityToNtfy("high")).toBe("4");
    expect(mapPriorityToNtfy("urgent")).toBe("5");

    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fakeFetch: NotifyFetchFn = async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    };

    await sendNtfyNotification({
      server: "https://ntfy.sh/",
      topic,
      token: "tk_secret",
      title: "[e2e/monk] Replay\ndone",
      message: "3/3 app bugs confirmed",
      priority: "high",
      tags: ["bell", "hq2"],
      fetchImpl: fakeFetch,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://ntfy.sh/${topic}`);
    expect(calls[0]?.headers.Title).toBe("[e2e/monk] Replay done");
    expect(calls[0]?.headers.Priority).toBe("4");
    expect(calls[0]?.headers.Tags).toBe("bell,hq2");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tk_secret");
    expect(calls[0]?.body).toBe("3/3 app bugs confirmed");
  });

  it("documents hq2 notify and hq2 notify request in the built-in agent skill", () => {
    const md = buildHq2SkillMarkdown();
    expect(md).toContain("hq2 notify");
    expect(md).toContain("hq2 notify request");
  });
});

describe("Hq2Daemon notification authorization, one-time TUI approval, and rate limiting", () => {
  it("prompts once in TUI on first unauthorized agent notify, permanently authorizes on allow, and delivers subsequent alerts immediately", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-notify-daemon-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const delivered: Array<{ url: string; title: string; body: string }> = [];
    const macosCalls: Array<{ title: string; message: string }> = [];

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      notifyFetch: async (url, init) => {
        delivered.push({ url, title: init.headers.Title ?? "", body: init.body });
        return { ok: true, status: 200 };
      },
      macosNotify: async (p) => {
        macosCalls.push(p);
        return true;
      },
    });
    cleanups.push(() => daemon.shutdown());

    // Inject team + two sessions (monk & dizzy)
    const internalState = (daemon as unknown as {
      state: { teams: Array<Record<string, unknown>>; sessions: AgentSession[] };
    }).state;
    internalState.teams.push({
      id: "team-e2e",
      name: "web-e2e-tests",
      boardChannel: "hq/web-e2e-tests",
      createdAt: new Date().toISOString(),
    });
    const monk = makeSession({
      id: "sess-monk",
      name: "monk",
      teamId: "team-e2e",
      boardProfile: "web-e2e-tests-monk",
    });
    const dizzy = makeSession({
      id: "sess-dizzy",
      name: "dizzy",
      teamId: "team-e2e",
      boardProfile: "web-e2e-tests-dizzy",
    });
    internalState.sessions.push(monk, dizzy);

    // 1. Setup notifications via RPC (auto-generates topic, max 2/hr for rate-limit testing)
    const setupSnap = (await daemon.handleRpcRequest("notify.setup", {
      maxPerHour: 2,
    })) as NotificationStatusSnapshot;
    expect(setupSnap.configured).toBe(true);
    expect(setupSnap.topic).toMatch(/^hq2-[0-9a-f]{24}$/);
    expect(setupSnap.maxPerHour).toBe(2);

    // 2. First unauthorized agent call blocks waiting for TUI approval
    const firstCallPromise = daemon.handleRpcRequest("agent.notify", {
      senderSessionId: monk.id,
      title: "Replay finished",
      message: "3/3 app bugs confirmed",
      priority: "high",
      authTimeoutMs: 5_000,
    }) as Promise<AgentNotifyResult>;

    await new Promise((r) => setTimeout(r, 15));
    const snapDuringWait = daemon.getSnapshot();
    expect(monk.status).toBe("waiting_for_input");
    expect(snapDuringWait.pendingNotificationAuthRequests).toHaveLength(1);
    const pendingReq = snapDuringWait.pendingNotificationAuthRequests![0]!;
    expect(pendingReq.sessionId).toBe(monk.id);
    expect(pendingReq.agentLabel).toBe("web-e2e-tests/monk");
    expect(delivered).toHaveLength(0);

    // 3. User presses [y] in TUI -> authorizes monk permanently & delivers waiting message
    await daemon.handleRpcRequest("notify.respondAuth", {
      requestId: pendingReq.id,
      decision: "allow",
    });
    const firstRes = await firstCallPromise;
    expect(firstRes.sent).toBe(true);
    expect(firstRes.authorizedNow).toBe(true);
    expect(firstRes.macosDelivered).toBe(true);
    expect(monk.notificationsAllowed).toBe(true);
    expect(monk.status).toBe("completed");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.title).toBe("[web-e2e-tests/monk] Replay finished");
    expect(macosCalls).toHaveLength(1);

    // 4. Second call from monk succeeds immediately with zero approval prompt!
    const secondRes = (await daemon.handleRpcRequest("agent.notify", {
      senderSessionId: monk.id,
      message: "Second alert",
    })) as AgentNotifyResult;
    expect(secondRes.sent).toBe(true);
    expect(secondRes.authorizedNow).toBeUndefined();
    expect(delivered).toHaveLength(2);

    // 5. Third normal-priority call within the hour hits per-agent rate limit (cap = 2)
    const thirdRes = (await daemon.handleRpcRequest("agent.notify", {
      senderSessionId: monk.id,
      message: "Third alert should rate limit",
    })) as AgentNotifyResult;
    expect(thirdRes.sent).toBe(false);
    expect(thirdRes.rateLimited).toBe(true);
    expect(delivered).toHaveLength(2);

    // 6. Unauthorized dizzy call denied in TUI -> does not send, stays unauthorized
    const dizzyPromise = daemon.handleRpcRequest("agent.notify", {
      senderSessionId: dizzy.id,
      message: "Unauthorized ping",
      authTimeoutMs: 5_000,
    }) as Promise<AgentNotifyResult>;
    await new Promise((r) => setTimeout(r, 15));
    const dizzyPending = daemon.getSnapshot().pendingNotificationAuthRequests?.[0];
    expect(dizzyPending?.sessionId).toBe(dizzy.id);

    await daemon.handleRpcRequest("notify.respondAuth", {
      requestId: dizzyPending!.id,
      decision: "deny",
    });
    const dizzyRes = await dizzyPromise;
    expect(dizzyRes.sent).toBe(false);
    expect(dizzyRes.denied).toBe(true);
    expect(dizzy.notificationsAllowed).toBeUndefined();
    expect(delivered).toHaveLength(2);

    // 7. Team-level pre-authorization & per-agent revocation
    await daemon.handleRpcRequest("notify.allow", { target: "web-e2e-tests" });
    expect(monk.notificationsAllowed).toBe(true);
    expect(dizzy.notificationsAllowed).toBe(true);

    await daemon.handleRpcRequest("notify.revoke", { target: "web-e2e-tests/monk" });
    expect(monk.notificationsAllowed).toBeUndefined();
    expect(dizzy.notificationsAllowed).toBe(true);
  });

  it("supports upfront pre-authorization via agent.notifyRequest without sending a push (and is idempotent once allowed)", async () => {
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-notify-req-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    const delivered: string[] = [];
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      notifyFetch: async (_url, init) => {
        delivered.push(init.body);
        return { ok: true, status: 200 };
      },
      macosNotify: async () => false,
    });
    cleanups.push(() => daemon.shutdown());

    const internalState = (daemon as unknown as { state: { sessions: AgentSession[] } }).state;
    const jerry = makeSession({ id: "sess-jerry", name: "jerry", title: "Expect2 Lead" });
    internalState.sessions.push(jerry);

    await daemon.handleRpcRequest("notify.setup", {});

    // 1. Pre-auth request pops TUI card and sends ZERO push notifications
    const reqPromise = daemon.handleRpcRequest("agent.notifyRequest", {
      senderSessionId: jerry.id,
      reason: "Alert Meir if a team gets stuck",
      authTimeoutMs: 5_000,
    }) as Promise<AgentNotifyRequestResult>;

    await new Promise((r) => setTimeout(r, 15));
    const pending = daemon.getSnapshot().pendingNotificationAuthRequests?.[0];
    expect(pending?.sessionId).toBe(jerry.id);
    expect(pending?.title).toBe("Pre-authorization request");
    expect(pending?.message).toContain("Alert Meir if a team gets stuck");
    expect(delivered).toHaveLength(0);

    await daemon.handleRpcRequest("notify.respondAuth", {
      requestId: pending!.id,
      decision: "allow",
    });
    const reqRes = await reqPromise;
    expect(reqRes.authorized).toBe(true);
    expect(reqRes.alreadyAuthorized).toBeUndefined();
    expect(jerry.notificationsAllowed).toBe(true);
    expect(delivered).toHaveLength(0);

    // 2. Second notifyRequest is immediately idempotent
    const reqAgain = (await daemon.handleRpcRequest("agent.notifyRequest", {
      senderSessionId: jerry.id,
      reason: "Another check",
    })) as AgentNotifyRequestResult;
    expect(reqAgain.authorized).toBe(true);
    expect(reqAgain.alreadyAuthorized).toBe(true);

    // 3. Later agent.notify delivers immediately without re-prompting
    const sendRes = (await daemon.handleRpcRequest("agent.notify", {
      senderSessionId: jerry.id,
      message: "Team stuck on PR #70",
    })) as AgentNotifyResult;
    expect(sendRes.sent).toBe(true);
    expect(delivered).toEqual(["Team stuck on PR #70"]);
  });
});
