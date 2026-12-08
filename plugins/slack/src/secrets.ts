import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SlackTokens } from "./types.js";

const BOT_TOKEN_RE = /^xoxb-[A-Za-z0-9._-]+$/;
const APP_TOKEN_RE = /^xapp-[A-Za-z0-9._-]+$/;
const ANY_SLACK_TOKEN_RE = /\b(?:xox[a-z]|xapp)-[A-Za-z0-9._-]+\b/g;

export const DEFAULT_KEYCHAIN_SERVICE = "hq2.slack";
export const KEYCHAIN_BOT_ACCOUNT = "bot_token";
export const KEYCHAIN_APP_ACCOUNT = "app_token";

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
  describeBackend(): "keychain" | "file";
}

/**
 * Redacts any Slack tokens (`xoxb-...`, `xapp-...`, `xoxp-...`, etc.) in arbitrary text
 * so logs, CLI output, and error messages never expose secrets.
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
  if (trimmed.startsWith("xoxb-")) return "xoxb-[REDACTED]";
  if (trimmed.startsWith("xapp-")) return "xapp-[REDACTED]";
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

  async load(): Promise<SlackTokens> {
    const [botToken, appToken] = await Promise.all([
      this.readAccount(KEYCHAIN_BOT_ACCOUNT),
      this.readAccount(KEYCHAIN_APP_ACCOUNT),
    ]);
    const out: SlackTokens = {};
    if (botToken) out.botToken = botToken;
    if (appToken) out.appToken = appToken;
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
    if (lines.length === 0) return;

    const script = `${lines.join("\n")}\n`;
    const res = await this.runner("security", ["-i"], { stdin: script });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to store Slack secrets in macOS Keychain: ${redactSecretsInText(res.stderr.trim() || `exit ${res.exitCode}`)}`,
      );
    }
  }

  async clear(): Promise<void> {
    for (const account of [KEYCHAIN_BOT_ACCOUNT, KEYCHAIN_APP_ACCOUNT]) {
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

  async clear(): Promise<void> {
    if (!existsSync(this.filePath)) return;
    rmSync(this.filePath, { force: true });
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
