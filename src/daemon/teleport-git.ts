import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";

const execFileAsync = promisify(execFile);

export type TeleportGitMode = "patch" | "wip-commit" | "branch" | "none";

export const DEFAULT_MAX_UNTRACKED_BYTES = 50 * 1024 * 1024; // 50 MB

export interface GitWorkspaceInspection {
  isGitRepo: boolean;
  repoRoot?: string;
  originUrl?: string;
  branch?: string;
  headSha?: string;
  isDetachedHead: boolean;
  isDirty: boolean;
  dirtyCount: number;
  untrackedCount: number;
  aheadCount: number;
}

export interface TeleportGitPayload {
  mode: TeleportGitMode;
  originUrl?: string;
  branch?: string;
  headSha?: string;
  isDetachedHead?: boolean;
  repoSubdir?: string;
  /** Base64-encoded `git diff --cached --binary` (HEAD -> index) */
  stagedDiffBase64?: string;
  /** Base64-encoded `git diff --binary` (index -> working tree) */
  unstagedDiffBase64?: string;
  untrackedTarGzBase64?: string;
  untrackedFileCount?: number;
  untrackedTotalBytes?: number;
  gitBundleBase64?: string;
  bundleRef?: string;
  wipCommitCreated?: boolean;
  skippedFiles?: string[];
}

export interface MaterializeGitResult {
  ok: boolean;
  targetCwd: string;
  repoRoot?: string;
  branch?: string;
  headSha?: string;
  autoCloned?: boolean;
  appliedPatch?: boolean;
  extractedUntrackedCount?: number;
  usedBundle?: boolean;
  error?: string;
}

export interface ResolveTargetCwdParams {
  sourceCwd: string;
  sourceHome: string;
  targetHome: string;
  toCwd?: string;
  pathMappings?: Record<string, string>;
}

export interface ExportGitWorkspaceParams {
  cwd: string;
  gitMode?: TeleportGitMode;
  sessionName?: string;
  sessionId?: string;
  force?: boolean;
  maxUntrackedBytes?: number;
  allowBundleFallback?: boolean;
}

export interface MaterializeGitWorkspaceParams {
  targetCwd: string;
  payload: TeleportGitPayload;
  allowAutoClone?: boolean;
  maxUntrackedBytes?: number;
}

const SAFE_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

const EXCLUDED_UNTRACKED_SEGMENTS = new Set([".git", "node_modules"]);
const GIT_MAX_BUFFER = 64 * 1024 * 1024; // 64 MB for binary diffs / bundles
const GIT_ADD_BATCH_SIZE = 200;

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
  };
}

function formatExecError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { stderr?: string | Buffer; message?: string };
    const stderr =
      typeof e.stderr === "string"
        ? e.stderr.trim()
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString("utf8").trim()
          : "";
    if (stderr) return stderr;
    if (e.message) return e.message;
  }
  return String(err);
}

async function runGitText(cwd: string | undefined, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
}

async function runGitBuffer(cwd: string | undefined, args: string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: gitEnv(),
    encoding: "buffer",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

async function runGitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync("git", args, {
      cwd,
      env: gitEnv(),
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

function normalizePosixPath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  const norm = posix.normalize(trimmed.replace(/\\/g, "/"));
  if (norm.length > 1 && norm.endsWith("/")) {
    return norm.slice(0, -1);
  }
  return norm;
}

function expandTilde(input: string, homeDir: string): string {
  const trimmed = input.trim();
  const normHome = normalizePosixPath(homeDir);
  if (trimmed === "~") return normHome;
  if (trimmed.startsWith("~/")) {
    return normalizePosixPath(posix.join(normHome, trimmed.slice(2)));
  }
  return normalizePosixPath(trimmed);
}

/**
 * Resolves the destination working directory on a target host.
 * Priority:
 * 1. Explicit `toCwd` (expanding `~` against `targetHome`)
 * 2. Longest matching prefix in `pathMappings` (keys expand `~` against `sourceHome`, values against `targetHome`)
 * 3. Default `$HOME`-relative mapping (`sourceHome/...` -> `targetHome/...`)
 * 4. Original normalized `sourceCwd` if outside `sourceHome`
 */
export function resolveTargetCwd(params: ResolveTargetCwdParams): string {
  const normSourceHome = normalizePosixPath(params.sourceHome);
  const normTargetHome = normalizePosixPath(params.targetHome);
  const normSourceCwd = expandTilde(params.sourceCwd, normSourceHome);

  if (params.toCwd && params.toCwd.trim().length > 0) {
    return expandTilde(params.toCwd, normTargetHome);
  }

  if (params.pathMappings) {
    const entries = Object.entries(params.pathMappings)
      .map(([rawFrom, rawTo]) => ({
        from: expandTilde(rawFrom, normSourceHome),
        to: expandTilde(rawTo, normTargetHome),
      }))
      .filter((entry) => entry.from.length > 0 && entry.to.length > 0)
      .sort((a, b) => b.from.length - a.from.length);

    for (const { from, to } of entries) {
      if (normSourceCwd === from) {
        return to;
      }
      const prefix = from === "/" ? "/" : `${from}/`;
      if (normSourceCwd.startsWith(prefix)) {
        const suffix = normSourceCwd.slice(prefix.length);
        return normalizePosixPath(posix.join(to, suffix));
      }
    }
  }

  if (normSourceHome && normTargetHome) {
    if (normSourceCwd === normSourceHome) {
      return normTargetHome;
    }
    const homePrefix = normSourceHome === "/" ? "/" : `${normSourceHome}/`;
    if (normSourceCwd.startsWith(homePrefix)) {
      const rel = normSourceCwd.slice(homePrefix.length);
      return normalizePosixPath(posix.join(normTargetHome, rel));
    }
  }

  return normSourceCwd;
}

/**
 * Returns `true` for ANY `.env` or `.env.*` path at any directory depth
 * EXCEPT explicit safe templates (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`).
 * Comparison is case-insensitive to stay safe on case-insensitive filesystems (macOS APFS/HFS+).
 */
export function isSecretEnvPath(relPath: string): boolean {
  if (!relPath) return false;
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const lower = seg.toLowerCase();
    const isLast = i === segments.length - 1;
    if (lower === ".env") {
      return true;
    }
    if (lower.startsWith(".env.")) {
      if (isLast && SAFE_ENV_TEMPLATES.has(lower)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const rel = relative(rootDir, candidatePath);
  if (!rel) return true;
  if (rel === "..") return false;
  if (rel.startsWith("../") || rel.startsWith("..\\")) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  return true;
}

function resolveRealOrParent(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const missingParts: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingParts.unshift(basename(cursor));
    cursor = parent;
  }
  try {
    return join(realpathSync(cursor), ...missingParts);
  } catch {
    return abs;
  }
}

function isSafeRelativeArchivePath(
  rawPath: string,
  options?: { rejectNodeModules?: boolean },
): { ok: true; relPath: string } | { ok: false; reason: string } {
  const rejectNodeModules = options?.rejectNodeModules !== false;
  if (!rawPath || rawPath.includes("\0")) {
    return { ok: false, reason: "Empty or NUL-containing archive path" };
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || /^[A-Za-z]:/.test(rawPath)) {
    return { ok: false, reason: `Absolute path rejected: ${rawPath}` };
  }
  let cleaned = rawPath.replace(/\\/g, "/");
  while (cleaned.startsWith("./")) {
    cleaned = cleaned.slice(2);
  }
  cleaned = cleaned.replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") {
    return { ok: false, reason: `Root/empty path rejected: ${rawPath}` };
  }
  const segments = cleaned.split("/");
  for (const seg of segments) {
    if (!seg || seg === ".") {
      return { ok: false, reason: `Malformed path segment in archive: ${rawPath}` };
    }
    if (seg === "..") {
      return { ok: false, reason: `Path traversal rejected: ${rawPath}` };
    }
    if (seg === ".git" || (rejectNodeModules && EXCLUDED_UNTRACKED_SEGMENTS.has(seg))) {
      return { ok: false, reason: `Disallowed path segment "${seg}" rejected: ${rawPath}` };
    }
  }
  const normalized = segments.join("/");
  if (isSecretEnvPath(normalized)) {
    return { ok: false, reason: `Secret .env path rejected: ${normalized}` };
  }
  return { ok: true, relPath: normalized };
}

function validateSha(sha: string | undefined): sha is string {
  return typeof sha === "string" && /^[0-9a-f]{40,64}$/i.test(sha);
}

function validateBranchName(branch: string): boolean {
  if (!branch || branch.startsWith("-") || branch.includes("\0")) return false;
  if (branch.includes("..") || branch.includes("@{") || branch.includes("\\")) return false;
  if (/[\x00-\x1f\x7f ~^:?*[\]]/.test(branch)) return false;
  if (branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock")) {
    return false;
  }
  return true;
}

/**
 * Inspects a Git workspace cleanly without modifying any repository state.
 */
export async function inspectGitWorkspace(cwd: string): Promise<GitWorkspaceInspection> {
  const nonGit: GitWorkspaceInspection = {
    isGitRepo: false,
    isDetachedHead: false,
    isDirty: false,
    dirtyCount: 0,
    untrackedCount: 0,
    aheadCount: 0,
  };

  if (!cwd || !existsSync(cwd)) {
    return nonGit;
  }

  let repoRoot: string;
  try {
    const insideWorkTree = (await runGitText(cwd, ["rev-parse", "--is-inside-work-tree"])).trim();
    if (insideWorkTree !== "true") {
      return nonGit;
    }
    repoRoot = (await runGitText(cwd, ["rev-parse", "--show-toplevel"])).trim();
    if (!repoRoot) return nonGit;
  } catch {
    return nonGit;
  }

  let originUrl: string | undefined;
  try {
    const url = (await runGitText(repoRoot, ["remote", "get-url", "origin"])).trim();
    if (url) originUrl = url;
  } catch {
    originUrl = undefined;
  }

  let headSha: string | undefined;
  try {
    const sha = (await runGitText(repoRoot, ["rev-parse", "--verify", "HEAD"])).trim();
    if (sha) headSha = sha;
  } catch {
    headSha = undefined;
  }

  let branch: string | undefined;
  let isDetachedHead = false;
  try {
    const sym = (await runGitText(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
    if (sym) {
      branch = sym;
      isDetachedHead = false;
    } else {
      isDetachedHead = Boolean(headSha);
    }
  } catch {
    branch = undefined;
    isDetachedHead = Boolean(headSha);
  }

  let dirtyCount = 0;
  let untrackedCount = 0;
  try {
    const statusBuf = await runGitBuffer(repoRoot, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    const parsed = parsePorcelainZ(statusBuf);
    dirtyCount = parsed.dirtyCount;
    untrackedCount = parsed.untrackedCount;
  } catch {
    // Fail-closed: if git status fails on a git repo, treat as dirty
    dirtyCount = 1;
  }

  let aheadCount = 0;
  if (headSha) {
    aheadCount = await computeAheadCount(repoRoot, branch, originUrl);
  }

  return {
    isGitRepo: true,
    repoRoot,
    originUrl,
    branch,
    headSha,
    isDetachedHead,
    isDirty: dirtyCount > 0,
    dirtyCount,
    untrackedCount,
    aheadCount,
  };
}

function parsePorcelainZ(buf: Buffer): { dirtyCount: number; untrackedCount: number } {
  if (buf.length === 0) return { dirtyCount: 0, untrackedCount: 0 };
  const parts = buf.toString("utf8").split("\0");
  let dirtyCount = 0;
  let untrackedCount = 0;

  let i = 0;
  while (i < parts.length) {
    const entry = parts[i];
    i += 1;
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    if (xy === "??") {
      untrackedCount += 1;
      dirtyCount += 1;
    } else if (xy !== "!!") {
      dirtyCount += 1;
      // Renames/copies consume an extra NUL-terminated original path token
      if (xy.includes("R") || xy.includes("C")) {
        i += 1;
      }
    }
  }
  return { dirtyCount, untrackedCount };
}

async function computeAheadCount(
  repoRoot: string,
  branch: string | undefined,
  originUrl: string | undefined,
): Promise<number> {
  // 1. Upstream tracking branch if configured
  try {
    const out = (await runGitText(repoRoot, ["rev-list", "--count", "@{upstream}..HEAD"])).trim();
    const n = Number.parseInt(out, 10);
    if (Number.isFinite(n) && n >= 0) return n;
  } catch {
    // No upstream configured
  }

  // 2. Explicit refs/remotes/origin/<branch> if it exists
  if (branch) {
    const remoteRef = `refs/remotes/origin/${branch}`;
    if (await runGitOk(repoRoot, ["rev-parse", "--verify", "--quiet", `${remoteRef}^{commit}`])) {
      try {
        const out = (await runGitText(repoRoot, ["rev-list", "--count", `${remoteRef}..HEAD`])).trim();
        const n = Number.parseInt(out, 10);
        if (Number.isFinite(n) && n >= 0) return n;
      } catch {
        // fall through
      }
    }
  }

  // 3. Commits not yet on any origin remote ref (if origin is configured)
  if (originUrl) {
    try {
      const out = (
        await runGitText(repoRoot, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"])
      ).trim();
      const n = Number.parseInt(out, 10);
      if (Number.isFinite(n) && n >= 0) return n;
    } catch {
      return 0;
    }
  }

  return 0;
}

function parseNulSeparatedPaths(buf: Buffer): string[] {
  if (buf.length === 0) return [];
  return buf
    .toString("utf8")
    .split("\0")
    .filter((p) => p.length > 0);
}

// ---------------------------------------------------------------------------
// Minimal, strict POSIX USTAR + PAX tar.gz encoder & fail-closed decoder
// ---------------------------------------------------------------------------

interface TarFileEntry {
  kind: "file" | "dir" | "symlink";
  path: string;
  mode: number;
  mtime: number;
  data: Buffer;
  linkTarget?: string;
}

function formatOctal(value: number, width: number): string {
  const digits = Math.max(0, Math.floor(value)).toString(8);
  const maxDigits = width - 1;
  if (digits.length > maxDigits) {
    return "7".repeat(maxDigits) + "\0";
  }
  return digits.padStart(maxDigits, "0") + "\0";
}

function buildPaxData(records: Array<[string, string]>): Buffer {
  const chunks: Buffer[] = [];
  for (const [key, value] of records) {
    const body = ` ${key}=${value}\n`;
    const bodyBytes = Buffer.byteLength(body, "utf8");
    let totalLen = bodyBytes + String(bodyBytes).length;
    while (String(totalLen).length + bodyBytes !== totalLen) {
      totalLen = String(totalLen).length + bodyBytes;
    }
    chunks.push(Buffer.from(`${totalLen}${body}`, "utf8"));
  }
  return Buffer.concat(chunks);
}

function createTarHeaderBlock(opts: {
  name: string;
  mode: number;
  size: number;
  mtime: number;
  typeflag: string;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(opts.name, "utf8");
  nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100));

  header.write(formatOctal(opts.mode & 0o7777, 8), 100, 8, "ascii");
  header.write(formatOctal(0, 8), 108, 8, "ascii");
  header.write(formatOctal(0, 8), 116, 8, "ascii");
  header.write(formatOctal(opts.size, 12), 124, 12, "ascii");
  header.write(formatOctal(opts.mtime, 12), 136, 12, "ascii");
  // Checksum placeholder: 8 spaces
  header.fill(0x20, 148, 156);
  header.write(opts.typeflag, 156, 1, "ascii");

  if (opts.linkname) {
    const linkBuf = Buffer.from(opts.linkname, "utf8");
    linkBuf.copy(header, 157, 0, Math.min(linkBuf.length, 100));
  }

  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  let checksum = 0;
  for (let i = 0; i < 512; i++) {
    checksum += header[i]!;
  }
  const chkStr = checksum.toString(8).padStart(6, "0") + "\0 ";
  header.write(chkStr, 148, 8, "ascii");
  return header;
}

function padTo512(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function encodeTarGz(entries: TarFileEntry[]): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const typeflag = entry.kind === "symlink" ? "2" : entry.kind === "dir" ? "5" : "0";
    const size = entry.kind === "file" ? entry.data.length : 0;
    const linkname = entry.kind === "symlink" ? (entry.linkTarget ?? "") : "";

    const paxRecords: Array<[string, string]> = [];
    if (Buffer.byteLength(entry.path, "utf8") > 100 || /[^\x20-\x7e]/.test(entry.path)) {
      paxRecords.push(["path", entry.path]);
    }
    if (linkname && (Buffer.byteLength(linkname, "utf8") > 100 || /[^\x20-\x7e]/.test(linkname))) {
      paxRecords.push(["linkpath", linkname]);
    }
    if (size > 0o77777777777) {
      paxRecords.push(["size", String(size)]);
    }

    if (paxRecords.length > 0) {
      const paxData = buildPaxData(paxRecords);
      const paxHeader = createTarHeaderBlock({
        name: `PaxHeader/${basename(entry.path).slice(0, 80)}`,
        mode: 0o644,
        size: paxData.length,
        mtime: entry.mtime,
        typeflag: "x",
      });
      blocks.push(paxHeader, padTo512(paxData));
    }

    const header = createTarHeaderBlock({
      name: entry.path,
      mode: entry.mode,
      size,
      mtime: entry.mtime,
      typeflag,
      linkname,
    });
    blocks.push(header);
    if (size > 0) {
      blocks.push(padTo512(entry.data));
    }
  }

  // Standard 2x512 zero-byte EOF trailer
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function readTarString(buf: Buffer, start: number, length: number): string {
  let end = start;
  const limit = start + length;
  while (end < limit && buf[end] !== 0) {
    end += 1;
  }
  return buf.subarray(start, end).toString("utf8");
}

function readTarNumber(buf: Buffer, start: number, length: number): number {
  const first = buf[start] ?? 0;
  // GNU base-256 extension
  if ((first & 0x80) !== 0) {
    let val = first & 0x7f;
    for (let i = start + 1; i < start + length; i++) {
      val = val * 256 + (buf[i] ?? 0);
    }
    return val;
  }
  const raw = readTarString(buf, start, length).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid octal number in tar header: "${raw}"`);
  }
  return parsed;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = offset; i < offset + 512; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function verifyTarChecksum(buf: Buffer, offset: number): boolean {
  const expected = readTarNumber(buf, offset + 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : (buf[offset + i] ?? 0);
    unsignedSum += b;
    signedSum += b >= 128 ? b - 256 : b;
  }
  return expected === unsignedSum || expected === signedSum;
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let pos = 0;
  while (pos < data.length) {
    const spaceIdx = data.indexOf(0x20, pos);
    if (spaceIdx === -1) break;
    const lenStr = data.subarray(pos, spaceIdx).toString("ascii");
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || pos + recLen > data.length) {
      throw new Error("Malformed PAX extended header in untracked archive");
    }
    const record = data.subarray(spaceIdx + 1, pos + recLen).toString("utf8");
    const trimmed = record.endsWith("\n") ? record.slice(0, -1) : record;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx !== -1) {
      result[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1);
    }
    pos += recLen;
  }
  return result;
}

function decodeAndValidateUntrackedTarGz(
  compressed: Buffer,
  targetRoot: string,
  maxUntrackedBytes: number,
): TarFileEntry[] {
  if (compressed.length > maxUntrackedBytes + 1024 * 1024) {
    throw new Error(
      `Untracked archive compressed size (${compressed.length} bytes) exceeds maxUntrackedBytes (${maxUntrackedBytes} bytes)`,
    );
  }

  // Allow headroom for 512-byte tar headers while capping decompressed buffer against zip-bombs
  const maxDecompressedTarBytes = Math.min(
    maxUntrackedBytes + Math.max(4 * 1024 * 1024, Math.floor(maxUntrackedBytes * 0.5)),
    256 * 1024 * 1024,
  );

  let tarBuf: Buffer;
  try {
    tarBuf = gunzipSync(compressed, { maxOutputLength: maxDecompressedTarBytes });
  } catch (err) {
    throw new Error(`Failed to decompress untracked archive: ${formatExecError(err)}`);
  }

  if (tarBuf.length % 512 !== 0) {
    throw new Error("Corrupted untracked tar archive: length is not a multiple of 512 bytes");
  }

  const realTargetRoot = resolveRealOrParent(targetRoot);
  const entries: TarFileEntry[] = [];
  const declaredSymlinks = new Set<string>();
  let totalFileBytes = 0;

  let paxGlobal: Record<string, string> = {};
  let paxNext: Record<string, string> = {};
  let gnuLongName: string | undefined;
  let gnuLongLink: string | undefined;

  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    if (isZeroBlock(tarBuf, offset)) {
      offset += 512;
      continue;
    }

    if (!verifyTarChecksum(tarBuf, offset)) {
      throw new Error("Corrupted untracked tar archive: invalid header checksum");
    }

    const rawName = readTarString(tarBuf, offset, 100);
    const mode = readTarNumber(tarBuf, offset + 100, 8);
    let size = readTarNumber(tarBuf, offset + 124, 12);
    const mtime = readTarNumber(tarBuf, offset + 136, 12);
    const typeByte = tarBuf[offset + 156] ?? 0;
    const typeflag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const rawLinkname = readTarString(tarBuf, offset + 157, 100);
    const prefix = readTarString(tarBuf, offset + 345, 155);

    const effectivePax = { ...paxGlobal, ...paxNext };
    if (typeflag !== "x" && typeflag !== "g" && typeflag !== "L" && typeflag !== "K") {
      if (effectivePax.size) {
        const paxSize = Number.parseInt(effectivePax.size, 10);
        if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
      }
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuf.length) {
      throw new Error("Corrupted untracked tar archive: truncated entry data");
    }
    const data = tarBuf.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeflag === "x") {
      paxNext = { ...paxNext, ...parsePaxRecords(data) };
      continue;
    }
    if (typeflag === "g") {
      paxGlobal = { ...paxGlobal, ...parsePaxRecords(data) };
      continue;
    }
    if (typeflag === "L") {
      gnuLongName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (typeflag === "K") {
      gnuLongLink = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const ustarName = prefix ? `${prefix}/${rawName}` : rawName;
    const finalRawName = effectivePax.path ?? gnuLongName ?? ustarName;
    const finalRawLink = effectivePax.linkpath ?? gnuLongLink ?? rawLinkname;
    paxNext = {};
    gnuLongName = undefined;
    gnuLongLink = undefined;

    // Allow root directory placeholder "." or "./" if a standard tar tool emitted one
    if (typeflag === "5" && (finalRawName === "." || finalRawName === "./")) {
      continue;
    }

    if (typeflag !== "0" && typeflag !== "5" && typeflag !== "2") {
      throw new Error(`Disallowed tar entry type "${typeflag}" for path "${finalRawName}"`);
    }

    const safeCheck = isSafeRelativeArchivePath(finalRawName);
    if (!safeCheck.ok) {
      throw new Error(`Untracked archive rejected: ${safeCheck.reason}`);
    }
    const relPath = safeCheck.relPath;

    // Prevent traversing through any symlink previously declared in the same archive
    const segments = relPath.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      const parentRel = segments.slice(0, depth).join("/");
      if (declaredSymlinks.has(parentRel)) {
        throw new Error(
          `Untracked archive rejected: path "${relPath}" traverses through archive symlink "${parentRel}"`,
        );
      }
    }

    const absTarget = resolve(realTargetRoot, relPath);
    if (!isInsideDir(absTarget, realTargetRoot)) {
      throw new Error(`Untracked archive rejected: path "${relPath}" escapes target workspace`);
    }

    if (typeflag === "2") {
      if (!finalRawLink || finalRawLink.includes("\0")) {
        throw new Error(`Untracked archive rejected: invalid symlink target for "${relPath}"`);
      }
      if (
        finalRawLink.startsWith("/") ||
        finalRawLink.startsWith("\\") ||
        /^[A-Za-z]:/.test(finalRawLink)
      ) {
        throw new Error(
          `Untracked archive rejected: symlink "${relPath}" has absolute target "${finalRawLink}"`,
        );
      }
      const resolvedLinkDest = resolve(dirname(absTarget), finalRawLink);
      if (!isInsideDir(resolvedLinkDest, realTargetRoot)) {
        throw new Error(
          `Untracked archive rejected: symlink "${relPath}" -> "${finalRawLink}" escapes target workspace`,
        );
      }
      const linkRelToRoot = relative(realTargetRoot, resolvedLinkDest);
      if (isSecretEnvPath(linkRelToRoot)) {
        throw new Error(
          `Untracked archive rejected: symlink "${relPath}" targets secret .env path "${linkRelToRoot}"`,
        );
      }
      declaredSymlinks.add(relPath);
      entries.push({
        kind: "symlink",
        path: relPath,
        mode: mode || 0o777,
        mtime,
        data: Buffer.alloc(0),
        linkTarget: finalRawLink,
      });
    } else if (typeflag === "5") {
      entries.push({
        kind: "dir",
        path: relPath,
        mode: mode || 0o755,
        mtime,
        data: Buffer.alloc(0),
      });
    } else {
      totalFileBytes += data.length;
      if (totalFileBytes > maxUntrackedBytes) {
        throw new Error(
          `Untracked archive total size (${totalFileBytes} bytes) exceeds maxUntrackedBytes (${maxUntrackedBytes} bytes)`,
        );
      }
      entries.push({
        kind: "file",
        path: relPath,
        mode: mode || 0o644,
        mtime,
        data: Buffer.from(data),
      });
    }
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Export helpers
// ---------------------------------------------------------------------------

interface UntrackedScanResult {
  included: TarFileEntry[];
  skipped: string[];
  totalBytes: number;
}

async function scanSafeUntrackedFiles(
  repoRoot: string,
  maxUntrackedBytes: number,
): Promise<UntrackedScanResult> {
  const rawBuf = await runGitBuffer(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const candidates = parseNulSeparatedPaths(rawBuf);
  const realRoot = realpathSync(repoRoot);

  const included: TarFileEntry[] = [];
  const skipped: string[] = [];
  let totalBytes = 0;

  for (const relPath of candidates) {
    const safeCheck = isSafeRelativeArchivePath(relPath);
    if (!safeCheck.ok) {
      skipped.push(relPath);
      continue;
    }
    const cleanRel = safeCheck.relPath;
    const absPath = resolve(realRoot, cleanRel);
    if (!isInsideDir(absPath, realRoot)) {
      skipped.push(relPath);
      continue;
    }

    let lst;
    try {
      lst = lstatSync(absPath);
    } catch {
      skipped.push(relPath);
      continue;
    }

    const mtime = Math.floor(lst.mtimeMs / 1000);

    if (lst.isSymbolicLink()) {
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(absPath);
      } catch {
        skipped.push(relPath);
        continue;
      }
      if (
        !linkTarget ||
        linkTarget.startsWith("/") ||
        linkTarget.startsWith("\\") ||
        /^[A-Za-z]:/.test(linkTarget)
      ) {
        skipped.push(relPath);
        continue;
      }
      const resolvedLinkDest = resolve(dirname(absPath), linkTarget);
      if (!isInsideDir(resolvedLinkDest, realRoot)) {
        skipped.push(relPath);
        continue;
      }
      if (existsSync(resolvedLinkDest)) {
        try {
          const realDest = realpathSync(resolvedLinkDest);
          if (!isInsideDir(realDest, realRoot)) {
            skipped.push(relPath);
            continue;
          }
          const realRel = relative(realRoot, realDest);
          if (isSecretEnvPath(realRel)) {
            skipped.push(relPath);
            continue;
          }
        } catch {
          skipped.push(relPath);
          continue;
        }
      }
      const logicalRel = relative(realRoot, resolvedLinkDest);
      if (isSecretEnvPath(logicalRel)) {
        skipped.push(relPath);
        continue;
      }
      included.push({
        kind: "symlink",
        path: cleanRel,
        mode: 0o777,
        mtime,
        data: Buffer.alloc(0),
        linkTarget,
      });
    } else if (lst.isFile()) {
      totalBytes += lst.size;
      if (totalBytes > maxUntrackedBytes) {
        throw new Error(
          `Untracked files exceed maxUntrackedBytes limit (${totalBytes} > ${maxUntrackedBytes} bytes) at "${cleanRel}"`,
        );
      }
      const data = readFileSync(absPath);
      included.push({
        kind: "file",
        path: cleanRel,
        mode: lst.mode & 0o777,
        mtime,
        data,
      });
    } else {
      // Skip non-regular special files (FIFOs, sockets, device nodes)
      skipped.push(relPath);
    }
  }

  return { included, skipped, totalBytes };
}

async function createGitBundleBase64(
  repoRoot: string,
  refSpec: string,
): Promise<{ gitBundleBase64: string; bundleRef: string }> {
  const scratchDir = mkdtempSync(join(tmpdir(), "hq2-teleport-bundle-"));
  try {
    const bundlePath = join(scratchDir, "teleport.bundle");
    const refs = refSpec === "HEAD" ? ["HEAD"] : ["HEAD", refSpec];
    await runGitText(repoRoot, ["bundle", "create", bundlePath, ...refs]);
    const buf = readFileSync(bundlePath);
    return {
      gitBundleBase64: buf.toString("base64"),
      bundleRef: refSpec,
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

async function ensureCommitsTransferable(params: {
  repoRoot: string;
  originUrl?: string;
  branch?: string;
  headSha: string;
  isDetachedHead: boolean;
  allowBundleFallback: boolean;
}): Promise<{ gitBundleBase64?: string; bundleRef?: string }> {
  const { repoRoot, originUrl, branch, headSha, isDetachedHead, allowBundleFallback } = params;
  const bundleRefSpec = !isDetachedHead && branch ? `refs/heads/${branch}` : "HEAD";

  if (!originUrl) {
    if (!allowBundleFallback) {
      throw new Error(
        `Repository at ${repoRoot} has no "origin" remote configured and git bundle fallback is disabled`,
      );
    }
    return createGitBundleBase64(repoRoot, bundleRefSpec);
  }

  // If on a named branch, check whether origin already has this exact commit on refs/heads/<branch>, else push
  if (!isDetachedHead && branch) {
    let originHasExactSha = false;
    try {
      const lsOut = (await runGitText(repoRoot, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`])).trim();
      const firstLine = lsOut.split(/\r?\n/)[0] ?? "";
      const remoteSha = firstLine.split(/\s+/)[0] ?? "";
      if (remoteSha === headSha) {
        originHasExactSha = true;
      }
    } catch {
      originHasExactSha = false;
    }

    if (originHasExactSha) {
      return {};
    }

    try {
      await runGitText(repoRoot, ["push", "origin", `HEAD:refs/heads/${branch}`]);
      return {};
    } catch (pushErr) {
      if (!allowBundleFallback) {
        throw new Error(
          `Failed to push branch "${branch}" to origin (${formatExecError(pushErr)}) and bundle fallback is disabled`,
        );
      }
      return createGitBundleBase64(repoRoot, bundleRefSpec);
    }
  }

  // Detached HEAD with origin configured: check if commit is already present on origin remote refs
  try {
    const branches = (
      await runGitText(repoRoot, ["branch", "-r", "--contains", headSha, "origin/*"])
    ).trim();
    if (branches.length > 0) {
      return {};
    }
  } catch {
    // Commit not present on origin
  }

  if (!allowBundleFallback) {
    throw new Error(
      `Detached HEAD ${headSha.slice(0, 8)} is not present on origin and bundle fallback is disabled`,
    );
  }
  return createGitBundleBase64(repoRoot, "HEAD");
}

async function runGitBatched(repoRoot: string, baseArgs: string[], paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += GIT_ADD_BATCH_SIZE) {
    const batch = paths.slice(i, i + GIT_ADD_BATCH_SIZE);
    await runGitText(repoRoot, [...baseArgs, "--", ...batch]);
  }
}

/**
 * Exports a Git workspace according to `gitMode` ("patch" | "wip-commit" | "branch" | "none").
 * Never exports or commits secret `.env*` files (except `.env.example`, `.env.sample`, `.env.template`, `.env.dist`).
 */
export async function exportGitWorkspace(
  params: ExportGitWorkspaceParams,
): Promise<TeleportGitPayload> {
  const maxUntrackedBytes = params.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
  const allowBundleFallback = params.allowBundleFallback !== false;

  if (params.gitMode === "none") {
    return { mode: "none" };
  }

  const inspection = await inspectGitWorkspace(params.cwd);
  const effectiveMode: TeleportGitMode =
    params.gitMode ?? (!inspection.isGitRepo ? "none" : inspection.isDirty ? "patch" : "branch");

  if (effectiveMode === "none") {
    return { mode: "none" };
  }

  if (!inspection.isGitRepo || !inspection.repoRoot) {
    throw new Error(
      `Cannot export Git workspace in "${effectiveMode}" mode: "${params.cwd}" is not a Git repository`,
    );
  }

  const repoRoot = inspection.repoRoot;
  const realRoot = realpathSync(repoRoot);
  const realCwd = realpathSync(params.cwd);
  const relSubdir = relative(realRoot, realCwd);
  const repoSubdir = relSubdir && relSubdir !== "." ? relSubdir : undefined;

  if (effectiveMode === "branch") {
    if (!inspection.headSha) {
      throw new Error(`Cannot export in "branch" mode: repository at ${repoRoot} has no commits yet`);
    }
    if (inspection.isDirty && !params.force) {
      throw new Error(
        `Cannot export in "branch" mode: working tree at ${repoRoot} has ${inspection.dirtyCount} uncommitted change(s). Commit changes, use "patch" or "wip-commit", or pass force.`,
      );
    }
    const transfer = await ensureCommitsTransferable({
      repoRoot,
      originUrl: inspection.originUrl,
      branch: inspection.branch,
      headSha: inspection.headSha,
      isDetachedHead: inspection.isDetachedHead,
      allowBundleFallback,
    });
    return {
      mode: "branch",
      originUrl: inspection.originUrl,
      branch: inspection.branch,
      headSha: inspection.headSha,
      isDetachedHead: inspection.isDetachedHead,
      repoSubdir,
      ...transfer,
    };
  }

  if (effectiveMode === "wip-commit") {
    const skippedFiles: string[] = [];

    // 1. Unstage any secret .env* files that might already be in the index
    const stagedBuf = await runGitBuffer(repoRoot, ["diff", "--cached", "--name-only", "-z"]);
    const alreadyStaged = parseNulSeparatedPaths(stagedBuf);
    const stagedSecrets = alreadyStaged.filter((p) => isSecretEnvPath(p));
    if (stagedSecrets.length > 0) {
      skippedFiles.push(...stagedSecrets);
      if (inspection.headSha) {
        await runGitBatched(repoRoot, ["reset", "-q", "HEAD"], stagedSecrets);
      } else {
        await runGitBatched(repoRoot, ["rm", "--cached", "--quiet"], stagedSecrets);
      }
    }

    // 2. Stage non-secret tracked unstaged modifications & deletions
    const unstagedTrackedBuf = await runGitBuffer(repoRoot, ["diff", "--name-only", "-z"]);
    const unstagedTracked = parseNulSeparatedPaths(unstagedTrackedBuf);
    const safeTracked: string[] = [];
    for (const p of unstagedTracked) {
      if (isSecretEnvPath(p)) {
        skippedFiles.push(p);
      } else {
        safeTracked.push(p);
      }
    }
    if (safeTracked.length > 0) {
      await runGitBatched(repoRoot, ["add"], safeTracked);
    }

    // 3. Stage safe non-secret untracked files (excluding .env*, .git/, node_modules/, escaping symlinks)
    const untrackedScan = await scanSafeUntrackedFiles(repoRoot, maxUntrackedBytes);
    skippedFiles.push(...untrackedScan.skipped);
    const safeUntrackedPaths = untrackedScan.included.map((e) => e.path);
    if (safeUntrackedPaths.length > 0) {
      await runGitBatched(repoRoot, ["add"], safeUntrackedPaths);
    }

    // 4. Commit if anything is staged
    const finalStagedBuf = await runGitBuffer(repoRoot, ["diff", "--cached", "--name-only", "-z"]);
    const finalStaged = parseNulSeparatedPaths(finalStagedBuf);
    let wipCommitCreated = false;
    let headSha = inspection.headSha;

    if (finalStaged.length > 0) {
      // Defense-in-depth: double-check ZERO secret .env* files are staged before committing
      const leaked = finalStaged.filter((p) => isSecretEnvPath(p));
      if (leaked.length > 0) {
        throw new Error(`Refusing to commit secret .env path(s): ${leaked.join(", ")}`);
      }
      const labelName = (params.sessionName || "session").trim() || "session";
      const shortId = ((params.sessionId || "local").trim() || "local").slice(0, 8);
      const commitMsg = `wip: teleport ${labelName} (${shortId})`;

      const commitArgs: string[] = [];
      const hasName = await runGitOk(repoRoot, ["config", "--get", "user.name"]);
      const hasEmail = await runGitOk(repoRoot, ["config", "--get", "user.email"]);
      if (!hasName) commitArgs.push("-c", "user.name=hq2-teleport");
      if (!hasEmail) commitArgs.push("-c", "user.email=hq2-teleport@local");
      commitArgs.push("commit", "--no-verify", "-m", commitMsg);

      await runGitText(repoRoot, commitArgs);
      headSha = (await runGitText(repoRoot, ["rev-parse", "--verify", "HEAD"])).trim();
      wipCommitCreated = true;
    }

    if (!headSha) {
      throw new Error(`Cannot export in "wip-commit" mode: repository at ${repoRoot} has no commits`);
    }

    const transfer = await ensureCommitsTransferable({
      repoRoot,
      originUrl: inspection.originUrl,
      branch: inspection.branch,
      headSha,
      isDetachedHead: inspection.isDetachedHead,
      allowBundleFallback,
    });

    return {
      mode: "wip-commit",
      originUrl: inspection.originUrl,
      branch: inspection.branch,
      headSha,
      isDetachedHead: inspection.isDetachedHead,
      repoSubdir,
      wipCommitCreated,
      ...(skippedFiles.length > 0 ? { skippedFiles: [...new Set(skippedFiles)] } : {}),
      ...transfer,
    };
  }

  // effectiveMode === "patch"
  if (!inspection.headSha) {
    throw new Error(`Cannot export in "patch" mode: repository at ${repoRoot} has no commits yet`);
  }

  const skippedFiles: string[] = [];

  // 1. Ensure committed HEAD is pushed to origin or bundled
  const transfer = await ensureCommitsTransferable({
    repoRoot,
    originUrl: inspection.originUrl,
    branch: inspection.branch,
    headSha: inspection.headSha,
    isDetachedHead: inspection.isDetachedHead,
    allowBundleFallback,
  });

  // 2. Capture staged diff (HEAD -> index) and unstaged diff (index -> working tree) separately
  const stagedNamesBuf = await runGitBuffer(repoRoot, [
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "-z",
  ]);
  const stagedNames = parseNulSeparatedPaths(stagedNamesBuf);
  const secretStaged = stagedNames.filter((p) => isSecretEnvPath(p));
  if (secretStaged.length > 0) {
    throw new Error(
      `Refusing to export patch: secret .env file(s) are staged in the Git index (${secretStaged.join(", ")}). Unstage them before teleporting.`,
    );
  }

  let stagedDiffBuf: Buffer = Buffer.alloc(0);
  if (stagedNames.length > 0) {
    stagedDiffBuf = await runGitBuffer(repoRoot, ["diff", "--cached", "--binary"]);
  }

  const unstagedNamesBuf = await runGitBuffer(repoRoot, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
  ]);
  const unstagedNames = parseNulSeparatedPaths(unstagedNamesBuf);
  const secretUnstaged = unstagedNames.filter((p) => isSecretEnvPath(p));
  let unstagedDiffBuf: Buffer = Buffer.alloc(0);

  if (unstagedNames.length > 0) {
    if (secretUnstaged.length === 0) {
      unstagedDiffBuf = await runGitBuffer(repoRoot, ["diff", "--binary"]);
    } else {
      skippedFiles.push(...secretUnstaged);
      const nonSecretUnstaged = unstagedNames.filter((p) => !isSecretEnvPath(p));
      if (nonSecretUnstaged.length > 0) {
        unstagedDiffBuf = await runGitBuffer(repoRoot, [
          "diff",
          "--binary",
          "--no-renames",
          "--",
          ...nonSecretUnstaged,
        ]);
      }
    }
  }

  // 3. Scan and archive non-secret untracked files
  const untrackedScan = await scanSafeUntrackedFiles(repoRoot, maxUntrackedBytes);
  skippedFiles.push(...untrackedScan.skipped);

  let untrackedTarGzBase64: string | undefined;
  let untrackedFileCount: number | undefined;
  let untrackedTotalBytes: number | undefined;

  if (untrackedScan.included.length > 0) {
    const tarGz = encodeTarGz(untrackedScan.included);
    untrackedTarGzBase64 = tarGz.toString("base64");
    untrackedFileCount = untrackedScan.included.length;
    untrackedTotalBytes = untrackedScan.totalBytes;
  }

  return {
    mode: "patch",
    originUrl: inspection.originUrl,
    branch: inspection.branch,
    headSha: inspection.headSha,
    isDetachedHead: inspection.isDetachedHead,
    repoSubdir,
    ...(stagedDiffBuf.length > 0 ? { stagedDiffBase64: stagedDiffBuf.toString("base64") } : {}),
    ...(unstagedDiffBuf.length > 0 ? { unstagedDiffBase64: unstagedDiffBuf.toString("base64") } : {}),
    ...(untrackedTarGzBase64 ? { untrackedTarGzBase64, untrackedFileCount, untrackedTotalBytes } : {}),
    ...(skippedFiles.length > 0 ? { skippedFiles: [...new Set(skippedFiles)] } : {}),
    ...transfer,
  };
}

// ---------------------------------------------------------------------------
// Materialize helpers (fail-closed)
// ---------------------------------------------------------------------------

function parseNumstatZPaths(buf: Buffer): string[] {
  if (buf.length === 0) return [];
  const tokens = buf.toString("utf8").split("\0");
  const paths: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    i += 1;
    if (!tok) continue;
    const firstTab = tok.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = tok.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const pathPart = tok.slice(secondTab + 1);
    if (pathPart.length > 0) {
      paths.push(pathPart);
    } else {
      // Rename/copy entry in -z mode: next two tokens are oldPath and newPath
      const oldPath = tokens[i];
      const newPath = tokens[i + 1];
      i += 2;
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
    }
  }
  return paths;
}

async function hasCommit(repoRoot: string, sha: string): Promise<boolean> {
  return runGitOk(repoRoot, ["cat-file", "-e", `${sha}^{commit}`]);
}

async function isAncestor(repoRoot: string, ancestorSha: string, descendantSha: string): Promise<boolean> {
  return runGitOk(repoRoot, ["merge-base", "--is-ancestor", ancestorSha, descendantSha]);
}

async function hasCommonHistory(repoRoot: string, shaA: string, shaB: string): Promise<boolean> {
  return runGitOk(repoRoot, ["merge-base", shaA, shaB]);
}

async function getRefCommitSha(repoRoot: string, ref: string): Promise<string | undefined> {
  try {
    const sha = (await runGitText(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

function resolveCloneDir(targetCwd: string, repoSubdir?: string): string {
  const absTarget = resolve(targetCwd);
  if (!repoSubdir) return absTarget;
  const cleanSub = repoSubdir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!cleanSub) return absTarget;
  const suffix = `/${cleanSub}`;
  const normTarget = absTarget.replace(/\\/g, "/");
  if (normTarget.endsWith(suffix)) {
    return resolve(normTarget.slice(0, -suffix.length) || "/");
  }
  return absTarget;
}

function verifyParentNoSymlinkEscape(realTargetRoot: string, relPath: string): void {
  const segments = relPath.split("/");
  let cursor = realTargetRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = join(cursor, segments[i]!);
    if (existsSync(cursor)) {
      const lst = lstatSync(cursor);
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing to extract through existing symlink directory: ${cursor}`);
      }
      if (!lst.isDirectory()) {
        throw new Error(`Expected directory while extracting untracked file, found file: ${cursor}`);
      }
      const realCursor = realpathSync(cursor);
      if (!isInsideDir(realCursor, realTargetRoot)) {
        throw new Error(`Parent directory escapes target workspace: ${cursor}`);
      }
    }
  }
}

/**
 * Materializes an exported `TeleportGitPayload` onto `targetCwd` with strict fail-closed guarantees:
 * - Auto-clones `originUrl` (or bundle) if `targetCwd` does not exist and `allowAutoClone !== false`.
 * - Refuses WITHOUT modifying any pre-existing file if `targetCwd` is an occupied non-Git directory,
 *   a dirty Git working tree, or a divergent Git checkout that cannot cleanly reach `headSha`.
 * - Re-enforces `isSecretEnvPath`, path-traversal rejection, symlink containment, and size limits
 *   on import before writing any files.
 * - Restores the target working tree cleanly on failure and verifies final `HEAD === payload.headSha`.
 */
export async function materializeGitWorkspace(
  params: MaterializeGitWorkspaceParams,
): Promise<MaterializeGitResult> {
  const { targetCwd, payload } = params;
  const allowAutoClone = params.allowAutoClone !== false;
  const maxUntrackedBytes = params.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;

  if (payload.mode === "none") {
    return { ok: true, targetCwd };
  }

  if (!validateSha(payload.headSha)) {
    return {
      ok: false,
      targetCwd,
      error: `Invalid or missing headSha in teleport git payload: "${String(payload.headSha ?? "")}"`,
    };
  }
  const expectedHeadSha = payload.headSha;

  if (payload.branch && !validateBranchName(payload.branch)) {
    return {
      ok: false,
      targetCwd,
      error: `Invalid branch name in teleport git payload: "${payload.branch}"`,
    };
  }

  const cloneDir = resolveCloneDir(targetCwd, payload.repoSubdir);

  // Pre-validate untracked archive BEFORE touching targetCwd or cloning/fetching anything!
  let parsedUntrackedEntries: TarFileEntry[] = [];
  if (payload.mode === "patch" && payload.untrackedTarGzBase64) {
    try {
      const compressed = Buffer.from(payload.untrackedTarGzBase64, "base64");
      parsedUntrackedEntries = decodeAndValidateUntrackedTarGz(
        compressed,
        cloneDir,
        maxUntrackedBytes,
      );
    } catch (err) {
      return {
        ok: false,
        targetCwd,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const scratchDir = mkdtempSync(join(tmpdir(), "hq2-teleport-materialize-"));
  let autoCloned = false;
  let createdCloneDir = false;
  let clonedIntoEmptyDir = false;
  let createdTempRef = false;
  let usedBundle = false;
  let repoRoot: string | undefined;

  // Snapshot of pre-existing git state for rollback
  let origHeadSha: string | undefined;
  let origBranch: string | undefined;
  let origIsDetached = false;
  let origTargetBranchSha: string | undefined;
  let createdTargetBranch = false;
  let modifiedWorkingTree = false;
  const writtenUntrackedPaths: string[] = [];

  const rollback = async (): Promise<void> => {
    try {
      if (createdCloneDir && repoRoot && existsSync(repoRoot)) {
        rmSync(repoRoot, { recursive: true, force: true });
        return;
      }
      if (clonedIntoEmptyDir && repoRoot && existsSync(repoRoot)) {
        for (const entry of readdirSync(repoRoot)) {
          rmSync(join(repoRoot, entry), { recursive: true, force: true });
        }
        return;
      }
      if (!repoRoot) return;

      for (let i = writtenUntrackedPaths.length - 1; i >= 0; i--) {
        const p = writtenUntrackedPaths[i]!;
        try {
          rmSync(p, { recursive: true, force: true });
        } catch {
          // best effort
        }
      }

      if (modifiedWorkingTree) {
        await runGitOk(repoRoot, ["reset", "--hard", "HEAD"]);
      }

      if (origBranch && !origIsDetached) {
        await runGitOk(repoRoot, ["checkout", "--force", origBranch]);
        if (origHeadSha) {
          await runGitOk(repoRoot, ["reset", "--hard", origHeadSha]);
        }
      } else if (origHeadSha) {
        await runGitOk(repoRoot, ["checkout", "--force", "--detach", origHeadSha]);
      }

      if (payload.branch) {
        if (createdTargetBranch && payload.branch !== origBranch) {
          await runGitOk(repoRoot, ["branch", "-D", payload.branch]);
        } else if (origTargetBranchSha && payload.branch !== origBranch) {
          await runGitOk(repoRoot, ["update-ref", `refs/heads/${payload.branch}`, origTargetBranchSha]);
        }
      }

      if (createdTempRef) {
        await runGitOk(repoRoot, ["update-ref", "-d", "refs/hq2-teleport/incoming"]);
      }
    } catch {
      // Best-effort rollback
    }
  };

  try {
    let bundleFilePath: string | undefined;
    if (payload.gitBundleBase64) {
      bundleFilePath = join(scratchDir, "teleport.bundle");
      writeFileSync(bundleFilePath, Buffer.from(payload.gitBundleBase64, "base64"));
    }

    // 1. Inspect existing target or auto-clone if missing
    if (!existsSync(cloneDir)) {
      if (!allowAutoClone) {
        return {
          ok: false,
          targetCwd,
          error: `Target directory "${cloneDir}" does not exist and auto-clone is disabled`,
        };
      }
      if (payload.originUrl) {
        mkdirSync(dirname(cloneDir), { recursive: true });
        try {
          await runGitText(undefined, ["clone", "--", payload.originUrl, cloneDir]);
        } catch (err) {
          rmSync(cloneDir, { recursive: true, force: true });
          return {
            ok: false,
            targetCwd,
            error: `Failed to auto-clone "${payload.originUrl}" into "${cloneDir}": ${formatExecError(err)}`,
          };
        }
        autoCloned = true;
        createdCloneDir = true;
        repoRoot = cloneDir;
      } else if (bundleFilePath) {
        mkdirSync(dirname(cloneDir), { recursive: true });
        try {
          await runGitText(undefined, ["clone", "--", bundleFilePath, cloneDir]);
          // Remove temporary origin remote pointing at scratch bundle file
          await runGitOk(cloneDir, ["remote", "remove", "origin"]);
        } catch (err) {
          rmSync(cloneDir, { recursive: true, force: true });
          return {
            ok: false,
            targetCwd,
            error: `Failed to materialize repository from git bundle into "${cloneDir}": ${formatExecError(err)}`,
          };
        }
        autoCloned = true;
        createdCloneDir = true;
        usedBundle = true;
        repoRoot = cloneDir;
      } else {
        return {
          ok: false,
          targetCwd,
          error: `Target directory "${cloneDir}" does not exist and payload has neither originUrl nor gitBundleBase64`,
        };
      }
    } else {
      const st = statSync(cloneDir);
      if (!st.isDirectory()) {
        return {
          ok: false,
          targetCwd,
          error: `Refusing to materialize: target path "${cloneDir}" exists and is not a directory`,
        };
      }

      const existing = await inspectGitWorkspace(cloneDir);
      if (!existing.isGitRepo || !existing.repoRoot) {
        const entries = readdirSync(cloneDir);
        if (entries.length > 0) {
          return {
            ok: false,
            targetCwd,
            error: `Refusing to overwrite occupied non-Git directory "${cloneDir}" (${entries.length} existing item(s))`,
          };
        }
        // Empty existing directory: safe to clone into if auto-clone enabled
        if (!allowAutoClone) {
          return {
            ok: false,
            targetCwd,
            error: `Target directory "${cloneDir}" is an empty non-Git directory and auto-clone is disabled`,
          };
        }
        const cloneSource = payload.originUrl ?? bundleFilePath;
        if (!cloneSource) {
          return {
            ok: false,
            targetCwd,
            error: `Target directory "${cloneDir}" is not a Git repository and payload has neither originUrl nor gitBundleBase64`,
          };
        }
        try {
          await runGitText(undefined, ["clone", "--", cloneSource, cloneDir]);
          if (!payload.originUrl && bundleFilePath) {
            await runGitOk(cloneDir, ["remote", "remove", "origin"]);
            usedBundle = true;
          }
        } catch (err) {
          return {
            ok: false,
            targetCwd,
            error: `Failed to clone into empty directory "${cloneDir}": ${formatExecError(err)}`,
          };
        }
        autoCloned = true;
        clonedIntoEmptyDir = true;
        repoRoot = cloneDir;
      } else {
        if (existing.isDirty) {
          return {
            ok: false,
            targetCwd,
            error: `Refusing to materialize into dirty Git working tree at "${existing.repoRoot}" (${existing.dirtyCount} uncommitted change(s)). Commit, stash, or clean target changes first.`,
          };
        }
        repoRoot = existing.repoRoot;
        origHeadSha = existing.headSha;
        origBranch = existing.branch;
        origIsDetached = existing.isDetachedHead;
      }
    }

    // Re-validate untracked entries against the concrete resolved repoRoot (in case cloneDir was a symlink)
    if (payload.mode === "patch" && payload.untrackedTarGzBase64) {
      const compressed = Buffer.from(payload.untrackedTarGzBase64, "base64");
      parsedUntrackedEntries = decodeAndValidateUntrackedTarGz(
        compressed,
        repoRoot,
        maxUntrackedBytes,
      );
    }

    // 2. Fetch commits from bundle or origin (without touching working tree or local branches)
    if (bundleFilePath && !(await hasCommit(repoRoot, expectedHeadSha))) {
      const fetchRef = payload.bundleRef && payload.bundleRef !== "HEAD" ? payload.bundleRef : "HEAD";
      try {
        await runGitText(repoRoot, [
          "fetch",
          "--no-tags",
          bundleFilePath,
          `${fetchRef}:refs/hq2-teleport/incoming`,
        ]);
        createdTempRef = true;
        usedBundle = true;
      } catch (err) {
        await rollback();
        return {
          ok: false,
          targetCwd,
          error: `Failed to unbundle commits into "${repoRoot}": ${formatExecError(err)}`,
        };
      }
    }

    if (!(await hasCommit(repoRoot, expectedHeadSha))) {
      const hasOrigin = await runGitOk(repoRoot, ["remote", "get-url", "origin"]);
      if (hasOrigin) {
        try {
          await runGitText(repoRoot, ["fetch", "origin", "--prune"]);
          if (payload.branch && !(await hasCommit(repoRoot, expectedHeadSha))) {
            await runGitOk(repoRoot, [
              "fetch",
              "origin",
              `refs/heads/${payload.branch}:refs/remotes/origin/${payload.branch}`,
            ]);
          }
        } catch (err) {
          await rollback();
          return {
            ok: false,
            targetCwd,
            error: `Failed to fetch from origin in "${repoRoot}": ${formatExecError(err)}`,
          };
        }
      }
    }

    if (!(await hasCommit(repoRoot, expectedHeadSha))) {
      await rollback();
      return {
        ok: false,
        targetCwd,
        error: `Target repository at "${repoRoot}" cannot reach commit ${expectedHeadSha} (not found locally, on origin, or in bundle)`,
      };
    }

    // 3. Fail-closed divergence check BEFORE modifying any local branch or working tree file!
    if (!autoCloned && origHeadSha) {
      const sharesHistory = await hasCommonHistory(repoRoot, origHeadSha, expectedHeadSha);
      if (!sharesHistory) {
        if (createdTempRef) {
          await runGitOk(repoRoot, ["update-ref", "-d", "refs/hq2-teleport/incoming"]);
        }
        return {
          ok: false,
          targetCwd,
          error: `Refusing to materialize onto divergent/unrelated Git repository at "${repoRoot}": local HEAD (${origHeadSha.slice(0, 8)}) shares no common history with incoming HEAD (${expectedHeadSha.slice(0, 8)})`,
        };
      }

      if (!payload.isDetachedHead && payload.branch) {
        const existingTargetBranchSha = await getRefCommitSha(repoRoot, `refs/heads/${payload.branch}`);
        origTargetBranchSha = existingTargetBranchSha;
        if (existingTargetBranchSha && existingTargetBranchSha !== expectedHeadSha) {
          const canFastForward = await isAncestor(repoRoot, existingTargetBranchSha, expectedHeadSha);
          if (!canFastForward) {
            if (createdTempRef) {
              await runGitOk(repoRoot, ["update-ref", "-d", "refs/hq2-teleport/incoming"]);
            }
            return {
              ok: false,
              targetCwd,
              error: `Refusing to materialize onto divergent branch "${payload.branch}" at "${repoRoot}": local commit (${existingTargetBranchSha.slice(0, 8)}) is not an ancestor of incoming HEAD (${expectedHeadSha.slice(0, 8)})`,
            };
          }
        }
      } else if (origIsDetached && origHeadSha !== expectedHeadSha) {
        const canFastForward = await isAncestor(repoRoot, origHeadSha, expectedHeadSha);
        if (!canFastForward) {
          if (createdTempRef) {
            await runGitOk(repoRoot, ["update-ref", "-d", "refs/hq2-teleport/incoming"]);
          }
          return {
            ok: false,
            targetCwd,
            error: `Refusing to materialize onto divergent detached HEAD at "${repoRoot}": local commit (${origHeadSha.slice(0, 8)}) is not an ancestor of incoming HEAD (${expectedHeadSha.slice(0, 8)})`,
          };
        }
      }
    }

    // 4. Checkout exact branch & headSha
    if (!payload.isDetachedHead && payload.branch) {
      const existingTargetBranchSha = await getRefCommitSha(repoRoot, `refs/heads/${payload.branch}`);
      origTargetBranchSha = existingTargetBranchSha;

      if (existingTargetBranchSha) {
        if (origBranch !== payload.branch || origIsDetached) {
          await runGitText(repoRoot, ["checkout", payload.branch]);
        }
        if (existingTargetBranchSha !== expectedHeadSha) {
          await runGitText(repoRoot, ["merge", "--ff-only", expectedHeadSha]);
        }
      } else {
        createdTargetBranch = true;
        await runGitText(repoRoot, ["checkout", "-b", payload.branch, expectedHeadSha]);
        if (await runGitOk(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${payload.branch}^{commit}`])) {
          await runGitOk(repoRoot, [
            "branch",
            "--set-upstream-to",
            `origin/${payload.branch}`,
            payload.branch,
          ]);
        }
      }
    } else {
      await runGitText(repoRoot, ["checkout", "--detach", expectedHeadSha]);
    }

    if (createdTempRef) {
      await runGitOk(repoRoot, ["update-ref", "-d", "refs/hq2-teleport/incoming"]);
      createdTempRef = false;
    }

    // 5. Apply staged diff (--index), then unstaged diff (working tree only), then extract untracked files
    let appliedPatch = false;
    let extractedUntrackedCount = 0;

    if (payload.mode === "patch") {
      const validatePatchFile = async (patchPath: string, label: string): Promise<string | null> => {
        let numstatBuf: Buffer;
        try {
          numstatBuf = await runGitBuffer(repoRoot!, ["apply", "--numstat", "-z", patchPath]);
        } catch (err) {
          return `Invalid ${label} patch: ${formatExecError(err)}`;
        }
        const patchPaths = parseNumstatZPaths(numstatBuf);
        for (const p of patchPaths) {
          const safePath = isSafeRelativeArchivePath(p, { rejectNodeModules: false });
          if (!safePath.ok) {
            return `Refusing to apply ${label} patch touching disallowed path: ${safePath.reason}`;
          }
        }
        return null;
      };

      if (payload.stagedDiffBase64) {
        const stagedBuf = Buffer.from(payload.stagedDiffBase64, "base64");
        if (stagedBuf.length > 0) {
          const stagedPatchPath = join(scratchDir, "teleport-staged.patch");
          writeFileSync(stagedPatchPath, stagedBuf);

          const validationErr = await validatePatchFile(stagedPatchPath, "staged");
          if (validationErr) {
            await rollback();
            return { ok: false, targetCwd, error: validationErr };
          }

          try {
            await runGitText(repoRoot, ["apply", "--check", "--index", stagedPatchPath]);
          } catch (err) {
            await rollback();
            return {
              ok: false,
              targetCwd,
              error: `Staged diff patch failed clean check on "${repoRoot}": ${formatExecError(err)}`,
            };
          }

          modifiedWorkingTree = true;
          try {
            await runGitText(repoRoot, ["apply", "--index", stagedPatchPath]);
            appliedPatch = true;
          } catch (err) {
            await rollback();
            return {
              ok: false,
              targetCwd,
              error: `Failed to apply staged diff patch on "${repoRoot}": ${formatExecError(err)}`,
            };
          }
        }
      }

      if (payload.unstagedDiffBase64) {
        const unstagedBuf = Buffer.from(payload.unstagedDiffBase64, "base64");
        if (unstagedBuf.length > 0) {
          const unstagedPatchPath = join(scratchDir, "teleport-unstaged.patch");
          writeFileSync(unstagedPatchPath, unstagedBuf);

          const validationErr = await validatePatchFile(unstagedPatchPath, "unstaged");
          if (validationErr) {
            await rollback();
            return { ok: false, targetCwd, error: validationErr };
          }

          try {
            await runGitText(repoRoot, ["apply", "--check", unstagedPatchPath]);
          } catch (err) {
            await rollback();
            return {
              ok: false,
              targetCwd,
              error: `Unstaged diff patch failed clean check on "${repoRoot}": ${formatExecError(err)}`,
            };
          }

          modifiedWorkingTree = true;
          try {
            await runGitText(repoRoot, ["apply", unstagedPatchPath]);
            appliedPatch = true;
          } catch (err) {
            await rollback();
            return {
              ok: false,
              targetCwd,
              error: `Failed to apply unstaged diff patch on "${repoRoot}": ${formatExecError(err)}`,
            };
          }
        }
      }

      if (parsedUntrackedEntries.length > 0) {
        const realRoot = realpathSync(repoRoot);
        try {
          for (const entry of parsedUntrackedEntries) {
            verifyParentNoSymlinkEscape(realRoot, entry.path);
            const destPath = resolve(realRoot, entry.path);
            if (!isInsideDir(destPath, realRoot)) {
              throw new Error(`Resolved path escapes workspace root: ${entry.path}`);
            }

            if (entry.kind === "dir") {
              if (!existsSync(destPath)) {
                mkdirSync(destPath, { recursive: true });
                writtenUntrackedPaths.push(destPath);
              }
            } else if (entry.kind === "symlink") {
              const parentDir = dirname(destPath);
              if (!existsSync(parentDir)) {
                mkdirSync(parentDir, { recursive: true });
              }
              if (existsSync(destPath)) {
                rmSync(destPath, { force: true });
              }
              symlinkSync(entry.linkTarget!, destPath);
              writtenUntrackedPaths.push(destPath);
              extractedUntrackedCount += 1;
            } else {
              const parentDir = dirname(destPath);
              if (!existsSync(parentDir)) {
                mkdirSync(parentDir, { recursive: true });
              }
              writeFileSync(destPath, entry.data);
              const perms = entry.mode & 0o777;
              if (perms !== 0) {
                chmodSync(destPath, perms);
              }
              writtenUntrackedPaths.push(destPath);
              extractedUntrackedCount += 1;
            }
          }
        } catch (err) {
          await rollback();
          return {
            ok: false,
            targetCwd,
            error: `Failed to extract untracked files into "${repoRoot}": ${formatExecError(err)}`,
          };
        }
      }
    }

    // 6. Verify final HEAD strictly matches payload.headSha
    const finalHeadSha = (await runGitText(repoRoot, ["rev-parse", "--verify", "HEAD"])).trim();
    if (finalHeadSha !== expectedHeadSha) {
      await rollback();
      return {
        ok: false,
        targetCwd,
        error: `HEAD verification failed after materialization: expected ${expectedHeadSha}, got ${finalHeadSha}`,
      };
    }

    let finalBranch: string | undefined;
    try {
      const sym = (await runGitText(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
      finalBranch = sym || undefined;
    } catch {
      finalBranch = undefined;
    }

    const finalTargetCwd = payload.repoSubdir ? join(repoRoot, payload.repoSubdir) : repoRoot;

    return {
      ok: true,
      targetCwd: finalTargetCwd,
      repoRoot,
      branch: finalBranch,
      headSha: finalHeadSha,
      autoCloned,
      appliedPatch,
      extractedUntrackedCount,
      usedBundle,
    };
  } catch (err) {
    await rollback();
    return {
      ok: false,
      targetCwd,
      error: `Materialization failed: ${formatExecError(err)}`,
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
