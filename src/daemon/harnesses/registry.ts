import type { HarnessId, HarnessProbeResult } from "../../shared/protocol.js";
import { AgyHarnessAdapter } from "./agy.js";
import { ClaudeHarnessAdapter } from "./claude.js";
import { CodexHarnessAdapter } from "./codex.js";
import { GrokHarnessAdapter } from "./grok.js";
import {
  BUILTIN_HARNESS_INSTALL_HINTS,
  clearHarnessProbeCache,
  formatMissingHarnessError,
  getHarnessInstallHint,
  resolveHarnessBinary,
} from "./probe.js";
import type { HarnessAdapter } from "./types.js";

export {
  BUILTIN_HARNESS_INSTALL_HINTS,
  clearHarnessProbeCache,
  formatMissingHarnessError,
  getHarnessInstallHint,
  resolveHarnessBinary,
};

export function detectInstalledHarnesses(
  registry: HarnessRegistry,
  pathEnv: string | undefined = process.env.PATH,
): HarnessProbeResult[] {
  return registry.list().map((adapter) => {
    const resolved = resolveHarnessBinary(adapter.binary, pathEnv);
    return {
      id: adapter.id,
      name: adapter.name,
      available: Boolean(resolved),
      binary: adapter.binary,
      installHint: getHarnessInstallHint(adapter.id, adapter.binary),
      source: adapter.source,
      pluginId: adapter.pluginId,
    };
  });
}

export class HarnessRegistry {
  private readonly adapters = new Map<HarnessId, HarnessAdapter>();

  constructor(homeDir?: string) {
    this.register(new ClaudeHarnessAdapter(homeDir));
    this.register(new AgyHarnessAdapter(homeDir));
    this.register(new GrokHarnessAdapter(homeDir));
    this.register(new CodexHarnessAdapter(homeDir));
  }

  register(adapter: HarnessAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  unregisterPluginHarnesses(pluginId: string): void {
    for (const [id, adapter] of this.adapters.entries()) {
      if (adapter.source === "plugin" && adapter.pluginId === pluginId) {
        this.adapters.delete(id);
      }
    }
  }

  get(id: HarnessId): HarnessAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      throw new Error(
        `Unknown harness "${id}". Available harnesses: ${[...this.adapters.keys()].join(", ")}`,
      );
    }
    return adapter;
  }

  has(id: HarnessId): boolean {
    return this.adapters.has(id);
  }

  list(): HarnessAdapter[] {
    return [...this.adapters.values()];
  }

  resolveBinary(id: HarnessId, pathEnv: string | undefined = process.env.PATH): string | null {
    const adapter = this.adapters.get(id);
    if (!adapter) return null;
    return resolveHarnessBinary(adapter.binary, pathEnv);
  }

  async probeAll(options?: { force?: boolean }): Promise<HarnessProbeResult[]> {
    const results = await Promise.all(this.list().map((adapter) => adapter.probe(options)));
    return results.map((res) => ({
      ...res,
      installHint: res.installHint ?? getHarnessInstallHint(res.id, res.binary),
    }));
  }
}
