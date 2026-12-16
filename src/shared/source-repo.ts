import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function isHq2SourceDir(dir: string): boolean {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath) || !existsSync(join(dir, "src"))) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
    return pkg.name === "hq2";
  } catch {
    return false;
  }
}

/** The installed module lives in src/shared in a source run, or dist in a bundle. */
export function runningHq2SourceRoot(): string | undefined {
  const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
  const root = basename(here) === "dist" ? dirname(here) : resolve(here, "..", "..");
  return isHq2SourceDir(root) ? root : undefined;
}
