export const JEV_FORWARDED_ENV_KEYS = ["TYPESAFE_API_KEY", "JEV_API_KEY"] as const;

export type JevForwardedEnvKey = (typeof JEV_FORWARDED_ENV_KEYS)[number];

export type JevRuntimeEnvSource =
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string | undefined>>;

export interface JevKeyLookupOptions {
  /** Primary process environment (defaults to `process.env`). Always wins over `runtimeEnv`. */
  env?: NodeJS.ProcessEnv;
  /** Optional in-memory forwarded environment (e.g. via local socket `daemon.provideEnv`). Never persisted to disk. */
  runtimeEnv?: JevRuntimeEnvSource | null;
}

function readTrimmedNonBlank(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readFromSource(
  source: JevRuntimeEnvSource | NodeJS.ProcessEnv | null | undefined,
  key: JevForwardedEnvKey,
): string | undefined {
  if (!source) return undefined;
  if (source instanceof Map) {
    return readTrimmedNonBlank(source.get(key));
  }
  return readTrimmedNonBlank((source as Record<string, unknown>)[key]);
}

/**
 * Extracts strictly allow-listed, non-blank Jev API key environment variables
 * (`TYPESAFE_API_KEY`, `JEV_API_KEY`) for in-memory handoff over the local socket.
 * Silently ignores all other variables and blank/non-string values.
 */
export function pickForwardedJevEnv(
  env: NodeJS.ProcessEnv | Readonly<Record<string, unknown>> | null | undefined = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const key of JEV_FORWARDED_ENV_KEYS) {
    const val = readTrimmedNonBlank(env[key]);
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Resolves the optional Jev API key strictly from environment variables
 * (`TYPESAFE_API_KEY`, then `JEV_API_KEY`) in `env` (default `process.env`),
 * falling back to optional in-memory `runtimeEnv`.
 *
 * An env var already present in `env` ALWAYS wins over `runtimeEnv`.
 * Never reads any file on disk (stale `jev.apiKey` entries in `config.json` are ignored).
 * Returns `undefined` when missing or whitespace-only. Never logs or exposes the key.
 */
export function resolveJevApiKey(opts?: JevKeyLookupOptions): string | undefined {
  const env = opts?.env ?? process.env;
  for (const key of JEV_FORWARDED_ENV_KEYS) {
    const val = readFromSource(env, key);
    if (val !== undefined) return val;
  }
  for (const key of JEV_FORWARDED_ENV_KEYS) {
    const val = readFromSource(opts?.runtimeEnv, key);
    if (val !== undefined) return val;
  }
  return undefined;
}

/**
 * Shared key gate for all optional Jev features (mention hints and future Jev capabilities).
 * Returns true ONLY when a non-blank key is set in `TYPESAFE_API_KEY` or `JEV_API_KEY`
 * (from `env` or in-memory `runtimeEnv`). Never reads any file on disk.
 */
export function jevAvailable(opts?: JevKeyLookupOptions): boolean {
  return resolveJevApiKey(opts) !== undefined;
}
