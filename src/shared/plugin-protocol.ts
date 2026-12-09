export type Hq2PluginPermission =
  | "exec"
  | "network"
  | "session-control"
  | "board"
  | "approval-control";
export type Hq2PluginHostAffinity = "daemon" | "client";

export interface PluginHarnessContribution {
  id: string;
  name: string;
  binary: string;
}

export interface PluginViewContribution {
  id: string;
  title: string;
  shortcut?: string;
}

export interface PluginCliContribution {
  subcommand: string;
  description: string;
}

export interface Hq2PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  host: Hq2PluginHostAffinity;
  permissions: Hq2PluginPermission[];
  server?: string;
  client?: string;
  templates?: string[];
  systemTemplates?: string[];
  skill?: string;
  contributes?: {
    harnesses?: PluginHarnessContribution[];
    views?: PluginViewContribution[];
    cli?: PluginCliContribution[];
  };
}

export interface PluginLockEntry {
  id: string;
  source: string; // e.g. "github:owner/repo" or "local:/abs/path"
  subdir?: string;
  requestedRef?: string;
  commitSha?: string; // 40-char git SHA when installed from git/GitHub
  installDir: string;
  linked: boolean;
  enabled: boolean;
  approvedPermissions: Hq2PluginPermission[];
  installedAt: string;
  updatedAt: string;
}

export interface PluginLockfile {
  version: 1;
  plugins: Record<string, PluginLockEntry>;
}

export interface ParsedPluginSpec {
  kind: "github" | "git-url" | "local";
  raw: string;
  cloneUrl?: string;
  localPath?: string;
  subdir?: string;
  ref?: string;
  suggestedId?: string;
}

const VALID_PERMISSIONS = new Set<Hq2PluginPermission>([
  "exec",
  "network",
  "session-control",
  "board",
  "approval-control",
]);

const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function validatePluginManifest(raw: unknown): Hq2PluginManifest {
  if (!raw || typeof raw !== "object") {
    throw new Error("hq2-plugin.json must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.id !== "string" || !VALID_ID_RE.test(obj.id)) {
    throw new Error(
      `Invalid plugin id "${String(obj.id)}": must match ${VALID_ID_RE.source}`,
    );
  }
  if (typeof obj.name !== "string" || !obj.name.trim()) {
    throw new Error(`Plugin "${obj.id}" must declare a non-empty "name"`);
  }
  if (typeof obj.version !== "string" || !obj.version.trim()) {
    throw new Error(`Plugin "${obj.id}" must declare a non-empty "version"`);
  }

  const host = (obj.host ?? "daemon") as string;
  if (host !== "daemon" && host !== "client") {
    throw new Error(`Plugin "${obj.id}" has invalid host "${host}" (expected "daemon" | "client")`);
  }

  const permissionsRaw = Array.isArray(obj.permissions) ? obj.permissions : [];
  const permissions: Hq2PluginPermission[] = [];
  for (const p of permissionsRaw) {
    if (typeof p !== "string" || !VALID_PERMISSIONS.has(p as Hq2PluginPermission)) {
      throw new Error(`Plugin "${obj.id}" declares unknown permission "${String(p)}"`);
    }
    if (!permissions.includes(p as Hq2PluginPermission)) {
      permissions.push(p as Hq2PluginPermission);
    }
  }

  const server = typeof obj.server === "string" && obj.server.trim() ? obj.server.trim() : undefined;
  const client = typeof obj.client === "string" && obj.client.trim() ? obj.client.trim() : undefined;
  const templates = Array.isArray(obj.templates)
    ? obj.templates.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : undefined;
  const systemTemplates = Array.isArray(obj.systemTemplates)
    ? obj.systemTemplates.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : undefined;
  const skill = typeof obj.skill === "string" && obj.skill.trim() ? obj.skill.trim() : undefined;

  if (
    !server &&
    !client &&
    (!templates || templates.length === 0) &&
    (!systemTemplates || systemTemplates.length === 0) &&
    !skill
  ) {
    throw new Error(
      `Plugin "${obj.id}" must declare at least one of "server", "client", "templates", "systemTemplates", or "skill"`,
    );
  }

  const contributesRaw =
    obj.contributes && typeof obj.contributes === "object"
      ? (obj.contributes as Record<string, unknown>)
      : undefined;

  const contributes: Hq2PluginManifest["contributes"] = contributesRaw
    ? {
        harnesses: Array.isArray(contributesRaw.harnesses)
          ? (contributesRaw.harnesses as PluginHarnessContribution[])
          : undefined,
        views: Array.isArray(contributesRaw.views)
          ? (contributesRaw.views as PluginViewContribution[])
          : undefined,
        cli: Array.isArray(contributesRaw.cli)
          ? (contributesRaw.cli as PluginCliContribution[])
          : undefined,
      }
    : undefined;

  return {
    id: obj.id,
    name: obj.name.trim(),
    version: obj.version.trim(),
    description: typeof obj.description === "string" ? obj.description.trim() : undefined,
    host,
    permissions,
    server,
    client,
    templates,
    systemTemplates,
    skill,
    contributes,
  };
}

/**
 * Parses plugin installation specs:
 * - `./path/to/plugin`, `/abs/path`, `~/path` -> local
 * - `file:///path/to/git-repo#ref` or `https://...` or `git@...` -> git-url
 * - `owner/repo[/subdir][#ref]` -> github
 */
export function parsePluginSpec(spec: string): ParsedPluginSpec {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("Plugin spec cannot be empty");
  }

  // Git URLs (https://, http://, ssh://, git@, file://)
  if (/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/.test(trimmed)) {
    const [urlPart, ref] = splitHashRef(trimmed);
    const repoName = urlPart
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .filter(Boolean)
      .pop();
    return {
      kind: "git-url",
      raw: trimmed,
      cloneUrl: urlPart,
      ref,
      suggestedId: repoName?.toLowerCase().replace(/[^a-z0-9_-]+/g, "-"),
    };
  }

  // Local directory paths
  if (
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~") ||
    trimmed === "."
  ) {
    return {
      kind: "local",
      raw: trimmed,
      localPath: trimmed,
    };
  }

  // GitHub shorthand: owner/repo[/subdir][#ref]
  const [pathPart, ref] = splitHashRef(trimmed);
  const parts = pathPart.split("/").filter(Boolean);
  if (parts.length < 2) {
    throw new Error(
      `Invalid plugin spec "${spec}". Expected owner/repo[/subdir][#ref], a git URL, or a local path.`,
    );
  }
  const owner = parts[0]!;
  const repo = parts[1]!.replace(/\.git$/, "");
  const subdir = parts.length > 2 ? parts.slice(2).join("/") : undefined;

  return {
    kind: "github",
    raw: trimmed,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    subdir,
    ref,
    suggestedId: (subdir ? parts[parts.length - 1]! : repo)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-"),
  };
}

function splitHashRef(input: string): [string, string | undefined] {
  const idx = input.indexOf("#");
  if (idx === -1) return [input, undefined];
  const base = input.slice(0, idx);
  const ref = input.slice(idx + 1).trim();
  return [base, ref || undefined];
}

const READ_ONLY_APPROVAL_PLUGIN_ACTIONS = new Set(["status", "manifest", "help", "--help", "-h"]);

/**
 * Returns true only for explicitly read-only subcommands of approval-capable plugins
 * (e.g. `hq2 x slack status|manifest|help|channels list`).
 */
export function isReadOnlyApprovalPluginCliArgs(args: readonly string[]): boolean {
  const action = (args[0] ?? "help").trim().toLowerCase();
  if (READ_ONLY_APPROVAL_PLUGIN_ACTIONS.has(action)) return true;
  if (action === "channels" || action === "personas") {
    const subAction = (args[1] ?? "list").trim().toLowerCase();
    return subAction === "list";
  }
  return false;
}

export const OPERATOR_ONLY_PLUGIN_CLI_ERROR =
  "Refused: plugin configuration requires an operator shell (blocked inside managed agent, assistant, and helper sessions).";
