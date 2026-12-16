import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NdjsonRpcPeer } from "../src/shared/rpc-stdio.js";

const updater = resolve(import.meta.dirname, "../src/cli/update-harnesses.ts");
let home: string;
let server: Server | undefined;
const sockets = new Set<Socket>();

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "hq2-vendor-")));
  writeFileSync(join(home, "run.ts"), `import { updateHarnesses } from ${JSON.stringify(updater)};
    try { if (!await updateHarnesses()) process.exitCode = 1; }
    catch (err) { console.error(err.message); process.exitCode = 1; }`);
});

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  if (server) await new Promise<void>(done => server!.close(() => done()));
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

function addHarness(name: string) {
  writeFileSync(join(home, name), `#!/bin/sh
    if [ "$1" = "--version" ]; then echo "v1"; exit 0; fi
    [ "$1" = "update" ] && [ "$PWD" = "$HOME" ] && [ -z "$GIT_DIR" ] || exit 91
    echo "${name}" >> "$HOME/calls"
    if [ "$FAIL_VENDOR" = "${name}" ]; then echo "use the vendor's package manager" >&2; exit 3; fi
  `, { mode: 0o755 });
}

async function run(extra: Record<string, string> = {}) {
  // The fixture PATH contains only fake vendor binaries. Even a broken filter cannot update a real CLI.
  const child = Bun.spawn([process.execPath, join(home, "run.ts")], {
    env: { HOME: home, HQ2_HOME: home, PATH: home, GIT_DIR: "/bogus", ...extra },
    stdout: "pipe", stderr: "pipe",
  });
  const [status, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { status, text: out + err };
}

it("uses native updaters without a daemon, skips absent CLIs and continues after a failure", async () => {
  for (const name of ["claude", "codex", "grok"]) addHarness(name);
  const result = await run({ FAIL_VENDOR: "codex" });
  expect(result.status).toBe(1);
  expect(result.text).toContain("agy: skipped (not installed)");
  expect(result.text).toContain("codex: update failed (exit 3)");
  expect(result.text).toContain("vendor's package manager");
  expect(readFileSync(join(home, "calls"), "utf8")).toBe("claude\ncodex\ngrok\n");
  expect(existsSync(join(home, "hq2d.sock"))).toBe(false);
});

it.each(["working", "waiting_for_input"])("protects %s and attached local sessions and permits idle persistent sessions", async status => {
  for (const name of ["claude", "codex", "agy", "grok"]) addHarness(name);
  server = createServer(socket => {
    sockets.add(socket);
    const peer = new NdjsonRpcPeer(socket, socket, {
      role: "server",
      onRequest(method) {
        if (method !== "snapshot") throw new Error("unexpected RPC");
        return { hostAlias: "desktop", sessions: [
          { host: "local", harness: "claude", status },
          { host: "desktop", harness: "codex", status: "completed", attachedClients: 1 },
          { host: "local", harness: "agy", status: "completed", desiredState: "running", attachedClients: 0 },
          { host: "local", harness: "grok", status: "stopped" },
          { host: "other-host", harness: "grok", status: "working" },
        ] };
      },
    });
    peer.sendHandshake({ version: "0.1.0", protocolVersion: 1, pid: process.pid, platform: process.platform, hostAlias: "desktop" });
    socket.on("close", () => peer.dispose());
  });
  await new Promise<void>((done, reject) => server!.once("error", reject).listen(join(home, "hq2d.sock"), done));
  const result = await run();
  expect(result.status, result.text).toBe(0);
  expect(result.text).toContain("claude: skipped (busy or attached local session)");
  expect(result.text).toContain("codex: skipped (busy or attached local session)");
  expect(readFileSync(join(home, "calls"), "utf8")).toBe("agy\ngrok\n");
});

it("leaves vendors alone when an existing daemon endpoint cannot be checked", async () => {
  addHarness("claude");
  writeFileSync(join(home, "hq2d.sock"), "");
  const result = await run();
  expect(result.status).toBe(1);
  expect(result.text).toContain("Could not check live hq2 sessions");
  expect(existsSync(join(home, "calls"))).toBe(false);
});
