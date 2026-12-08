import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { getHq2Paths } from "../../shared/paths.js";
import {
  parsePluginSpec,
  validatePluginManifest,
  type Hq2PluginManifest,
  type Hq2PluginPermission,
  type PluginLockEntry,
  type PluginLockfile,
} from "../../shared/plugin-protocol.js";
import { readJsonFile, writeJsonAtomic } from "../config.js";
import { bundlePluginDirectory } from "./bundler.js";

const execFileAsync = promisify(execFile);

export function loadPluginLockfile(hq2Home?: string): PluginLockfile {
  const paths = getHq2Paths(hq2Home);
  const parsed = readJsonFile<PluginLockfile>(paths.pluginsLockPath);
  if (parsed && parsed.version === 1 && parsed.plugins && typeof parsed.plugins === "object") {
    return parsed;
  }
  return { version: 1, plugins: {} };
}

export function savePluginLockfile(lockfile: PluginLockfile, hq2Home?: string): void {
  const paths = getHq2Paths(hq2Home);
  mkdirSync(paths.pluginsDir, { recursive: true });
  writeJsonAtomic(paths.pluginsLockPath, lockfile);
}

export function readPluginManifest(pluginDir: string): Hq2PluginManifest {
  const manifestPath = join(pluginDir, "hq2-plugin.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing hq2-plugin.json in ${pluginDir}`);
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  return validatePluginManifest(raw);
}

export interface InstallPluginOptions {
  hq2Home?: string;
  link?: boolean;
  /** Explicitly approve requested elevated permissions (e.g. from `--yes` or interactive prompt). */
  approvePermissions?: boolean | ((manifest: Hq2PluginManifest, missing: Hq2PluginPermission[]) => Promise<boolean> | boolean);
}

export interface InstallPluginResult {
  entry: PluginLockEntry;
  manifest: Hq2PluginManifest;
}

/**
 * Installs a plugin from GitHub (`owner/repo[/subdir][#ref]`), a Git URL (`file://...`, `https://...`),
 * or a local directory (`./my-plugin [--link]`).
 * Pins the exact 40-character Git commit SHA in `~/.hq2/plugins/lock.json`, enforces explicit
 * permission approval, and compiles TS/TSX via `esbuild`.
 */
export async function installPlugin(
  specRaw: string,
  options?: InstallPluginOptions,
): Promise<InstallPluginResult> {
  const paths = getHq2Paths(options?.hq2Home);
  mkdirSync(paths.pluginsDir, { recursive: true });

  const spec = parsePluginSpec(specRaw);
  const lock = loadPluginLockfile(options?.hq2Home);

  if (spec.kind === "local") {
    const expanded = spec.localPath!.startsWith("~")
      ? join(homedir(), spec.localPath!.slice(1))
      : spec.localPath!;
    const absLocal = resolve(expanded);
    if (!existsSync(absLocal)) {
      throw new Error(`Local plugin directory not found: ${absLocal}`);
    }

    const manifest = readPluginManifest(absLocal);
    const approvedPermissions = await verifyPermissions(manifest, lock.plugins[manifest.id], options?.approvePermissions);

    const targetDir = join(paths.pluginsDir, manifest.id);
    removePathSafe(targetDir);

    if (options?.link) {
      symlinkSync(absLocal, targetDir, "dir");
    } else {
      cpSync(absLocal, targetDir, { recursive: true });
    }

    await bundlePluginDirectory(targetDir, manifest);

    const now = new Date().toISOString();
    const entry: PluginLockEntry = {
      id: manifest.id,
      source: `local:${absLocal}`,
      installDir: targetDir,
      linked: Boolean(options?.link),
      enabled: true,
      approvedPermissions,
      installedAt: lock.plugins[manifest.id]?.installedAt ?? now,
      updatedAt: now,
    };

    lock.plugins[manifest.id] = entry;
    savePluginLockfile(lock, options?.hq2Home);
    return { entry, manifest };
  }

  // Git / GitHub install with 40-char commit SHA pinning
  const tmpDir = mkdtempSync(join(tmpdir(), "hq2-plugin-"));
  try {
    const cloneArgs = ["clone", "--quiet", spec.cloneUrl!, tmpDir];
    await execFileAsync("git", cloneArgs, { timeout: 60_000 });

    if (spec.ref) {
      await execFileAsync("git", ["checkout", "--quiet", spec.ref], {
        cwd: tmpDir,
        timeout: 30_000,
      });
    }

    const { stdout: shaOut } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: tmpDir,
    });
    const commitSha = shaOut.trim();
    if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
      throw new Error(`Failed to resolve 40-char commit SHA (got "${commitSha}")`);
    }

    const sourceDir = spec.subdir ? resolve(tmpDir, spec.subdir) : tmpDir;
    const manifest = readPluginManifest(sourceDir);
    const approvedPermissions = await verifyPermissions(
      manifest,
      lock.plugins[manifest.id],
      options?.approvePermissions,
    );

    const targetDir = join(paths.pluginsDir, manifest.id);
    removePathSafe(targetDir);
    cpSync(sourceDir, targetDir, {
      recursive: true,
      filter: (src) => !src.endsWith("/.git") && !src.includes("/.git/"),
    });

    await bundlePluginDirectory(targetDir, manifest);

    const now = new Date().toISOString();
    const entry: PluginLockEntry = {
      id: manifest.id,
      source: spec.kind === "github" ? `github:${spec.raw}` : spec.cloneUrl!,
      subdir: spec.subdir,
      requestedRef: spec.ref,
      commitSha,
      installDir: targetDir,
      linked: false,
      enabled: true,
      approvedPermissions,
      installedAt: lock.plugins[manifest.id]?.installedAt ?? now,
      updatedAt: now,
    };

    lock.plugins[manifest.id] = entry;
    savePluginLockfile(lock, options?.hq2Home);
    return { entry, manifest };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function updatePlugin(
  pluginId: string | undefined,
  options?: InstallPluginOptions,
): Promise<InstallPluginResult[]> {
  const lock = loadPluginLockfile(options?.hq2Home);
  const ids = pluginId ? [pluginId] : Object.keys(lock.plugins);
  const results: InstallPluginResult[] = [];

  for (const id of ids) {
    const entry = lock.plugins[id];
    if (!entry) {
      throw new Error(`Plugin "${id}" is not installed.`);
    }
    if (entry.linked) {
      const manifest = readPluginManifest(entry.installDir);
      await bundlePluginDirectory(entry.installDir, manifest);
      entry.updatedAt = new Date().toISOString();
      savePluginLockfile(lock, options?.hq2Home);
      results.push({ entry, manifest });
      continue;
    }
    const spec = entry.source.startsWith("github:")
      ? entry.source.slice("github:".length)
      : entry.source.startsWith("local:")
        ? entry.source.slice("local:".length)
        : entry.source;
    const updated = await installPlugin(spec, {
      hq2Home: options?.hq2Home,
      approvePermissions: options?.approvePermissions,
    });
    results.push(updated);
  }
  return results;
}

export function setPluginEnabled(pluginId: string, enabled: boolean, hq2Home?: string): PluginLockEntry {
  const lock = loadPluginLockfile(hq2Home);
  const entry = lock.plugins[pluginId];
  if (!entry) {
    throw new Error(`Plugin "${pluginId}" is not installed.`);
  }
  entry.enabled = enabled;
  entry.updatedAt = new Date().toISOString();
  savePluginLockfile(lock, hq2Home);
  return entry;
}

export function removePlugin(pluginId: string, hq2Home?: string): void {
  const lock = loadPluginLockfile(hq2Home);
  const entry = lock.plugins[pluginId];
  if (!entry) {
    throw new Error(`Plugin "${pluginId}" is not installed.`);
  }
  removePathSafe(entry.installDir);
  delete lock.plugins[pluginId];
  savePluginLockfile(lock, hq2Home);
}

/**
 * Scaffolds a ready-to-link TypeScript/TSX starter plugin (`hq2 plugin init`).
 */
export function scaffoldPluginStarter(targetDir: string, pluginId: string): string {
  const absDir = resolve(targetDir);
  mkdirSync(join(absDir, "src"), { recursive: true });

  const manifest: Hq2PluginManifest = {
    id: pluginId,
    name: pluginId
      .split(/[-_]/)
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(" "),
    version: "0.1.0",
    description: `Custom hq2 plugin (${pluginId})`,
    host: "daemon",
    permissions: [],
    server: "./src/server.ts",
    client: "./src/client.tsx",
    contributes: {
      views: [{ id: "main", title: pluginId, shortcut: "u" }],
      cli: [{ subcommand: pluginId, description: `Run ${pluginId} plugin command` }],
    },
  };

  writeFileSync(join(absDir, "hq2-plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  writeFileSync(
    join(absDir, "src", "server.ts"),
    `import { defineServerPlugin } from "@expect2/hq2-plugin/server";

export default defineServerPlugin((ctx) => {
  ctx.log("Activated ${pluginId}");

  ctx.onSessionEvent((event) => {
    if (event.type === "session.updated" && event.session.status === "waiting_for_input") {
      ctx.log(\`Session \${event.session.title || event.session.name} waiting for input: \${event.session.statusDetail ?? ""}\`);
    }
  });

  ctx.handleCli("${pluginId}", async (args) => {
    const sessions = await ctx.listSessions();
    return \`${pluginId}: \${sessions.length} session(s), args=\${args.join(" ")}\`;
  });

  ctx.registerRpc("summary", async () => {
    const sessions = await ctx.listSessions();
    return { count: sessions.length, names: sessions.map((s) => s.name) };
  });
});
`,
    "utf8",
  );

  writeFileSync(
    join(absDir, "src", "client.tsx"),
    `import { useEffect, useState } from "react";
import { defineClientPlugin, PluginPanel, PluginBadge } from "@expect2/hq2-plugin/client";

export default defineClientPlugin((ctx) => {
  ctx.registerView("main", ({ snapshot, rpc }) => {
    const [summary, setSummary] = useState<{ count: number; names: string[] } | null>(null);

    useEffect(() => {
      void rpc<{ count: number; names: string[] }>("summary").then(setSummary).catch(() => {});
    }, [snapshot.sessions.length]);

    return (
      <PluginPanel title="${manifest.name}" subtitle={\`v${manifest.version}\`}>
        <box flexDirection="row" gap={1}>
          <PluginBadge label={\`\${summary?.count ?? snapshot.sessions.length} sessions\`} tone="working" />
        </box>
      </PluginPanel>
    );
  });
});
`,
    "utf8",
  );

  return absDir;
}

async function verifyPermissions(
  manifest: Hq2PluginManifest,
  existing: PluginLockEntry | undefined,
  approve?: InstallPluginOptions["approvePermissions"],
): Promise<Hq2PluginPermission[]> {
  if (manifest.permissions.length === 0) return [];
  const alreadyApproved = new Set(existing?.approvedPermissions ?? []);
  const missing = manifest.permissions.filter((p) => !alreadyApproved.has(p));
  if (missing.length === 0) return [...manifest.permissions];

  if (approve === true) {
    return [...manifest.permissions];
  }
  if (typeof approve === "function") {
    const ok = await approve(manifest, missing);
    if (ok) return [...manifest.permissions];
  }

  const approvalNote = missing.includes("approval-control")
    ? " Note: approval-control lets this plugin approve single-action agent permissions on your behalf."
    : "";
  throw new Error(
    `Plugin "${manifest.id}" requests elevated permission(s): ${missing.join(", ")}.${approvalNote} Re-run with --yes to approve.`,
  );
}

function removePathSafe(target: string): void {
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) {
      rmSync(target, { force: true });
    } else {
      rmSync(target, { recursive: true, force: true });
    }
  } catch {
    // does not exist
  }
}
