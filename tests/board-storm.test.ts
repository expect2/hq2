import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter, defaultCommandRunner } from "../src/daemon/board-router.js";
import { createTrailingThrottle } from "../src/tui/throttle.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  vi.useRealTimers();
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("board CLI runner", () => {
  it("kills the whole process tree when a command times out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-runner-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const pidFile = join(dir, "grandchild.pid");
    const script = join(dir, "wrapper.sh");
    // Mimics the vercel CLI: a wrapper that starts a native child and waits on it.
    writeFileSync(script, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`, "utf8");
    chmodSync(script, 0o755);

    await expect(defaultCommandRunner(script, [], { timeoutMs: 1_500 })).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 200));

    expect(existsSync(pidFile)).toBe(true);
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    expect(isAlive(grandchild)).toBe(false);
  });

  it("returns stdout for a command that succeeds", async () => {
    const res = await defaultCommandRunner("/bin/echo", ["hello"], { timeoutMs: 5_000 });
    expect(res.stdout.trim()).toBe("hello");
  });

  it("rejects with the command's stderr when it exits non-zero", async () => {
    await expect(
      defaultCommandRunner("/bin/sh", ["-c", "echo nope >&2; exit 3"], { timeoutMs: 5_000 }),
    ).rejects.toThrow(/nope/);
  });
});

describe("board thread listing", () => {
  /** A team board: channel-less reads are refused, so listing fans out per channel. */
  function teamBoardRouter(options?: { threadListCacheMs?: number }) {
    const calls: string[][] = [];
    let releaseAll: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      releaseAll = r;
    });
    const router = new BoardRouter({
      ...options,
      runner: async (_cmd, args) => {
        calls.push(args);
        await gate;
        if (args[1] === "channels") {
          return { stdout: JSON.stringify({ channels: ["hq/a", "hq/b"] }), stderr: "" };
        }
        if (args[1] === "read" && args[2]?.startsWith("hq/")) {
          return { stdout: "[]", stderr: "" };
        }
        throw new Error("channel required on team boards");
      },
    });
    return { router, calls, release: () => releaseAll!() };
  }

  it("shares one in-flight listing between concurrent callers", async () => {
    const { router, calls, release } = teamBoardRouter();
    const first = router.listThreads();
    const second = router.listThreads();
    const third = router.listThreads();
    release();
    await Promise.all([first, second, third]);

    // One refused channel-less read, one channel listing, one read per channel.
    expect(calls).toHaveLength(4);
  });

  it("reuses a listing made moments ago", async () => {
    const { router, calls, release } = teamBoardRouter({ threadListCacheMs: 60_000 });
    release();
    await router.listThreads();
    const before = calls.length;
    await router.listThreads();
    expect(calls.length).toBe(before);
  });

  it("lists again once the reuse window has passed", async () => {
    const { router, calls, release } = teamBoardRouter({ threadListCacheMs: 0 });
    release();
    await router.listThreads();
    const before = calls.length;
    await router.listThreads();
    expect(calls.length).toBe(before * 2);
  });

  it("keeps listings for different channels separate", async () => {
    const { router, calls, release } = teamBoardRouter({ threadListCacheMs: 60_000 });
    release();
    await router.listThreads({ channel: "hq/a" });
    await router.listThreads({ channel: "hq/b" });
    expect(calls.map((a) => a[2])).toEqual(["hq/a", "hq/b"]);
  });
});

describe("TUI trailing throttle", () => {
  it("runs at once, then at most once more per interval", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const throttled = createTrailingThrottle(fn, 5_000);

    throttled();
    expect(fn).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i++) throttled();
    expect(fn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5_000);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(20_000);
    expect(fn).toHaveBeenCalledTimes(2);

    throttled();
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("drops a pending run once cancelled", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const throttled = createTrailingThrottle(fn, 5_000);
    throttled();
    throttled();
    throttled.cancel();
    vi.advanceTimersByTime(10_000);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
