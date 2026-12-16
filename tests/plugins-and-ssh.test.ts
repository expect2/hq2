import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import {
  installPlugin,
  loadPluginLockfile,
  scaffoldPluginStarter,
} from "../src/daemon/plugins/installer.js";
import { PluginHost } from "../src/daemon/plugins/plugin-host.js";
import { RemoteHostProxy } from "../src/daemon/ssh-host.js";
import { TmuxController } from "../src/daemon/tmux.js";
import { HQ2_DAEMON_HANDSHAKE_PREFIX, NdjsonRpcPeer } from "../src/shared/rpc-stdio.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe("GitHub/Git Plugin System (40-char SHA lock, permissions, custom harness & --link hot-reload)", () => {
  it("installs from a local Git repo with 40-char SHA pinning, enforces permission approval, registers a custom harness + CLI, and supports --link", async () => {
    const base = mkdtempSync(join(tmpdir(), "hq2-plug-"));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));

    const repoDir = join(base, "pi-plugin-repo");
    const hq2Home = join(base, "hq2-home");
    mkdirSync(join(repoDir, "src"), { recursive: true });

    writeFileSync(
      join(repoDir, "hq2-plugin.json"),
      JSON.stringify(
        {
          id: "pi-harness",
          name: "Pi Coding Agent",
          version: "0.2.0",
          host: "daemon",
          permissions: ["session-control"],
          server: "./src/server.ts",
          contributes: {
            harnesses: [{ id: "pi", name: "Pi Agent", binary: "pi" }],
            cli: [{ subcommand: "pi-ping", description: "Ping pi plugin" }],
          },
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(repoDir, "src", "server.ts"),
      `import { defineServerPlugin } from "@expect2/hq2-plugin/server";

export default defineServerPlugin((ctx) => {
  ctx.registerHarness({
    id: "pi",
    name: "Pi Agent",
    binary: "pi",
    buildStartCommand: (c) => ({ argv: ["pi", "--prompt", c.prompt ?? "hi"], env: { PI_HQ2: "1" } }),
    buildResumeCommand: (c) => ({ argv: ["pi", "--resume", c.session.harnessSessionId ?? "none"] }),
  });

  ctx.handleCli("pi-ping", async (args) => \`pong:\${args.join(",")}\`);
  ctx.registerRpc("version", () => ({ version: ctx.manifest.version }));
});
`,
    );

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial plugin"], { cwd: repoDir });
    const expectedSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir }).toString().trim();

    // 1. Without permission approval -> rejected!
    await expect(
      installPlugin(`file://${repoDir}`, { hq2Home, approvePermissions: false }),
    ).rejects.toThrow(/requests elevated permission.*session-control/i);

    // 2. With approval -> installs & pins exact 40-char SHA in lock.json!
    const installed = await installPlugin(`file://${repoDir}`, {
      hq2Home,
      approvePermissions: true,
    });
    expect(installed.entry.commitSha).toBe(expectedSha);
    expect(installed.entry.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(loadPluginLockfile(hq2Home).plugins["pi-harness"]?.commitSha).toBe(expectedSha);

    // 3. Load inside PluginHost -> custom harness & `hq2 x pi-ping` & plugin RPC work!
    const registry = new HarnessRegistry(hq2Home);
    const host = new PluginHost(
      registry,
      {
        listSessions: () => [],
        listTeams: () => [],
        wakeSession: async () => {},
        sendKeys: async () => {},
        spawnTeam: async () => {
          throw new Error("unused");
        },
        postBoard: async () => {},
      },
      { hq2Home },
    );
    cleanups.push(() => host.shutdown());
    await host.startAll();

    expect(registry.has("pi")).toBe(true);
    const builtStart = await host.buildPluginHarnessCommand("pi-harness", "pi", "start", {
      hq2SessionId: "s1",
      name: "miles",
      cwd: base,
      settings: {},
      prompt: "hello pi",
      isTeamSession: false,
      socketPath: "/tmp/s.sock",
    });
    expect(builtStart?.argv).toEqual(["pi", "--prompt", "hello pi"]);
    expect(builtStart?.env.PI_HQ2).toBe("1");

    const cliOut = await host.invokeCli("pi-ping", ["a", "b"]);
    expect(cliOut).toEqual({ exitCode: 0, stdout: "pong:a,b", stderr: "" });

    const rpcOut = await host.invokePluginRpc("pi-harness", "version", {});
    expect(rpcOut).toEqual({ version: "0.2.0" });

    // 4. Scaffold & install a linked plugin (--link)
    const linkedDir = join(base, "my-linked");
    scaffoldPluginStarter(linkedDir, "demo-link");
    const linkedRes = await installPlugin(linkedDir, {
      hq2Home,
      link: true,
      approvePermissions: true,
    });
    expect(linkedRes.entry.linked).toBe(true);
    await host.reloadPlugin("demo-link");
    const demoCli = await host.invokeCli("demo-link", ["test"]);
    expect(demoCli.stdout).toContain("demo-link: 0 session(s)");
  }, 60_000);
});

describe("Framing-safe stdio RPC & loopback remote host federation", () => {
  it("ignores pre-handshake MOTD lines and completes RPC over stdio", async () => {
    const c2s = new PassThrough();
    const s2c = new PassThrough();

    const server = new NdjsonRpcPeer(c2s, s2c, {
      role: "server",
      onRequest: (method) => {
        if (method === "hello") return { ok: true };
        throw new Error("unknown");
      },
    });
    const client = new NdjsonRpcPeer(s2c, c2s, {
      role: "client",
      requireHandshake: true,
    });

    // Simulate noisy remote .bashrc / MOTD output before handshake
    s2c.write("Welcome to Ubuntu 24.04 LTS!\n");
    s2c.write("Last login: Fri Nov 28 19:00:00\n");
    server.sendHandshake({
      version: "0.1.0",
      protocolVersion: 1,
      pid: process.pid,
      platform: process.platform,
      hostAlias: "mini",
    });

    const meta = await client.waitForHandshake(3_000);
    expect(meta.hostAlias).toBe("mini");
    expect(HQ2_DAEMON_HANDSHAKE_PREFIX).toBe("@@HQ2_DAEMON_V1@@");
    expect(await client.call("hello")).toEqual({ ok: true });
    client.dispose();
    server.dispose();
  });

  it("connects Local Hq2Daemon to a loopback remote `hq2 daemon --stdio` host proxy", async () => {
    const base = mkdtempSync(join("/tmp", "hq2-ssh-"));
    const localHome = join(base, "local");
    const remoteHome = join(base, "remote");
    const remoteSocket = `hq2-remote-${process.pid}-${Date.now()}`;
    const entryTs = resolve(process.cwd(), "src/daemon/entry.ts");

    const localDaemon = new Hq2Daemon({
      hq2Home: localHome,
      tmux: new TmuxController({ socketName: `hq2-local-${process.pid}`, hq2Home: localHome }),
      enableBoardPolling: false,
      enablePlugins: false,
      spawnRemoteTransport: () =>
        spawn(process.execPath, [entryTs, "--stdio", "--host-alias", "mini"], {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            HQ2_HOME: remoteHome,
            HQ2_TMUX_SOCKET: remoteSocket,
          },
        }),
    });

    cleanups.push(async () => {
      await localDaemon.shutdown({ stopSessions: true });
      await new TmuxController({ socketName: remoteSocket, hq2Home: remoteHome }).killServer();
      // `--stdio` starts a persistent remote hq2d that outlives the bridge (by design for
      // SSH hosts). Stop it here, or every run leaves one daemon behind.
      try {
        const remotePid = Number.parseInt(readFileSync(join(remoteHome, "hq2d.pid"), "utf8"), 10);
        if (remotePid > 0) process.kill(remotePid, "SIGKILL");
      } catch {
        // never started or already gone
      }
      rmSync(base, { recursive: true, force: true });
    });

    await localDaemon.start({ listenSocket: false });

    const state = await localDaemon.addHost(
      { alias: "mini", target: "loopback", addedAt: new Date().toISOString() },
      { skipBootstrap: true },
    );

    expect(state.status).toBe("connected");
    expect(state.rttMs).toBeGreaterThanOrEqual(0);
    expect(localDaemon.getSnapshot().hosts.map((h) => h.alias)).toEqual(["local", "mini"]);

    // Verify RemoteHostProxy standalone disconnect handling cleanly
    const standaloneProxy = new RemoteHostProxy({
      host: { alias: "mini2", target: "loopback", addedAt: new Date().toISOString() },
      spawnTransport: () =>
        spawn(process.execPath, [entryTs, "--stdio", "--host-alias", "mini2"], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, HQ2_HOME: remoteHome },
        }),
    });
    cleanups.push(() => standaloneProxy.dispose());
    const snap = await standaloneProxy.connect();
    expect(snap.hostAlias).toBe("mini2");
  });

  it("supports plugin-contributed team & system templates, ctx.renderSystemPrompt, and runtime prompt transforms", async () => {
    const base = mkdtempSync(join(tmpdir(), "hq2-plug-tpl-"));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));

    const pluginDir = join(base, "prompt-pack");
    const hq2Home = join(base, "hq2-home");
    mkdirSync(join(pluginDir, "src"), { recursive: true });
    mkdirSync(join(pluginDir, "templates", "system"), { recursive: true });

    writeFileSync(
      join(pluginDir, "templates", "war-room.md"),
      `---
name: war-room
description: Incident war room team
task: required
suggested_roles:
  - commander
---
## Shared
Coordinate incident {{team.name}} in {{team.channel}}.
## Agent: commander
Lead mitigation.
## Rest
Assist commander.
`,
    );
    writeFileSync(
      join(pluginDir, "templates", "system", "board-wakeup.md"),
      `---
name: board-wakeup
kind: system
description: Custom plugin board wakeup
variables:
  - event.threadId
---
[plugin-wakeup] Check thread {{event.threadId}}!
`,
    );
    writeFileSync(
      join(pluginDir, "templates", "system", "incident-ping.md"),
      `---
name: incident-ping
kind: system
description: Plugin-owned incident prompt
variables:
  - ticket
---
Investigate {{ticket}} immediately.
`,
    );

    writeFileSync(
      join(pluginDir, "hq2-plugin.json"),
      JSON.stringify(
        {
          id: "prompt-pack",
          name: "Prompt Pack",
          version: "0.1.0",
          host: "daemon",
          permissions: [],
          server: "./src/server.ts",
          templates: ["./templates/war-room.md"],
          systemTemplates: [
            "./templates/system/board-wakeup.md",
            "./templates/system/incident-ping.md",
          ],
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(pluginDir, "src", "server.ts"),
      `import { defineServerPlugin } from "@expect2/hq2-plugin/server";

export default defineServerPlugin((ctx) => {
  ctx.registerPromptTransform("board-wakeup", (input) => \`\${input.text} [transformed]\`);
  ctx.registerPromptTransform("team:war-room", (input) =>
    input.section === "initialPrompt" ? \`\${input.text} [urgent]\` : input.text,
  );

  ctx.registerRpc("inspect", async () => {
    const all = await ctx.listTemplates();
    const ping = await ctx.renderSystemPrompt("incident-ping", { ticket: "INC-42" });
    return {
      teamNames: all.team.map((t) => t.name),
      systemNames: all.system.map((s) => s.name),
      ping,
    };
  });
});
`,
    );

    await installPlugin(pluginDir, { hq2Home, link: true, approvePermissions: true });

    const registry = new HarnessRegistry(hq2Home);
    const host = new PluginHost(
      registry,
      {
        listSessions: () => [],
        listTeams: () => [],
        wakeSession: async () => {},
        sendKeys: async () => {},
        spawnTeam: async () => {
          throw new Error("unused");
        },
        postBoard: async () => {},
      },
      { hq2Home },
    );
    cleanups.push(() => host.shutdown());
    await host.startAll();

    // Plugin status reports both team and system templates
    const status = host.listStatuses().find((p) => p.id === "prompt-pack")!;
    expect(status.state).toBe("active");
    expect(status.contributes?.templates).toBe(1);
    expect(status.contributes?.systemTemplates).toBe(2);

    // Plugin SDK ctx.listTemplates() & ctx.renderSystemPrompt() work end-to-end
    const inspected = (await host.invokePluginRpc("prompt-pack", "inspect", {})) as {
      teamNames: string[];
      systemNames: string[];
      ping: string;
    };
    expect(inspected.teamNames).toContain("war-room");
    expect(inspected.systemNames).toContain("incident-ping");
    expect(inspected.ping).toBe("Investigate INC-42 immediately.");

    // Runtime prompt transforms execute cleanly for both system and team prompts
    const transformedWakeup = await host.applyPromptTransforms({
      kind: "system",
      name: "board-wakeup",
      text: "[plugin-wakeup] Check thread th-1!",
      variables: { "event.threadId": "th-1" },
    });
    expect(transformedWakeup).toBe("[plugin-wakeup] Check thread th-1! [transformed]");

    const transformedTeam = await host.applyPromptTransforms({
      kind: "team",
      name: "war-room",
      section: "initialPrompt",
      text: "Lead mitigation.",
      variables: {},
    });
    expect(transformedTeam).toBe("Lead mitigation. [urgent]");

    // User override on plugin-owned `incident-ping` automatically wins when plugin calls renderSystemPrompt!
    mkdirSync(join(hq2Home, "templates", "system"), { recursive: true });
    writeFileSync(
      join(hq2Home, "templates", "system", "incident-ping.md"),
      "---\nname: incident-ping\nkind: system\ndescription: User override\n---\nUSER OVERRIDE {{ticket}}\n",
    );
    const inspectedAfterOverride = (await host.invokePluginRpc("prompt-pack", "inspect", {})) as {
      ping: string;
    };
    expect(inspectedAfterOverride.ping).toBe("USER OVERRIDE INC-42");
  });
});
