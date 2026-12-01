import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getHq2Paths } from "./paths.js";
import type { PermissionMode, TriStateToggle } from "./protocol.js";

export interface PluginTemplateEntry {
  pluginId: string;
  filePath: string;
}

export interface TeamTemplateDefaults {
  permissions?: PermissionMode;
  subagents?: TriStateToggle;
  swarmsAndWorkflows?: TriStateToggle;
}

export interface TeamTemplate {
  name: string;
  description: string;
  taskRequirement: "required" | "optional";
  suggestedRoles: string[];
  defaults: TeamTemplateDefaults;
  sharedSection: string;
  agentSections: Record<string, string>;
  restSection: string;
  source: "repo" | "user" | "builtin" | "plugin";
  pluginId?: string;
  filePath: string;
  rawContent: string;
}

export interface SystemPromptTemplate {
  name: string;
  description: string;
  variables: string[];
  body: string;
  source: "repo" | "user" | "builtin" | "plugin";
  pluginId?: string;
  filePath: string;
  rawContent: string;
}

export interface AllTemplatesResult {
  team: TeamTemplate[];
  system: SystemPromptTemplate[];
}

export interface RenderTemplateContext {
  team: {
    name: string;
    channel: string;
    baseRef: string;
    roster?: string;
  };
  agent: {
    name: string;
    role?: string;
    profile: string;
    branch: string;
    host: string;
    cwd: string;
    harness: string;
  };
  repo: {
    name: string;
    root: string;
  };
  board: {
    flags: string;
  };
  task?: string;
}

export interface RenderedAgentPrompt {
  persistentRules: string;
  initialPrompt: string;
}

/**
 * Parses a Markdown + YAML frontmatter team template into structured metadata
 * and `## Shared` / `## Agent: <name>` / `## Rest` sections.
 */
export function parseTeamTemplate(
  raw: string,
  meta: { source: TeamTemplate["source"]; filePath: string; pluginId?: string },
): TeamTemplate {
  const { frontmatter, body } = splitFrontmatter(raw);
  const fallbackName = basename(meta.filePath, ".md");

  const name = (frontmatter.name && typeof frontmatter.name === "string"
    ? frontmatter.name.trim()
    : fallbackName
  ).toLowerCase();

  const description =
    typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";

  const rawTask = typeof frontmatter.task === "string" ? frontmatter.task.trim().toLowerCase() : "optional";
  const taskRequirement: "required" | "optional" = rawTask === "required" ? "required" : "optional";

  const suggestedRoles = Array.isArray(frontmatter.suggested_roles)
    ? frontmatter.suggested_roles.map((r) => String(r).trim()).filter(Boolean)
    : [];

  const rawDefaults =
    frontmatter.defaults && typeof frontmatter.defaults === "object"
      ? (frontmatter.defaults as Record<string, unknown>)
      : {};

  const defaults: TeamTemplateDefaults = {
    permissions:
      typeof rawDefaults.permissions === "string"
        ? (rawDefaults.permissions.trim() as PermissionMode)
        : undefined,
    subagents:
      typeof rawDefaults.subagents === "string"
        ? (rawDefaults.subagents.trim() as TriStateToggle)
        : undefined,
    swarmsAndWorkflows:
      typeof (rawDefaults.swarms_and_workflows ?? rawDefaults.swarmsAndWorkflows) === "string"
        ? (String(rawDefaults.swarms_and_workflows ?? rawDefaults.swarmsAndWorkflows).trim() as TriStateToggle)
        : undefined,
  };

  let sharedSection = "";
  let restSection = "";
  const agentSections: Record<string, string> = {};

  type ActiveBucket =
    | { kind: "shared" }
    | { kind: "rest" }
    | { kind: "agent"; name: string }
    | null;

  let current: ActiveBucket = null;
  const buffers = {
    shared: [] as string[],
    rest: [] as string[],
    agents: new Map<string, string[]>(),
  };

  for (const line of body.split(/\r?\n/)) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      const heading = h2[1]!.trim();
      const lower = heading.toLowerCase();
      if (lower === "shared") {
        current = { kind: "shared" };
        continue;
      }
      if (lower === "rest") {
        current = { kind: "rest" };
        continue;
      }
      const agentMatch = /^(?:role|agent)\s*:\s*(.+)$/i.exec(heading);
      if (agentMatch) {
        const agentName = agentMatch[1]!.trim().toLowerCase();
        current = { kind: "agent", name: agentName };
        if (!buffers.agents.has(agentName)) buffers.agents.set(agentName, []);
        continue;
      }
    }

    if (!current) {
      // Content before any ## section defaults into Shared
      if (line.trim().length > 0 || buffers.shared.length > 0) {
        buffers.shared.push(line);
      }
    } else if (current.kind === "shared") {
      buffers.shared.push(line);
    } else if (current.kind === "rest") {
      buffers.rest.push(line);
    } else if (current.kind === "agent") {
      buffers.agents.get(current.name)!.push(line);
    }
  }

  sharedSection = buffers.shared.join("\n").trim();
  restSection = buffers.rest.join("\n").trim();
  for (const [k, lines] of buffers.agents.entries()) {
    agentSections[k] = lines.join("\n").trim();
  }

  return {
    name,
    description,
    taskRequirement,
    suggestedRoles,
    defaults,
    sharedSection,
    agentSections,
    restSection,
    source: meta.source,
    pluginId: meta.pluginId,
    filePath: meta.filePath,
    rawContent: raw,
  };
}

/**
 * Inspects frontmatter to check whether a Markdown template declares `kind: system`.
 */
export function isSystemPromptMarkdown(raw: string): boolean {
  const { frontmatter } = splitFrontmatter(raw);
  return typeof frontmatter.kind === "string" && frontmatter.kind.trim().toLowerCase() === "system";
}

/**
 * Parses a system / lifecycle prompt template (Markdown + YAML frontmatter).
 */
export function parseSystemPromptTemplate(
  raw: string,
  meta: { source: SystemPromptTemplate["source"]; filePath: string; pluginId?: string },
): SystemPromptTemplate {
  const { frontmatter, body } = splitFrontmatter(raw);
  const fallbackName = basename(meta.filePath, ".md");

  const name = (
    frontmatter.name && typeof frontmatter.name === "string"
      ? frontmatter.name.trim()
      : fallbackName
  ).toLowerCase();

  const description =
    typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";

  const variables = Array.isArray(frontmatter.variables)
    ? frontmatter.variables.map((v) => String(v).trim()).filter(Boolean)
    : [];

  return {
    name,
    description,
    variables,
    body: body.trim(),
    source: meta.source,
    pluginId: meta.pluginId,
    filePath: meta.filePath,
    rawContent: raw,
  };
}

/**
 * Interpolates `{{var}}` and `{{#if var}}...{{/if}}` against a flat string map.
 */
export function renderSystemPromptBody(
  body: string,
  vars: Record<string, string | number | undefined>,
): string {
  if (!body.trim()) return "";
  let out = body.replace(
    /\{\{#if\s+([a-zA-Z0-9_.]+)\s*\}\}([\s\S]*?)\{\{\/if\}\}/g,
    (_match, key: string, inner: string) => {
      const val = vars[key];
      const truthy = val !== undefined && String(val).trim().length > 0;
      return truthy ? inner.replace(/^\n/, "").replace(/\n$/, "") : "";
    },
  );
  out = out.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (match, key: string) =>
    key in vars && vars[key] !== undefined ? String(vars[key]) : match,
  );
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Renders `template` for a specific agent slot into a compaction-safe split:
 * - `persistentRules`: `## Shared` (injected into the harness's persistent system/rules flag)
 * - `initialPrompt`: `## Agent: <name>` (or `## Rest`) + optional task & joiner context
 */
export function renderTeamTemplateForAgent(
  template: TeamTemplate,
  ctx: RenderTemplateContext,
  options?: {
    midFlightJoiner?: boolean;
    joinTeamBody?: string;
    fallbackBody?: string;
  },
): RenderedAgentPrompt {
  const hasTask = Boolean(ctx.task && ctx.task.trim().length > 0);
  if (template.taskRequirement === "required" && !hasTask) {
    throw new Error(`Template "${template.name}" requires a task prompt.`);
  }

  const persistentRules = interpolate(template.sharedSection, ctx).trim();
  const explicitRoleKey = ctx.agent.role?.trim().toLowerCase();
  const nameKey = ctx.agent.name.toLowerCase();
  const roleRaw =
    (explicitRoleKey ? template.agentSections[explicitRoleKey] : undefined) ??
    template.agentSections[nameKey] ??
    template.restSection;
  const roleRendered = interpolate(roleRaw, ctx).trim();

  const promptParts: string[] = [];
  if (options?.midFlightJoiner) {
    const defaultJoinBody =
      "You are joining team `{{team.name}}` mid-flight as `{{agent.name}}` (profile `{{agent.profile}}`, branch `{{agent.branch}}`). Read recent messages in `{{team.channel}}` first so you catch up with current decisions and slices.";
    const joinBody = options.joinTeamBody !== undefined ? options.joinTeamBody : defaultJoinBody;
    const joinRendered = interpolate(joinBody, ctx).trim();
    if (joinRendered) {
      promptParts.push(joinRendered);
    }
  }
  if (hasTask) {
    promptParts.push(`Team Goal:\n${ctx.task!.trim()}`);
  }
  if (roleRendered) {
    promptParts.push(roleRendered);
  }
  if (promptParts.length === 0) {
    const defaultFallbackBody =
      "Coordinate with team `{{team.name}}` in `{{team.channel}}` using `--as {{agent.profile}}`.";
    const fallbackBody =
      options?.fallbackBody !== undefined ? options.fallbackBody : defaultFallbackBody;
    const fallbackRendered = interpolate(fallbackBody, ctx).trim();
    if (fallbackRendered) {
      promptParts.push(fallbackRendered);
    }
  }

  return {
    persistentRules,
    initialPrompt: promptParts.join("\n\n").trim(),
  };
}

export function getBuiltinTemplatesDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "templates"),
    resolve(here, "..", "templates"),
    resolve(process.cwd(), "templates"),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

export function getBuiltinSystemTemplatesDir(): string {
  return join(getBuiltinTemplatesDir(), "system");
}

function normalizePluginEntries(
  files?: Array<string | PluginTemplateEntry>,
): PluginTemplateEntry[] {
  return (files ?? []).map((item) =>
    typeof item === "string" ? { pluginId: "plugin", filePath: item } : item,
  );
}

/**
 * Loads all team templates with priority:
 * `<repo>/.hq2/templates/*.md` > `~/.hq2/templates/*.md` > plugin templates > built-in `templates/*.md`.
 */
export function loadAllTemplates(options?: {
  repoRoot?: string;
  hq2Home?: string;
  pluginTemplateFiles?: Array<string | PluginTemplateEntry>;
}): TeamTemplate[] {
  const paths = getHq2Paths(options?.hq2Home);
  const byName = new Map<string, TeamTemplate>();

  const loadDir = (dir: string, source: TeamTemplate["source"]) => {
    if (!existsSync(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      return;
    }
    for (const file of entries) {
      const fullPath = join(dir, file);
      try {
        const raw = readFileSync(fullPath, "utf8");
        if (isSystemPromptMarkdown(raw)) continue;
        const parsed = parseTeamTemplate(raw, {
          source,
          filePath: fullPath,
        });
        byName.set(parsed.name, parsed);
      } catch {
        // Ignore malformed template files so one bad file doesn't break the cockpit
      }
    }
  };

  // Lowest priority first so higher-priority sources override cleanly
  loadDir(getBuiltinTemplatesDir(), "builtin");

  for (const entry of normalizePluginEntries(options?.pluginTemplateFiles)) {
    if (!existsSync(entry.filePath)) continue;
    try {
      const raw = readFileSync(entry.filePath, "utf8");
      if (isSystemPromptMarkdown(raw)) continue;
      const parsed = parseTeamTemplate(raw, {
        source: "plugin",
        pluginId: entry.pluginId,
        filePath: entry.filePath,
      });
      byName.set(parsed.name, parsed);
    } catch {
      // ignore
    }
  }

  loadDir(paths.templatesDir, "user");
  if (options?.repoRoot) {
    loadDir(join(options.repoRoot, ".hq2", "templates"), "repo");
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Loads all system / lifecycle prompt templates with priority:
 * `<repo>/.hq2/templates/system/*.md` > `~/.hq2/templates/system/*.md` > plugin systemTemplates > built-in `templates/system/*.md`.
 */
export function loadAllSystemPrompts(options?: {
  repoRoot?: string;
  hq2Home?: string;
  pluginSystemTemplateFiles?: Array<string | PluginTemplateEntry>;
}): SystemPromptTemplate[] {
  const paths = getHq2Paths(options?.hq2Home);
  const byName = new Map<string, SystemPromptTemplate>();

  const loadDir = (dir: string, source: SystemPromptTemplate["source"]) => {
    if (!existsSync(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      return;
    }
    for (const file of entries) {
      const fullPath = join(dir, file);
      try {
        const parsed = parseSystemPromptTemplate(readFileSync(fullPath, "utf8"), {
          source,
          filePath: fullPath,
        });
        byName.set(parsed.name, parsed);
      } catch {
        // Ignore malformed files
      }
    }
  };

  loadDir(getBuiltinSystemTemplatesDir(), "builtin");

  for (const entry of normalizePluginEntries(options?.pluginSystemTemplateFiles)) {
    if (!existsSync(entry.filePath)) continue;
    try {
      const parsed = parseSystemPromptTemplate(readFileSync(entry.filePath, "utf8"), {
        source: "plugin",
        pluginId: entry.pluginId,
        filePath: entry.filePath,
      });
      byName.set(parsed.name, parsed);
    } catch {
      // ignore
    }
  }

  loadDir(paths.systemTemplatesDir, "user");
  if (options?.repoRoot) {
    loadDir(join(options.repoRoot, ".hq2", "templates", "system"), "repo");
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function loadAllTemplatesAndPrompts(options?: {
  repoRoot?: string;
  hq2Home?: string;
  pluginTemplateFiles?: Array<string | PluginTemplateEntry>;
  pluginSystemTemplateFiles?: Array<string | PluginTemplateEntry>;
}): AllTemplatesResult {
  return {
    team: loadAllTemplates(options),
    system: loadAllSystemPrompts(options),
  };
}

export function scaffoldTeamTemplateContent(name: string): string {
  return `---
name: ${name}
description: Custom team template
task: optional
suggested_roles:
  - lead
defaults:
  permissions: auto
  swarms_and_workflows: off
---
## Shared
You are \`{{agent.name}}\`{{#if agent.role}} (role: \`{{agent.role}}\`){{/if}} on team \`{{team.name}}\` (channel \`{{team.channel}}\`, \`--as {{agent.profile}}\`).
Run \`hq2 peers\` anytime to see active teammates, roles, and handles.

{{#if task}}
Goal:
{{task}}
{{/if}}

## Role: lead
Coordinate the team in \`{{team.channel}}\`.

## Rest
Contribute and report updates concisely in \`{{team.channel}}\`.
`;
}

export function scaffoldSystemPromptContent(name: string): string {
  return `---
name: ${name}
kind: system
description: Custom system prompt
variables: []
---
`;
}

function sanitizeTemplateFileStem(name: string): string {
  const clean = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean) throw new Error(`Invalid template name "${name}".`);
  return clean;
}

/**
 * Ensures a writable user or repo override file exists for the requested template,
 * copying from the active resolved template (builtin / plugin / user) if needed.
 */
export function prepareTemplateForEdit(params: {
  kind: "team" | "system";
  name: string;
  scope: "user" | "repo";
  repoRoot?: string;
  hq2Home?: string;
  pluginTemplateFiles?: Array<string | PluginTemplateEntry>;
  pluginSystemTemplateFiles?: Array<string | PluginTemplateEntry>;
}): { filePath: string; created: boolean } {
  const stem = sanitizeTemplateFileStem(params.name);
  const paths = getHq2Paths(params.hq2Home);
  if (params.scope === "repo" && !params.repoRoot) {
    throw new Error("Cannot create a repo template override: no git repository root.");
  }
  const baseDir =
    params.scope === "repo"
      ? params.kind === "system"
        ? join(params.repoRoot!, ".hq2", "templates", "system")
        : join(params.repoRoot!, ".hq2", "templates")
      : params.kind === "system"
        ? paths.systemTemplatesDir
        : paths.templatesDir;

  mkdirSync(baseDir, { recursive: true });
  const filePath = join(baseDir, `${stem}.md`);
  if (existsSync(filePath)) {
    return { filePath, created: false };
  }

  let initialContent: string | undefined;
  if (params.kind === "team") {
    const existing = loadAllTemplates({
      repoRoot: params.repoRoot,
      hq2Home: params.hq2Home,
      pluginTemplateFiles: params.pluginTemplateFiles,
    }).find((t) => t.name === stem);
    initialContent = existing?.rawContent ?? scaffoldTeamTemplateContent(stem);
  } else {
    const existing = loadAllSystemPrompts({
      repoRoot: params.repoRoot,
      hq2Home: params.hq2Home,
      pluginSystemTemplateFiles: params.pluginSystemTemplateFiles,
    }).find((t) => t.name === stem);
    initialContent = existing?.rawContent ?? scaffoldSystemPromptContent(stem);
  }

  writeFileSync(filePath, initialContent, "utf8");
  return { filePath, created: true };
}

/**
 * Deletes a user or repo override file so the template falls back to plugin / builtin defaults.
 */
export function resetTemplateOverride(params: {
  kind: "team" | "system";
  name: string;
  scope: "user" | "repo";
  repoRoot?: string;
  hq2Home?: string;
}): { deleted: boolean; filePath: string } {
  const stem = sanitizeTemplateFileStem(params.name);
  const paths = getHq2Paths(params.hq2Home);
  if (params.scope === "repo" && !params.repoRoot) {
    throw new Error("Cannot reset a repo template override: no git repository root.");
  }
  const baseDir =
    params.scope === "repo"
      ? params.kind === "system"
        ? join(params.repoRoot!, ".hq2", "templates", "system")
        : join(params.repoRoot!, ".hq2", "templates")
      : params.kind === "system"
        ? paths.systemTemplatesDir
        : paths.templatesDir;

  const filePath = join(baseDir, `${stem}.md`);
  if (!existsSync(filePath)) {
    return { deleted: false, filePath };
  }
  unlinkSync(filePath);
  return { deleted: true, filePath };
}

export function formatTeamRoster(
  members: Array<{
    name: string;
    profile: string;
    harness: string;
    host: string;
    branch?: string;
  }>,
): string {
  return members
    .map(
      (m) =>
        `- \`${m.name}\` (profile \`${m.profile}\`, Board mention \`@hq2/${m.profile}\`) — ${m.harness} on ${m.host}${m.branch ? ` (branch \`${m.branch}\`)` : ""}`,
    )
    .join("\n");
}

function interpolate(text: string, ctx: RenderTemplateContext): string {
  const vars: Record<string, string> = {
    "team.name": ctx.team.name,
    "team.channel": ctx.team.channel,
    "team.baseRef": ctx.team.baseRef,
    "team.roster": ctx.team.roster ?? "",
    "agent.name": ctx.agent.name,
    "agent.role": ctx.agent.role?.trim() ?? "",
    "agent.profile": ctx.agent.profile,
    "agent.branch": ctx.agent.branch,
    "agent.host": ctx.agent.host,
    "agent.cwd": ctx.agent.cwd,
    "agent.harness": ctx.agent.harness,
    "repo.name": ctx.repo.name,
    "repo.root": ctx.repo.root,
    "board.flags": ctx.board.flags,
    task: ctx.task?.trim() ?? "",
  };

  // Process {{#if <var>}}...{{/if}} blocks (e.g. task, agent.role)
  let out = text.replace(
    /\{\{#if\s+([a-zA-Z0-9_.]+)\s*\}\}([\s\S]*?)\{\{\/if\}\}/g,
    (_match, key: string, inner: string) => {
      const truthy = Boolean(vars[key] && vars[key]!.trim().length > 0);
      if (!truthy) return "";
      // Preserve inline conditionals like `{{#if agent.role}} (role: ...){{/if}}` without stripping leading space
      return inner.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    },
  );

  out = out.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (match, key: string) =>
    key in vars ? vars[key]! : match,
  );

  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Lightweight YAML frontmatter parser tailored to `hq2` template headers
 * (scalars, string arrays, and single-level nested key-value maps like `defaults:`).
 */
function splitFrontmatter(raw: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) {
    return { frontmatter: {}, body: raw };
  }

  const fmText = match[1]!;
  const body = match[2]!;
  const frontmatter: Record<string, unknown> = {};

  let pendingContainerKey: string | null = null;

  for (const rawLine of fmText.split(/\r?\n/)) {
    const stripped = stripInlineComment(rawLine);
    if (!stripped.trim()) continue;

    // Indented list item: `  - lead`
    const listItem = /^\s+-\s+(.+?)\s*$/.exec(stripped);
    if (listItem && pendingContainerKey) {
      const existing = frontmatter[pendingContainerKey];
      const arr = Array.isArray(existing) ? existing : [];
      arr.push(unquote(listItem[1]!));
      frontmatter[pendingContainerKey] = arr;
      continue;
    }

    // Indented map entry: `  permissions: auto`
    const mapEntry = /^\s+([a-zA-Z0-9_-]+)\s*:\s*(.*?)\s*$/.exec(stripped);
    if (mapEntry && pendingContainerKey) {
      const existing = frontmatter[pendingContainerKey];
      const map =
        existing && typeof existing === "object" && !Array.isArray(existing)
          ? (existing as Record<string, unknown>)
          : {};
      map[mapEntry[1]!] = unquote(mapEntry[2]!);
      frontmatter[pendingContainerKey] = map;
      continue;
    }

    // Top-level key: value
    const top = /^([a-zA-Z0-9_-]+)\s*:\s*(.*?)\s*$/.exec(stripped);
    if (top) {
      const key = top[1]!;
      const value = top[2]!;
      pendingContainerKey = null;

      if (value === "[]") {
        frontmatter[key] = [];
      } else if (value === "{}") {
        frontmatter[key] = {};
      } else if (value === "") {
        // Resolved dynamically by the first indented line (- item vs k: v)
        frontmatter[key] = key === "suggested_roles" || key === "variables" ? [] : {};
        pendingContainerKey = key;
      } else if (value.startsWith("[") && value.endsWith("]")) {
        frontmatter[key] = value
          .slice(1, -1)
          .split(",")
          .map((s) => unquote(s.trim()))
          .filter(Boolean);
      } else {
        frontmatter[key] = unquote(value);
      }
    }
  }

  return { frontmatter, body };
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}
