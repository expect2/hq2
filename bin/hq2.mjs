#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

process.title = "hq2";

const here = dirname(fileURLToPath(import.meta.url));
const distEntry = resolve(here, "..", "dist", "cli.mjs");
const useDist = process.env.HQ2_DEV !== "1" && existsSync(distEntry);

if (process.argv[2] === "update") {
  // Keep recovery available even when a previous build or dependency install failed.
  try {
    const { runUpdate } = await import("../src/cli/update.ts");
    await runUpdate(process.argv.slice(3));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
} else if (useDist) {
  // Default to production React builds unless explicitly overridden (prevents React 19
  // dev-mode _debugStack allocations from leaking native JSC Tag 240 memory over long TUI runs).
  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = "production";
  }
  const { runCli } = await import(distEntry);
  runCli(process.argv.slice(2)).catch((err) => {
    const msg = err instanceof Error ? err.message.trim() : String(err ?? "").trim();
    console.error(msg || (err instanceof Error ? err.name : "Command failed"));
    process.exit(1);
  });
} else {
  // Bun's TSX transpiler inspects NODE_ENV at process startup to pick jsx vs jsxDEV.
  // When running directly from TS source without NODE_ENV set, re-exec once with
  // NODE_ENV=production so both the transpiler and React load production runtimes.
  if (!process.env.NODE_ENV) {
    if (process.argv[2] === "daemon" && (process.platform === "darwin" || process.platform === "linux")) {
      // A service manager tracks this PID, including when it runs a source checkout.
      process.execve(process.execPath, process.argv, { ...process.env, NODE_ENV: "production" });
    }
    const res = spawnSync(process.execPath, process.argv.slice(1), {
      stdio: "inherit",
      env: { ...process.env, NODE_ENV: "production" },
    });
    process.exit(res.status ?? 1);
  }
  const { runCli } = await import("../src/cli/index.ts");
  runCli(process.argv.slice(2)).catch((err) => {
    const msg = err instanceof Error ? err.message.trim() : String(err ?? "").trim();
    console.error(msg || (err instanceof Error ? err.name : "Command failed"));
    process.exit(1);
  });
}
