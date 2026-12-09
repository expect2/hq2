import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SlackAgentTokens, SlackTokens } from "./types.js";

const BOT_TOKEN_RE = /^xoxb-[A-Za-z0-9._-]+$/;
const APP_TOKEN_RE = /^xapp-[A-Za-z0-9._-]+$/;
const CONFIG_ACCESS_TOKEN_RE = /^xoxe\.xox[a-z]-[A-Za-z0-9._-]+$/;
const CONFIG_REFRESH_TOKEN_RE = /^xoxe-[A-Za-z0-9._-]+$/;
const ANY_SLACK_TOKEN_RE = /\b(?:xoxe\.xox[a-z]|xox[a-z]|xapp)-[A-Za-z0-9._-]+\b/g;

export const DEFAULT_KEYCHAIN_SERVICE = "hq2.slack";
export const KEYCHAIN_BOT_ACCOUNT = "bot_token";
export const KEYCHAIN_APP_ACCOUNT = "app_token";
export const KEYCHAIN_CONFIG_ACCESS_ACCOUNT = "config_access_token";
export const KEYCHAIN_CONFIG_REFRESH_ACCOUNT = "config_refresh_token";
export const KEYCHAIN_CONFIG_EXPIRES_ACCOUNT = "config_token_expires_at";
export const KEYCHAIN_AGENT_TOKENS_ACCOUNT = "agent_tokens_json";

export interface SecretCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type SecretCommandRunner = (
  cmd: string,
  args: string[],
  options?: { stdin?: string; timeoutMs?: number },
) => Promise<SecretCommandResult>;

export interface SlackSecretStore {
  load(): Promise<SlackTokens>;
  save(tokens: SlackTokens): Promise<void>;
  clear(): Promise<void>;
  deleteAgentToken?(agentKey: string): Promise<void>;
  describeBackend(): "keychain" | "file";
}

/**
 * Redacts any Slack tokens (`xoxe.xoxp-...`, `xoxe-...`, `xoxb-...`, `xapp-...`, `xoxp-...`, etc.)
 * in arbitrary text so logs, CLI output, and error messages never expose secrets.
 */
export function redactSecretsInText(text: string): string {
  return text.replace(ANY_SLACK_TOKEN_RE, "[REDACTED]");
}

/**
 * Formats a single token safely for status/log display without revealing any secret bytes.
 */
export function redactSlackToken(token?: string): string {
  if (!token || !token.trim()) return "not set";
  const trimmed = token.trim();
  if (trimmed.startsWith("xoxe.xoxp-")) return "xoxe.xoxp-[REDACTED]";
  if (trimmed.startsWith("xoxe-")) return "xoxe-[REDACTED]";
  if (trimmed.startsWith("xoxb-")) return "xoxb-[REDACTED]";
  if (trimmed.startsWith("xapp-")) return "xapp-[REDACTED]";
  if (trimmed.startsWith("xoxp-")) return "xoxp-[REDACTED]";
  return "[REDACTED]";
}

/**
 * Validates a Slack Bot User OAuth token (`xoxb-...`).
 * Never includes the raw token value in error messages.
 */
export function validateBotToken(raw: string): string {
  const token = raw.trim();
  if (!token) {
    throw new Error("Slack bot token is empty (expected a token starting with xoxb-).");
  }
  if (/[\r\n\0]/.test(token)) {
    throw new Error("Slack bot token contains invalid control characters.");
  }
  if (!BOT_TOKEN_RE.test(token)) {
    throw new Error("Invalid Slack bot token format (expected prefix xoxb-).");
  }
  return token;
}

/**
 * Validates a Slack App-Level Socket Mode token (`xapp-...`).
 * Never includes the raw token value in error messages.
 */
export function validateAppToken(raw: string): string {
  const token = raw.trim();
  if (!token) {
    throw new Error("Slack app token is empty (expected a token starting with xapp-).");
  }
  if (/[\r\n\0]/.test(token)) {
    throw new Error("Slack app token contains invalid control characters.");
  }
  if (!APP_TOKEN_RE.test(token)) {
    throw new Error("Invalid Slack app token format (expected prefix xapp-).");
  }
  return token;
}

/**
 * Validates a Slack App Configuration Access Token (`xoxe.xoxp-...`).
 * Never includes the raw token value in error messages.
 */
export function validateConfigAccessToken(raw: string): string {
  const token = raw.trim();
  if (!token) {
    throw new Error("Slack config access token is empty (expected a token starting with xoxe.xoxp-).");
  }
  if (/[\r\n\0]/.test(token)) {
    throw new Error("Slack config access token contains invalid control characters.");
  }
  if (!CONFIG_ACCESS_TOKEN_RE.test(token)) {
    throw new Error("Invalid Slack config access token format (expected prefix xoxe.xoxp-).");
  }
  return token;
}

/**
 * Validates a Slack App Configuration Refresh Token (`xoxe-...`).
 * Never includes the raw token value in error messages.
 */
export function validateConfigRefreshToken(raw: string): string {
  const token = raw.trim();
  if (!token) {
    throw new Error("Slack config refresh token is empty (expected a token starting with xoxe-).");
  }
  if (/[\r\n\0]/.test(token)) {
    throw new Error("Slack config refresh token contains invalid control characters.");
  }
  if (!CONFIG_REFRESH_TOKEN_RE.test(token)) {
    throw new Error("Invalid Slack config refresh token format (expected prefix xoxe-).");
  }
  return token;
}

function validateAgentKey(key: string): string {
  const clean = key.trim();
  if (!clean || /[\r\n\0]/.test(clean)) {
    throw new Error("Invalid Slack agent token key.");
  }
  return clean;
}

function validateClientSecret(raw: string): string {
  const secret = raw.trim();
  if (!secret || /[\r\n\0]/.test(secret)) {
    throw new Error("Invalid Slack client secret.");
  }
  return secret;
}

function validateAgentTokensEntry(entry: SlackAgentTokens): SlackAgentTokens {
  const out: SlackAgentTokens = {};
  if (entry.botToken !== undefined && entry.botToken.trim()) {
    out.botToken = validateBotToken(entry.botToken);
  }
  if (entry.appToken !== undefined && entry.appToken.trim()) {
    out.appToken = validateAppToken(entry.appToken);
  }
  if (entry.clientSecret !== undefined && entry.clientSecret.trim()) {
    out.clientSecret = validateClientSecret(entry.clientSecret);
  }
  if (!out.botToken && !out.clientSecret && !out.appToken) {
    throw new Error("Slack agent token entry must include botToken, appToken, or clientSecret.");
  }
  return out;
}

function parseAgentTokensMap(raw: unknown): Record<string, SlackAgentTokens> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, SlackAgentTokens> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.trim() || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const entry: SlackAgentTokens = {};
    if (typeof rec.botToken === "string" && rec.botToken.trim()) {
      entry.botToken = rec.botToken.trim();
    }
    if (typeof rec.appToken === "string" && rec.appToken.trim()) {
      entry.appToken = rec.appToken.trim();
    }
    if (typeof rec.clientSecret === "string" && rec.clientSecret.trim()) {
      entry.clientSecret = rec.clientSecret.trim();
    }
    if (entry.botToken || entry.clientSecret || entry.appToken) {
      out[key.trim()] = entry;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function escapeSecurityInteractiveArg(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("Keychain argument contains forbidden control characters.");
  }
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

export async function defaultSecretCommandRunner(
  cmd: string,
  args: string[],
  options?: { stdin?: string; timeoutMs?: number },
): Promise<SecretCommandResult> {
  return await new Promise<SecretCommandResult>((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timeoutMs = options?.timeoutMs ?? 15_000;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      rejectPromise(new Error(`Command "${cmd}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error(redactSecretsInText(err.message)));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        stdout,
        stderr,
        exitCode: typeof code === "number" ? code : 1,
      });
    });

    if (options?.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

function isKeychainNotFound(res: SecretCommandResult): boolean {
  return (
    res.exitCode === 44 ||
    /could not be found|SecKeychainSearchCopyNext/i.test(res.stderr)
  );
}

/**
 * macOS Keychain secret store.
 * Writes and deletes ALWAYS use `security -i` over stdin so raw tokens NEVER appear
 * in `ps` / process argv!
 */
export class MacKeychainSecretStore implements SlackSecretStore {
  private readonly service: string;
  private readonly runner: SecretCommandRunner;

  constructor(options?: { service?: string; runner?: SecretCommandRunner }) {
    this.service = options?.service ?? DEFAULT_KEYCHAIN_SERVICE;
    this.runner = options?.runner ?? defaultSecretCommandRunner;
  }

  describeBackend(): "keychain" {
    return "keychain";
  }

  private async readAccount(account: string): Promise<string | undefined> {
    const res = await this.runner("security", [
      "find-generic-password",
      "-w",
      "-a",
      account,
      "-s",
      this.service,
    ]);
    if (res.exitCode !== 0) {
      if (isKeychainNotFound(res)) return undefined;
      throw new Error(
        `Failed to read Slack secret (${account}) from macOS Keychain: ${redactSecretsInText(res.stderr.trim() || `exit ${res.exitCode}`)}`,
      );
    }
    const trimmed = res.stdout.trim();
    return trimmed || undefined;
  }

  private async runInteractiveScript(lines: string[], actionLabel: string): Promise<void> {
    if (lines.length === 0) return;
    const script = `${lines.join("\n")}\n`;
    const res = await this.runner("security", ["-i"], { stdin: script });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to ${actionLabel} Slack secrets in macOS Keychain: ${redactSecretsInText(res.stderr.trim() || `exit ${res.exitCode}`)}`,
      );
    }
  }

  async load(): Promise<SlackTokens> {
    const [botToken, appToken, configAccessToken, configRefreshToken, configExpiresRaw, agentJson] =
      await Promise.all([
        this.readAccount(KEYCHAIN_BOT_ACCOUNT),
        this.readAccount(KEYCHAIN_APP_ACCOUNT),
        this.readAccount(KEYCHAIN_CONFIG_ACCESS_ACCOUNT),
        this.readAccount(KEYCHAIN_CONFIG_REFRESH_ACCOUNT),
        this.readAccount(KEYCHAIN_CONFIG_EXPIRES_ACCOUNT),
        this.readAccount(KEYCHAIN_AGENT_TOKENS_ACCOUNT),
      ]);
    const out: SlackTokens = {};
    if (botToken) out.botToken = botToken;
    if (appToken) out.appToken = appToken;
    if (configAccessToken) out.configAccessToken = configAccessToken;
    if (configRefreshToken) out.configRefreshToken = configRefreshToken;
    if (configExpiresRaw) {
      const parsedNum = Number(configExpiresRaw);
      if (Number.isFinite(parsedNum) && parsedNum > 0) {
        out.configTokenExpiresAt = parsedNum;
      }
    }
    if (agentJson) {
      try {
        const parsed = JSON.parse(agentJson);
        const agents = parseAgentTokensMap(parsed);
        if (agents) out.agentTokens = agents;
      } catch {
        // ignore corrupt agent tokens entry rather than failing all loads
      }
    }
    return out;
  }

  async save(tokens: SlackTokens): Promise<void> {
    const lines: string[] = [];
    if (tokens.botToken !== undefined) {
      const validated = validateBotToken(tokens.botToken);
      lines.push(
        `add-generic-password -U -a ${escapeSecurityInteractiveArg(KEYCHAIN_BOT_ACCOUNT)} -s ${escapeSecurityInteractiveArg(this.service)} -w ${escapeSecurityInteractiveArg(validated)}`,
      );
    }
    if (tokens.appToken !== undefined) {
      const validated = validateAppToken(tokens.appToken);
      lines.push(
        `add-generic-password -U -a ${escapeSecurityInteractiveArg(KEYCHAIN_APP_ACCOUNT)} -s ${escapeSecurityInteractiveArg(this.service)} -w ${escapeSecurityInteractiveArg(validated)}`,
      );
    }
    if (tokens.configAccessToken !== undefined) {
      const validated = validateConfigAccessToken(tokens.configAccessToken);
      lines.push(
        `add-generic-password -U -a ${escapeSecurityInteractiveArg(KEYCHAIN_CONFIG_ACCESS_ACCOUNT)} -s ${escapeSecurityInteractiveArg(this.service)} -w ${escapeSecurityInteractiveArg(validated)}`,
      );
    }
    if (tokens.configRefreshToken !== undefined) {
      const validated = validateConfigRefreshToken(tokens.configRefreshToken);
      lines.push(
        `add-generic-password -U -a ${escapeSecurityInteractiveArg(KEYCHAIN_CONFIG_REFRESH_ACCOUNT)} -s ${escapeSecurityInteractiveArg(this.service)} -w ${escapeSecurityInteractiveArg(validated)}`,
      );
    }
    if (tokens.configTokenExpiresAt !== undefined) {
      const num = Math.floor(Number(tokens.configTokenExpiresAt));
      if (!Number.isFinite(num) || num <= 0) {
        throw new Error("Invalid Slack configTokenExpiresAt timestamp.");
      }
      lines.push(
        `add-generic-password -U -a ${escapeSecurityInteractiveArg(KEYCHAIN_CONFIG_EXPIRES_ACCOUNT)} -s ${escapeSecurityInteractiveArg(this.service)} -w ${escapeSecurityInteractiveArg(String(num))}`,
      );
    }
    if (tokens.agentTokens !== undefined) {
      const existingRaw = await this.readAccount(KEYCHAIN_AGENT_TOKENS_ACCOUNT).catch(() => undefined);
      let merged: Record<string, SlackAgentTokens> = {};
      if (existingRaw) {
        try {
          merged = parseAgentTokensMap(JSON.parse(existingRaw)) ?? {};
        } catch {
          merged = {};
        }
      }
      for (const [k, v] of Object.entries(tokens.agentTokens)) {
        const cleanKey = validateAgentKey(k);
        const prevEntry = merged[cleanKey] ?? {};
        const combined: SlackAgentTokens = {
          ...(prevEntry.botToken ? { botToken: prevEntry.botToken } : {}),
          ...(prevEntry.appToken ? { appToken: prevEntry.appToken } : {}),
          ...(prevEntry.clientSecret ? { clientSecret: prevEntry.clientSecret } : {}),
          ...v,
        };
        if (v.appToken === "") {
          delete combined.appToken;
        }
        merged[cleanKey] = validateAgentTokensEntry(combined);
      }
      const encoded = JSON.stringify(merged);
      lines.push(
        `add-generic-password -U -a ${escapeSecurityInteractiveArg(KEYCHAIN_AGENT_TOKENS_ACCOUNT)} -s ${escapeSecurityInteractiveArg(this.service)} -w ${escapeSecurityInteractiveArg(encoded)}`,
      );
    }
    await this.runInteractiveScript(lines, "store");
  }

  async deleteAgentToken(agentKey: string): Promise<void> {
    const cleanKey = validateAgentKey(agentKey);
    const existingRaw = await this.readAccount(KEYCHAIN_AGENT_TOKENS_ACCOUNT).catch(() => undefined);
    if (!existingRaw) return;
    let merged: Record<string, SlackAgentTokens> = {};
    try {
      merged = parseAgentTokensMap(JSON.parse(existingRaw)) ?? {};
    } catch {
      return;
    }
    if (!(cleanKey in merged)) return;
    delete merged[cleanKey];
    if (Object.keys(merged).length === 0) {
      const script = `delete-generic-password -a ${escapeSecurityInteractiveArg(KEYCHAIN_AGENT_TOKENS_ACCOUNT)} -s ${escapeSecurityInteractiveArg(this.service)}\n`;
      const res = await this.runner("security", ["-i"], { stdin: script });
      if (res.exitCode !== 0 && !isKeychainNotFound(res)) {
        throw new Error(
          `Failed to delete Slack agent secrets from macOS Keychain: ${redactSecretsInText(res.stderr.trim() || `exit ${res.exitCode}`)}`,
        );
      }
      return;
    }
    await this.runInteractiveScript(
      [
        `add-generic-password -U -a ${escapeSecurityInteractiveArg(KEYCHAIN_AGENT_TOKENS_ACCOUNT)} -s ${escapeSecurityInteractiveArg(this.service)} -w ${escapeSecurityInteractiveArg(JSON.stringify(merged))}`,
      ],
      "update",
    );
  }

  async clear(): Promise<void> {
    const accounts = [
      KEYCHAIN_BOT_ACCOUNT,
      KEYCHAIN_APP_ACCOUNT,
      KEYCHAIN_CONFIG_ACCESS_ACCOUNT,
      KEYCHAIN_CONFIG_REFRESH_ACCOUNT,
      KEYCHAIN_CONFIG_EXPIRES_ACCOUNT,
      KEYCHAIN_AGENT_TOKENS_ACCOUNT,
    ];
    for (const account of accounts) {
      const script = `delete-generic-password -a ${escapeSecurityInteractiveArg(account)} -s ${escapeSecurityInteractiveArg(this.service)}\n`;
      const res = await this.runner("security", ["-i"], { stdin: script });
      if (res.exitCode !== 0 && !isKeychainNotFound(res)) {
        throw new Error(
          `Failed to delete Slack secret (${account}) from macOS Keychain: ${redactSecretsInText(res.stderr.trim() || `exit ${res.exitCode}`)}`,
        );
      }
    }
  }
}

/**
 * Owner-only `0o600` JSON file fallback (used on Linux/WSL2 and in tests via `HQ2_SLACK_SECRETS_FILE`).
 * Enforces `0o700` parent directory and `chmodSync(tmp, 0o600)` BEFORE atomic rename.
 */
export class FileSecretStore implements SlackSecretStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = resolve(filePath);
  }

  describeBackend(): "file" {
    return "file";
  }

  private writeAtomic(next: SlackTokens): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);

    const tmpPath = join(dir, `.slack-secrets.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const body = `${JSON.stringify(next, null, 2)}\n`;
    writeFileSync(tmpPath, body, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, this.filePath);
    chmodSync(this.filePath, 0o600);
  }

  async load(): Promise<SlackTokens> {
    if (!existsSync(this.filePath)) return {};
    let parsed: unknown;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to read Slack secrets file: ${redactSecretsInText(msg)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const rec = parsed as Record<string, unknown>;
    const out: SlackTokens = {};
    if (typeof rec.botToken === "string" && rec.botToken.trim()) {
      out.botToken = rec.botToken.trim();
    }
    if (typeof rec.appToken === "string" && rec.appToken.trim()) {
      out.appToken = rec.appToken.trim();
    }
    if (typeof rec.configAccessToken === "string" && rec.configAccessToken.trim()) {
      out.configAccessToken = rec.configAccessToken.trim();
    }
    if (typeof rec.configRefreshToken === "string" && rec.configRefreshToken.trim()) {
      out.configRefreshToken = rec.configRefreshToken.trim();
    }
    if (typeof rec.configTokenExpiresAt === "number" && Number.isFinite(rec.configTokenExpiresAt)) {
      out.configTokenExpiresAt = rec.configTokenExpiresAt;
    }
    const agents = parseAgentTokensMap(rec.agentTokens);
    if (agents) {
      out.agentTokens = agents;
    }
    return out;
  }

  async save(tokens: SlackTokens): Promise<void> {
    const existing = await this.load().catch(() => ({} as SlackTokens));
    const next: SlackTokens = { ...existing };

    if (tokens.botToken !== undefined) {
      next.botToken = validateBotToken(tokens.botToken);
    }
    if (tokens.appToken !== undefined) {
      next.appToken = validateAppToken(tokens.appToken);
    }
    if (tokens.configAccessToken !== undefined) {
      next.configAccessToken = validateConfigAccessToken(tokens.configAccessToken);
    }
    if (tokens.configRefreshToken !== undefined) {
      next.configRefreshToken = validateConfigRefreshToken(tokens.configRefreshToken);
    }
    if (tokens.configTokenExpiresAt !== undefined) {
      const num = Math.floor(Number(tokens.configTokenExpiresAt));
      if (!Number.isFinite(num) || num <= 0) {
        throw new Error("Invalid Slack configTokenExpiresAt timestamp.");
      }
      next.configTokenExpiresAt = num;
    }
    if (tokens.agentTokens !== undefined) {
      const merged: Record<string, SlackAgentTokens> = { ...(existing.agentTokens ?? {}) };
      for (const [k, v] of Object.entries(tokens.agentTokens)) {
        const cleanKey = validateAgentKey(k);
        const prevEntry = merged[cleanKey] ?? {};
        const combined: SlackAgentTokens = {
          ...(prevEntry.botToken ? { botToken: prevEntry.botToken } : {}),
          ...(prevEntry.appToken ? { appToken: prevEntry.appToken } : {}),
          ...(prevEntry.clientSecret ? { clientSecret: prevEntry.clientSecret } : {}),
          ...v,
        };
        if (v.appToken === "") {
          delete combined.appToken;
        }
        merged[cleanKey] = validateAgentTokensEntry(combined);
      }
      next.agentTokens = merged;
    }

    this.writeAtomic(next);
  }

  async deleteAgentToken(agentKey: string): Promise<void> {
    const cleanKey = validateAgentKey(agentKey);
    const existing = await this.load().catch(() => ({} as SlackTokens));
    if (!existing.agentTokens || !(cleanKey in existing.agentTokens)) return;
    const nextAgents = { ...existing.agentTokens };
    delete nextAgents[cleanKey];
    const next: SlackTokens = { ...existing };
    if (Object.keys(nextAgents).length > 0) {
      next.agentTokens = nextAgents;
    } else {
      delete next.agentTokens;
    }
    this.writeAtomic(next);
  }

  async clear(): Promise<void> {
    if (!existsSync(this.filePath)) return;
    rmSync(this.filePath, { force: true });
  }
}

export async function clearAgentTokenFromStore(
  store: SlackSecretStore,
  agentKey: string,
): Promise<void> {
  if (typeof store.deleteAgentToken === "function") {
    await store.deleteAgentToken(agentKey);
  }
}

export function defaultSlackSecretsFilePath(hq2Home?: string): string {
  const base = hq2Home?.trim() || process.env.HQ2_HOME?.trim() || join(homedir(), ".hq2");
  return join(base, "plugins", "storage", "slack-secrets.json");
}

export function createSlackSecretStore(options?: {
  platform?: NodeJS.Platform;
  filePath?: string;
  hq2Home?: string;
  service?: string;
  runner?: SecretCommandRunner;
}): SlackSecretStore {
  const envFile = process.env.HQ2_SLACK_SECRETS_FILE?.trim();
  const explicitFile = options?.filePath?.trim() || envFile;
  if (explicitFile) {
    return new FileSecretStore(explicitFile);
  }
  const platform = options?.platform ?? process.platform;
  if (platform === "darwin") {
    return new MacKeychainSecretStore({
      service: options?.service,
      runner: options?.runner,
    });
  }
  return new FileSecretStore(defaultSlackSecretsFilePath(options?.hq2Home));
}
