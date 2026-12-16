import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Hq2Client, inspectExistingDaemonPid, resolveDaemonEndpoint } from "../daemon/client.js";
import { resolveHarnessBinary } from "../daemon/harnesses/probe.js";
import { getEffectiveHomeDir } from "../shared/paths.js";
import type { DaemonSnapshot } from "../shared/protocol.js";
import { assertNotBlockedInAgentSession } from "./operator.js";

async function busyLocalHarnesses(): Promise<Set<string>> {
  const { socketPath, pidPath } = resolveDaemonEndpoint();
  if (!existsSync(socketPath) && !inspectExistingDaemonPid(pidPath).alive) return new Set();

  const client = new Hq2Client({ autoStart: false, autoReconnect: false });
  try {
    const snapshot = await client.call<DaemonSnapshot>("snapshot", undefined, 2_000);
    return new Set(snapshot.sessions.filter(session => {
      const local = !session.host || session.host === "local" || session.host === snapshot.hostAlias;
      const busy = session.status === "working" || session.status === "waiting_for_input" ||
        Boolean(session.pendingInteraction || session.pendingInteractions?.length);
      return local && (busy || session.attachedClients > 0);
    }).map(session => session.harness));
  } catch (err) {
    throw new Error(`Could not check live hq2 sessions. Harness updates were skipped. ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    client.close();
  }
}

function probeVersion(binary: string, env: NodeJS.ProcessEnv): string | undefined {
  const result = spawnSync(binary, ["--version"], {
    env, cwd: getEffectiveHomeDir(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
  });
  if (result.status !== 0) return;
  return (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/)[0] || undefined;
}

/** Run each installed vendor's documented updater, without starting hq2d or installing absent CLIs. */
export async function updateHarnesses(): Promise<boolean> {
  assertNotBlockedInAgentSession("update");
  const busy = await busyLocalHarnesses();
  const env = { ...process.env };
  // A command started in a Git hook can inherit the calling repository's worktree and index.
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete env[key];
  }

  let ok = true;
  for (const name of ["claude", "codex", "agy", "grok"]) {
    const binary = resolveHarnessBinary(name);
    if (!binary) {
      console.log(`${name}: skipped (not installed)`);
      continue;
    }
    if (busy.has(name)) {
      console.log(`${name}: skipped (busy or attached local session)`);
      continue;
    }

    const before = probeVersion(binary, env);
    console.log(`Running ${name} update${before ? ` (${before})` : ""}...`);
    // Preserve vendor instructions, including the package-manager command for this install.
    const update = spawnSync(binary, ["update"], {
      cwd: getEffectiveHomeDir(), env, stdio: ["ignore", "inherit", "inherit"], timeout: 30 * 60_000, killSignal: "SIGTERM",
    });
    if (update.error || update.status !== 0) {
      const reason = update.error?.message ?? update.signal ?? `exit ${update.status}`;
      console.error(`${name}: update failed (${reason})`);
      ok = false;
      continue;
    }
    const after = probeVersion(resolveHarnessBinary(name) ?? binary, env);
    const version = before && after && before !== after ? `${before} → ${after}` : after;
    console.log(`${name}: updater finished${version ? ` (${version})` : ""}`);
  }
  return ok;
}
