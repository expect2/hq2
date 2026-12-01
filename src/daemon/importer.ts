import type {
  ExternalSessionCandidate,
  HarnessId,
} from "../shared/protocol.js";
import type { HarnessRegistry } from "./harnesses/registry.js";

export interface DiscoverExternalOptions {
  host?: string;
  harness?: HarnessId;
  managedSessionIds?: Set<string>;
  cwdFilter?: string;
}

export interface ImportCollisionDecision {
  shouldFork: boolean;
  warning?: string;
  requiresStopBackground?: boolean;
}

/**
 * Discovers unmanaged sessions across all registered harnesses (`claude`, `agy`, `grok`, `codex`,
 * plus plugin-contributed harnesses) on the current host.
 */
export async function discoverAllExternalSessions(
  registry: HarnessRegistry,
  options?: DiscoverExternalOptions,
): Promise<ExternalSessionCandidate[]> {
  const host = options?.host ?? "local";
  const adapters = options?.harness
    ? [registry.get(options.harness)]
    : registry.list();

  const perHarness = await Promise.all(
    adapters.map((adapter) =>
      adapter
        .discoverExternalSessions({
          host,
          managedIds: options?.managedSessionIds,
        })
        .catch(() => [] as ExternalSessionCandidate[]),
    ),
  );

  let merged = perHarness.flat();
  if (options?.cwdFilter) {
    const filter = options.cwdFilter;
    merged = merged.filter((c) => c.cwd === filter || c.cwd.startsWith(`${filter}/`));
  }

  // Deduplicate by (host, harness, sessionId, cwd), keeping most recently updated
  const deduped = new Map<string, ExternalSessionCandidate>();
  for (const c of merged) {
    const key = `${c.host}:${c.harness}:${c.sessionId}:${c.cwd}`;
    const prev = deduped.get(key);
    if (!prev || c.updatedAt.localeCompare(prev.updatedAt) > 0) {
      deduped.set(key, c);
    }
  }

  return [...deduped.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Computes safe import mechanics for an external session, protecting live interactive
 * sessions from transcript corruption.
 */
export function resolveImportCollisionPolicy(params: {
  candidate?: Pick<ExternalSessionCandidate, "isLiveElsewhere" | "isBackgroundRunner" | "supportsFork">;
  requestedFork?: boolean;
  stopBackground?: boolean;
}): ImportCollisionDecision {
  // Explicit user fork request
  if (params.requestedFork) {
    if (params.candidate && !params.candidate.supportsFork) {
      return {
        shouldFork: false,
        warning: "Selected harness does not support session forking; adopting original session ID.",
      };
    }
    return { shouldFork: true };
  }

  // Background runner explicitly opted to stop & adopt
  if (params.candidate?.isBackgroundRunner && params.stopBackground) {
    return {
      shouldFork: false,
      requiresStopBackground: true,
    };
  }

  // Live elsewhere in another terminal: default to fork to prevent transcript corruption!
  if (params.candidate?.isLiveElsewhere) {
    if (params.candidate.supportsFork) {
      return {
        shouldFork: true,
        warning:
          "Session is currently open in another terminal; automatically forking a copy into hq2.",
      };
    }
    return {
      shouldFork: false,
      warning:
        "Session appears active in another terminal and this harness cannot fork; close the external session to avoid conflicts.",
    };
  }

  return { shouldFork: false };
}
