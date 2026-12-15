import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getHq2Paths } from "../shared/paths.js";
import type { AssistantConfig, BoardConfig, Hq2Config, RosterPreset } from "../shared/protocol.js";

export function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Strictly reads `~/.hq2/config.json` before a write/update so unreadable or malformed JSON
 * is NEVER silently overwritten with a partial config object.
 * Returns `{}` only when the config file does not exist yet.
 */
export function readGlobalConfigStrict(hq2Home?: string): Hq2Config {
  const paths = getHq2Paths(hq2Home);
  if (!existsSync(paths.configPath)) return {};
  let raw: string;
  try {
    raw = readFileSync(paths.configPath, "utf8");
  } catch (err) {
    throw new Error(
      `Refusing to modify ${paths.configPath}: cannot read existing file (${err instanceof Error ? err.message : String(err)}); existing file preserved untouched.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Refusing to modify ${paths.configPath}: existing file is malformed JSON (${err instanceof Error ? err.message : String(err)}); existing file preserved untouched.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Refusing to modify ${paths.configPath}: expected a JSON object; existing file preserved untouched.`,
    );
  }
  return parsed as Hq2Config;
}

export function writeJsonAtomic(filePath: string, data: unknown, options?: { mode?: number }): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
  });
  // The mode option only applies at creation and is masked by umask; set it
  // explicitly so the renamed file replaces (and tightens) any older copy.
  if (options?.mode !== undefined) chmodSync(tmpPath, options.mode);
  renameSync(tmpPath, filePath);
}

export function loadHq2Config(options?: { hq2Home?: string; repoRoot?: string }): Hq2Config {
  const paths = getHq2Paths(options?.hq2Home);
  const globalCfg = readJsonFile<Hq2Config>(paths.configPath) ?? {};
  const repoCfg = options?.repoRoot
    ? readJsonFile<Hq2Config>(join(options.repoRoot, ".hq2", "config.json")) ?? {}
    : {};

  return {
    ...globalCfg,
    ...repoCfg,
    board: mergeBoardConfig(globalCfg.board, repoCfg.board),
    assistant: mergeAssistantConfig(globalCfg.assistant, repoCfg.assistant),
    // Keep notification secrets, analytics preference, mention suggestions, agy MCP auto-approval,
    // paired human identity, and plugin approval policy strictly in global ~/.hq2/config.json (never repo config)
    notifications: globalCfg.notifications,
    analytics: globalCfg.analytics,
    mentionSuggestions: globalCfg.mentionSuggestions,
    agyAutoApproveHq2Tools: globalCfg.agyAutoApproveHq2Tools,
    pairedHumanActorIds: globalCfg.pairedHumanActorIds,
    pairedHumanHandles: globalCfg.pairedHumanHandles,
    trustedSyncPrincipals: globalCfg.trustedSyncPrincipals,
    slackSyncedChannels: globalCfg.slackSyncedChannels,
    pluginApprovalsEnabled: globalCfg.pluginApprovalsEnabled,
    pluginApprovalTeamIds: globalCfg.pluginApprovalTeamIds,
    chatterLimit: repoCfg.chatterLimit ?? globalCfg.chatterLimit,
  };
}

let warnedLegacyJevApiKeyStripped = false;

function stripLegacyJevApiKey(config: Hq2Config): {
  config: Hq2Config;
  strippedLegacyJevApiKey: boolean;
} {
  const next: Record<string, unknown> = { ...(config as Record<string, unknown>) };
  let strippedLegacyJevApiKey = false;
  const rawJev = next.jev;
  if (rawJev && typeof rawJev === "object" && !Array.isArray(rawJev)) {
    const nextJev: Record<string, unknown> = { ...(rawJev as Record<string, unknown>) };
    if (Object.prototype.hasOwnProperty.call(nextJev, "apiKey")) {
      delete nextJev.apiKey;
      strippedLegacyJevApiKey = true;
    }
    if (Object.keys(nextJev).length === 0) {
      delete next.jev;
    } else {
      next.jev = nextJev;
    }
  }
  return { config: next as Hq2Config, strippedLegacyJevApiKey };
}

export function saveGlobalHq2Config(config: Hq2Config, hq2Home?: string): void {
  const paths = getHq2Paths(hq2Home);
  const { config: sanitized, strippedLegacyJevApiKey } = stripLegacyJevApiKey(config);
  writeJsonAtomic(paths.configPath, sanitized, { mode: 0o600 });
  if (strippedLegacyJevApiKey && !warnedLegacyJevApiKeyStripped) {
    warnedLegacyJevApiKeyStripped = true;
    console.warn(
      "[hq2] Removed legacy jev.apiKey from global config.json; set TYPESAFE_API_KEY or JEV_API_KEY in your shell environment instead.",
    );
  }
}

function mergeBoardConfig(a?: BoardConfig, b?: BoardConfig): BoardConfig | undefined {
  if (!a && !b) return undefined;
  return {
    ...(a ?? {}),
    ...(b ?? {}),
  };
}

function mergeAssistantConfig(
  a?: AssistantConfig,
  b?: AssistantConfig,
): AssistantConfig | undefined {
  if (!a && !b) return undefined;
  return {
    ...(a ?? {}),
    ...(b ?? {}),
  };
}

export function loadRosterPresets(hq2Home?: string): RosterPreset[] {
  const paths = getHq2Paths(hq2Home);
  if (!existsSync(paths.presetsDir)) return [];
  let files: string[];
  try {
    files = readdirSync(paths.presetsDir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }

  const presets: RosterPreset[] = [];
  for (const file of files) {
    const parsed = readJsonFile<RosterPreset>(join(paths.presetsDir, file));
    if (parsed && Array.isArray(parsed.members) && parsed.template) {
      presets.push({
        ...parsed,
        name: parsed.name || basename(file, ".json"),
      });
    }
  }
  return presets;
}

export function saveRosterPreset(preset: RosterPreset, hq2Home?: string): string {
  const paths = getHq2Paths(hq2Home);
  mkdirSync(paths.presetsDir, { recursive: true });
  const filePath = join(paths.presetsDir, `${preset.name}.json`);
  writeJsonAtomic(filePath, preset);
  return filePath;
}
