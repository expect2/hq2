/**
 * Zero-dependency macOS iTerm2 Web Browser tab opener using iTerm2's bundled `it2` CLI
 * and an ephemeral `0o600` Dynamic Profile.
 *
 * Flow:
 * 1. Validate loopback-only local URL (`http://127.0.0.1` / `http://localhost`), macOS, and bundled `it2`.
 * 2. Atomically write a unique `0o600` Dynamic Profile (`Custom Command: "Browser"`, `Initial URL: url`).
 * 3. Poll `it2 profile list` until iTerm2 ingests the temporary GUID (failing fast if iTerm2/API is off).
 * 4. Resolve the current iTerm2 window (`ITERM_SESSION_ID` -> `app get-focus` -> `window list`).
 * 5. Open the tab via `it2 tab new --window <id> --profile <name>` (or `it2 window new --profile <name>`).
 * 6. Always delete the temporary Dynamic Profile in `finally` so no launch URL or stray profile remains.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isLocalViewerUrl, redactReviewUrlSecrets } from "./mac-viewer.js";

export const DEFAULT_IT2_BIN = "/Applications/iTerm.app/Contents/Resources/utilities/it2";
export const STALE_DYNAMIC_PROFILE_MAX_AGE_MS = 60_000;

const DEFAULT_POLL_INTERVAL_MS = 75;
const DEFAULT_PROFILE_POLL_TIMEOUT_MS = 2_500;
const DEFAULT_COMMAND_TIMEOUT_MS = 3_000;
const STALE_PROFILE_FILE_RE =
  /^hq2-open-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json(?:\.\d+\.tmp)?$/i;

export type ItermViewerResult =
  | { ok: true; windowId?: string; tabId?: string }
  | { ok: false; error: string };

export type ItermExecFn = (
  bin: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export interface ItermViewerOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  it2BinPath?: string;
  dynamicProfilesDir?: string;
  execIt2?: ItermExecFn;
  pollIntervalMs?: number;
  profilePollTimeoutMs?: number;
  commandTimeoutMs?: number;
  log?: (message: string) => void;
}

export function redactLaunchUrl(text: string): string {
  return redactReviewUrlSecrets(text);
}

/**
 * Best-effort cleanup of stale ephemeral `hq2-open-*.json` / `hq2-open-*.tmp` Dynamic Profile
 * files older than `maxAgeMs` (e.g. left behind after a prior SIGKILL). Never throws.
 */
export function sweepStaleDynamicProfiles(
  dynamicProfilesDir: string,
  maxAgeMs = STALE_DYNAMIC_PROFILE_MAX_AGE_MS,
): void {
  try {
    if (!existsSync(dynamicProfilesDir)) return;
    const now = Date.now();
    const threshold = Math.max(0, maxAgeMs);
    for (const entry of readdirSync(dynamicProfilesDir)) {
      if (!STALE_PROFILE_FILE_RE.test(entry)) continue;
      const fullPath = join(dynamicProfilesDir, entry);
      try {
        const st = lstatSync(fullPath);
        if (st.isFile() && now - st.mtimeMs > threshold) {
          unlinkSync(fullPath);
        }
      } catch {
        // ignore individual lstat/unlink races
      }
    }
  } catch {
    // best-effort sweep: ignore directory errors
  }
}

export function getDefaultDynamicProfilesDir(homeDir = homedir()): string {
  return join(homeDir, "Library", "Application Support", "iTerm2", "DynamicProfiles");
}

export function resolveIt2BinPath(opts?: {
  it2BinPath?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  if (opts?.it2BinPath) return opts.it2BinPath;
  const fromEnv = opts?.env?.HQ2_ITERM2_IT2_BIN?.trim();
  return fromEnv || DEFAULT_IT2_BIN;
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultExecIt2(
  bin: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 512 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || stdout?.trim() || err.message;
          reject(new Error(detail));
          return;
        }
        resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function extractSessionUuid(envSessionId: string): string {
  const trimmed = envSessionId.trim();
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
}

function findWindowIdInSessionJson(data: unknown, rawSessionId: string, uuid: string): string | undefined {
  const wantRaw = rawSessionId.trim().toLowerCase();
  const wantUuid = uuid.trim().toLowerCase();
  const matchesId = (candidate: unknown): boolean => {
    if (typeof candidate !== "string" || !candidate.trim()) return false;
    const lower = candidate.trim().toLowerCase();
    return lower === wantRaw || (wantUuid.length > 0 && lower === wantUuid);
  };

  const visit = (node: unknown, inheritedWindowId?: string): string | undefined => {
    if (!node) return undefined;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = visit(item, inheritedWindowId);
        if (found) return found;
      }
      return undefined;
    }
    if (typeof node === "object") {
      const rec = node as Record<string, unknown>;
      const ownWindowId =
        typeof rec.window_id === "string" && rec.window_id.trim()
          ? rec.window_id.trim()
          : typeof rec.windowId === "string" && rec.windowId.trim()
            ? rec.windowId.trim()
            : typeof rec.window === "string" && rec.window.trim()
              ? rec.window.trim()
              : inheritedWindowId;

      if (
        (matchesId(rec.id) ||
          matchesId(rec.session_id) ||
          matchesId(rec.sessionId) ||
          matchesId(rec.unique_identifier) ||
          matchesId(rec.uniqueIdentifier)) &&
        ownWindowId
      ) {
        return ownWindowId;
      }

      for (const val of Object.values(rec)) {
        if (val && typeof val === "object") {
          const found = visit(val, ownWindowId);
          if (found) return found;
        }
      }
    }
    return undefined;
  };

  return visit(data);
}

function parseWindowIdFromSessionText(stdout: string, rawSessionId: string, uuid: string): string | undefined {
  const wantRaw = rawSessionId.trim().toLowerCase();
  const wantUuid = uuid.trim().toLowerCase();
  for (const line of stdout.split("\n")) {
    const lower = line.toLowerCase();
    if (lower.includes(wantRaw) || (wantUuid.length > 0 && lower.includes(wantUuid))) {
      const m = /(pty-[A-Za-z0-9-]+)/.exec(line);
      if (m) return m[1];
    }
  }
  return undefined;
}

function parseWindowIdFromFocusOutput(stdout: string): string | undefined {
  const currentLine = /Current window:\s*(\S+)/i.exec(stdout);
  if (currentLine?.[1]) {
    const token = currentLine[1].trim();
    if (token && !/^(?:none|\(none\)|null)$/i.test(token)) {
      return token;
    }
  }
  const ptyMatch = /(pty-[A-Za-z0-9-]+)/.exec(stdout);
  return ptyMatch?.[1];
}

function parseWindowIdFromWindowList(stdout: string): string | undefined {
  const ptyMatch = /(pty-[A-Za-z0-9-]+)/.exec(stdout);
  return ptyMatch?.[1];
}

function parseCreatedTabId(stdout: string): string | undefined {
  const m = /Created new tab:\s*(\S+)/i.exec(stdout);
  return m?.[1]?.trim() || undefined;
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore
  }
}

/**
 * Opens local hq2 URLs (`http://127.0.0.1` / `http://localhost`) in a new iTerm2 Web Browser tab.
 * Never throws; always resolves `{ ok: true, ... }` or `{ ok: false, error }` within bounded timeouts.
 */
export class ItermViewer {
  private readonly opts: ItermViewerOptions;

  constructor(opts: ItermViewerOptions = {}) {
    this.opts = opts;
  }

  get platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

  async open(url: string): Promise<ItermViewerResult> {
    if (!isLocalViewerUrl(url)) {
      return {
        ok: false,
        error: "iTerm2 browser tab only opens http://127.0.0.1 and http://localhost URLs",
      };
    }
    if (this.platform !== "darwin") {
      return { ok: false, error: "iTerm2 browser tab requires macOS" };
    }

    const env = this.opts.env ?? process.env;
    const it2Bin = resolveIt2BinPath({ it2BinPath: this.opts.it2BinPath, env });
    if (!this.opts.execIt2 && !isExecutableFile(it2Bin)) {
      return {
        ok: false,
        error: "iTerm2 bundled it2 CLI not found (requires iTerm2 3.7+ with Enable Python API)",
      };
    }

    const execIt2 = this.opts.execIt2 ?? defaultExecIt2;
    const dynamicProfilesDir = this.opts.dynamicProfilesDir ?? getDefaultDynamicProfilesDir();
    const pollIntervalMs = Math.max(5, this.opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    const profilePollTimeoutMs = Math.max(
      50,
      this.opts.profilePollTimeoutMs ?? DEFAULT_PROFILE_POLL_TIMEOUT_MS,
    );
    const commandTimeoutMs = Math.max(50, this.opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);

    const id = randomUUID();
    const guid = `hq2-open-${id}`;
    const profileName = `hq2 Review ${id.slice(0, 8)}`;
    const profilePath = join(dynamicProfilesDir, `${guid}.json`);
    const tmpPath = `${profilePath}.${process.pid}.tmp`;

    try {
      mkdirSync(dynamicProfilesDir, { recursive: true, mode: 0o700 });
      sweepStaleDynamicProfiles(dynamicProfilesDir);
      const payload = JSON.stringify(
        {
          Profiles: [
            {
              Name: profileName,
              Guid: guid,
              "Custom Command": "Browser",
              "Initial URL": url,
            },
          ],
        },
        null,
        2,
      );
      writeFileSync(tmpPath, `${payload}\n`, { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // ignore on filesystems without chmod
      }
      renameSync(tmpPath, profilePath);

      // Wait until iTerm2 ingests the ephemeral Dynamic Profile (fail fast if iTerm2/API errors)
      const pollDeadline = Date.now() + profilePollTimeoutMs;
      let loaded = false;
      while (true) {
        const remaining = Math.max(1, pollDeadline - Date.now());
        const { stdout } = await execIt2(
          it2Bin,
          ["profile", "list"],
          Math.min(commandTimeoutMs, remaining),
        );
        if (stdout.includes(guid)) {
          loaded = true;
          break;
        }
        const left = pollDeadline - Date.now();
        if (left <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, left)));
      }
      if (!loaded) {
        return {
          ok: false,
          error: "Timed out waiting for iTerm2 to load temporary browser profile",
        };
      }

      const targetWindowId = await this.resolveTargetWindowId(
        execIt2,
        it2Bin,
        env,
        commandTimeoutMs,
      );

      let stdout: string;
      let usedWindowId = targetWindowId;
      if (targetWindowId) {
        try {
          ({ stdout } = await execIt2(
            it2Bin,
            ["tab", "new", "--window", targetWindowId, "--profile", profileName],
            commandTimeoutMs,
          ));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/no such window|window.*not found|invalid window|closed/i.test(msg)) {
            usedWindowId = undefined;
            ({ stdout } = await execIt2(
              it2Bin,
              ["window", "new", "--profile", profileName],
              commandTimeoutMs,
            ));
          } else {
            throw err;
          }
        }
      } else {
        ({ stdout } = await execIt2(
          it2Bin,
          ["window", "new", "--profile", profileName],
          commandTimeoutMs,
        ));
      }

      const tabId = parseCreatedTabId(stdout);
      const createdWinId = usedWindowId ?? parseWindowIdFromWindowList(stdout);
      return {
        ok: true,
        ...(createdWinId ? { windowId: createdWinId } : {}),
        ...(tabId ? { tabId } : {}),
      };
    } catch (err) {
      const safeMsg = redactLaunchUrl(err instanceof Error ? err.message : String(err));
      this.opts.log?.(`iTerm2 viewer open failed: ${safeMsg}`);
      return { ok: false, error: safeMsg };
    } finally {
      safeUnlink(tmpPath);
      safeUnlink(profilePath);
    }
  }

  private async resolveTargetWindowId(
    execIt2: ItermExecFn,
    it2Bin: string,
    env: NodeJS.ProcessEnv,
    commandTimeoutMs: number,
  ): Promise<string | undefined> {
    const rawSessionId = env.ITERM_SESSION_ID?.trim();
    if (rawSessionId) {
      const uuid = extractSessionUuid(rawSessionId);
      try {
        const { stdout } = await execIt2(it2Bin, ["session", "list", "--json"], commandTimeoutMs);
        const parsed = JSON.parse(stdout) as unknown;
        const winId = findWindowIdInSessionJson(parsed, rawSessionId, uuid);
        if (winId) return winId;
      } catch {
        try {
          const { stdout } = await execIt2(it2Bin, ["session", "list"], commandTimeoutMs);
          const winId = parseWindowIdFromSessionText(stdout, rawSessionId, uuid);
          if (winId) return winId;
        } catch {
          // fall through to focus/window list
        }
      }
    }

    try {
      const { stdout } = await execIt2(it2Bin, ["app", "get-focus"], commandTimeoutMs);
      const winId = parseWindowIdFromFocusOutput(stdout);
      if (winId) return winId;
    } catch {
      // fall through to window list
    }

    try {
      const { stdout } = await execIt2(it2Bin, ["window", "list"], commandTimeoutMs);
      const winId = parseWindowIdFromWindowList(stdout);
      if (winId) return winId;
    } catch {
      // fall through to new window
    }

    return undefined;
  }
}
