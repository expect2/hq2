import type { Hq2Config } from "./protocol.js";

export interface JevKeyLookupOptions {
  env?: NodeJS.ProcessEnv;
  config?: Pick<Hq2Config, "jev"> | null;
}

/**
 * Resolves the optional Jev API key from `TYPESAFE_API_KEY`, `JEV_API_KEY`,
 * or global `~/.hq2/config.json` (`config.jev.apiKey`).
 * Returns `undefined` when missing or whitespace-only. Never logs or exposes the key.
 */
export function resolveJevApiKey(opts?: JevKeyLookupOptions): string | undefined {
  const env = opts?.env ?? process.env;
  for (const candidate of [env?.TYPESAFE_API_KEY, env?.JEV_API_KEY, opts?.config?.jev?.apiKey]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

/**
 * Shared key gate for all optional Jev features (mention hints and future Jev capabilities).
 * Returns true ONLY when a non-blank key is set in `TYPESAFE_API_KEY`, `JEV_API_KEY`,
 * or global `config.jev.apiKey`.
 */
export function jevAvailable(opts?: JevKeyLookupOptions): boolean {
  return resolveJevApiKey(opts) !== undefined;
}
