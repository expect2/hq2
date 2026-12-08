import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import type { AgentSession, ConversationItem, HarnessId } from "../shared/protocol.js";
import type {
  HarnessAdapter,
  TeleportHarnessExportContext,
  TeleportHarnessExportResult,
  TeleportHarnessImportContext,
} from "./harnesses/types.js";

export const DEFAULT_MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const TELEPORT_FORMAT_VERSION = 1;
const MAX_ARCHIVE_ENTRIES = 50_000;
const TAR_BLOCK_SIZE = 512;

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class TeleportCollisionError extends Error {
  readonly code = "TELEPORT_COLLISION" as const;

  constructor(
    readonly harness: HarnessId,
    readonly sessionId: string,
    readonly existingPath: string,
    message?: string,
  ) {
    super(
      message ??
        `Refusing to overwrite existing ${harness} session "${sessionId}" at ${existingPath} (pass forceOverwrite or allowKnownRoundTrip to override).`,
    );
    this.name = "TeleportCollisionError";
  }
}

export type TeleportArchiveErrorCode =
  | "ARCHIVE_SIZE_LIMIT"
  | "ARCHIVE_INVALID_PATH"
  | "ARCHIVE_UNSAFE_ENTRY"
  | "ARCHIVE_CORRUPT";

export class TeleportArchiveError extends Error {
  constructor(
    readonly code: TeleportArchiveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TeleportArchiveError";
  }
}

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface PathRewriteMap {
  sourceCwd: string;
  targetCwd: string;
  sourceHome: string;
  targetHome: string;
}

export interface TeleportCollisionProbeParams {
  harness: HarnessId;
  harnessSessionId?: string;
  targetHome: string;
  targetCwd: string;
}

export interface TeleportCollisionProbeResult {
  collides: boolean;
  existingPath?: string;
  reason?: string;
}

export interface ContextHandoffMeta {
  sourceHost?: string;
  targetHost?: string;
  sourceCwd?: string;
  targetCwd?: string;
  branch?: string;
  reason?: string;
  /** Maximum character budget for the generated handoff prompt (default: 12_000). */
  maxChars?: number;
  /** Maximum number of recent conversation items to include (default: 30). */
  maxItems?: number;
}

export interface TarEntryInput {
  name: string;
  content: Buffer;
  mode?: number;
  mtimeMs?: number;
}

export interface TarExtractedEntry {
  name: string;
  content: Buffer;
  mode: number;
}

// ---------------------------------------------------------------------------
// Session ID & path safety helpers
// ---------------------------------------------------------------------------

export function encodeClaudeProjectKey(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

function validateSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes("..")
  ) {
    throw new TeleportArchiveError(
      "ARCHIVE_INVALID_PATH",
      `Invalid harness session ID for teleport: ${JSON.stringify(sessionId)}`,
    );
  }
  return trimmed;
}

export function validateArchiveEntryPath(
  rawPath: string,
  options?: { allowTrailingSlash?: boolean },
): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new TeleportArchiveError(
      "ARCHIVE_INVALID_PATH",
      `Invalid empty or NUL-containing archive entry path: ${JSON.stringify(rawPath)}`,
    );
  }
  if (rawPath.includes("\\")) {
    throw new TeleportArchiveError(
      "ARCHIVE_INVALID_PATH",
      `Archive entry path must not contain backslashes: ${JSON.stringify(rawPath)}`,
    );
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    throw new TeleportArchiveError(
      "ARCHIVE_INVALID_PATH",
      `Archive entry path must be relative: ${JSON.stringify(rawPath)}`,
    );
  }

  let cleaned = rawPath;
  if (cleaned.endsWith("/")) {
    if (!options?.allowTrailingSlash) {
      throw new TeleportArchiveError(
        "ARCHIVE_INVALID_PATH",
        `Archive file entry path must not end with '/': ${JSON.stringify(rawPath)}`,
      );
    }
    cleaned = cleaned.replace(/\/+$/, "");
    if (!cleaned) {
      throw new TeleportArchiveError(
        "ARCHIVE_INVALID_PATH",
        `Invalid root archive entry path: ${JSON.stringify(rawPath)}`,
      );
    }
  }

  const segments = cleaned.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new TeleportArchiveError(
        "ARCHIVE_INVALID_PATH",
        `Archive entry path contains unsafe segment (${JSON.stringify(seg)}): ${JSON.stringify(rawPath)}`,
      );
    }
  }
  return segments.join("/");
}

export function assertPathWithinRoot(rootDir: string, relPath: string): string {
  const safeRel = validateArchiveEntryPath(relPath);
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, ...safeRel.split("/"));
  const rel = relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    throw new TeleportArchiveError(
      "ARCHIVE_INVALID_PATH",
      `Resolved archive path escapes target root: ${JSON.stringify(relPath)}`,
    );
  }
  return resolvedTarget;
}

// ---------------------------------------------------------------------------
// Path rewriting & UTF-16 lone-surrogate-safe JSON serialization
// ---------------------------------------------------------------------------

function stripTrailingSlashes(p: string): string {
  if (p === "/") return "/";
  return p.replace(/\/+$/, "");
}

function replacePathPrefix(value: string, fromRaw: string, toRaw: string): string | null {
  const from = stripTrailingSlashes(fromRaw);
  const to = stripTrailingSlashes(toRaw);
  if (!from || !to || from === to) return null;

  const trimmedValue = stripTrailingSlashes(value);
  const hadTrailingSlash = value.length > 1 && value.endsWith("/");

  if (trimmedValue === from) {
    return hadTrailingSlash && to !== "/" ? `${to}/` : to;
  }
  const prefix = from === "/" ? "/" : `${from}/`;
  if (value.startsWith(prefix)) {
    const rest = value.slice(from === "/" ? 1 : from.length);
    return to === "/" ? (rest.startsWith("/") ? rest : `/${rest}`) : `${to}${rest}`;
  }
  return null;
}

export function rewritePathString(value: string, map: PathRewriteMap): string {
  if (!value) return value;
  // Always check sourceCwd before sourceHome because sourceCwd is frequently inside sourceHome.
  const byCwd = replacePathPrefix(value, map.sourceCwd, map.targetCwd);
  if (byCwd !== null) return byCwd;
  const byHome = replacePathPrefix(value, map.sourceHome, map.targetHome);
  if (byHome !== null) return byHome;
  return value;
}

export function rewriteFileUriString(value: string, map: PathRewriteMap): string {
  if (!value) return value;
  if (!value.startsWith("file://")) {
    return rewritePathString(value, map);
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "file:") return value;
    if (url.hostname && url.hostname !== "localhost") return value;
    const hadTrailingSlash = url.pathname.length > 1 && url.pathname.endsWith("/");
    const decodedPath = fileURLToPath(url);
    const rewrittenPath = rewritePathString(decodedPath, map);
    if (rewrittenPath === decodedPath) return value;
    let href = pathToFileURL(rewrittenPath).href;
    if (hadTrailingSlash && !href.endsWith("/")) {
      href = `${href}/`;
    }
    return href;
  } catch {
    return value;
  }
}

export function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1; // valid surrogate pair
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function toAsciiEscapedJson(rawJson: string): string {
  let out = "";
  for (let i = 0; i < rawJson.length; i++) {
    const code = rawJson.charCodeAt(i);
    if (code > 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += rawJson[i];
    }
  }
  return out;
}

/**
 * Serializes a JSON value while guaranteeing that any lone UTF-16 surrogates are
 * preserved as ASCII `\uXXXX` escapes instead of breaking UTF-8 encoding or turning
 * into U+FFFD replacement characters.
 */
export function stringifyJsonPreservingSurrogates(value: unknown, space?: number): string {
  const raw = JSON.stringify(value, null, space);
  if (raw === undefined) return "null";
  if (!hasLoneSurrogate(raw) && Buffer.from(raw, "utf8").toString("utf8") === raw) {
    return raw;
  }
  return toAsciiEscapedJson(raw);
}

interface JsonRewriteOptions {
  pathKeys: ReadonlySet<string>;
  /** Keys whose string values prefer `<sourceHome>` / `<sourceHome>/.grok` mapping before `sourceCwd`. */
  homeFirstPathKeys?: ReadonlySet<string>;
  uriOrCollectionKeys?: ReadonlySet<string>;
  supportFileUriOnPathKeys?: boolean;
}

function rewriteStructuredJsonValue(
  value: unknown,
  map: PathRewriteMap,
  options: JsonRewriteOptions,
): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const res = rewriteStructuredJsonValue(item, map, options);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? out : value, changed };
  }
  if (!value || typeof value !== "object") {
    return { value, changed: false };
  }

  const record = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(record)) {
    if (options.homeFirstPathKeys?.has(k) && typeof v === "string") {
      const byGrokHome = replacePathPrefix(
        v,
        join(map.sourceHome, ".grok"),
        join(map.targetHome, ".grok"),
      );
      const next =
        byGrokHome ?? replacePathPrefix(v, map.sourceHome, map.targetHome) ?? rewritePathString(v, map);
      if (next !== v) changed = true;
      out[k] = next;
      continue;
    }

    if (options.pathKeys.has(k) && typeof v === "string") {
      const next =
        options.supportFileUriOnPathKeys && v.startsWith("file://")
          ? rewriteFileUriString(v, map)
          : rewritePathString(v, map);
      if (next !== v) changed = true;
      out[k] = next;
      continue;
    }

    if (options.uriOrCollectionKeys?.has(k)) {
      if (typeof v === "string") {
        const next = rewriteFileUriString(v, map);
        if (next !== v) changed = true;
        out[k] = next;
        continue;
      }
      if (Array.isArray(v)) {
        let arrChanged = false;
        const nextArr = v.map((elem) => {
          if (typeof elem === "string") {
            const nextElem = rewriteFileUriString(elem, map);
            if (nextElem !== elem) arrChanged = true;
            return nextElem;
          }
          if (elem && typeof elem === "object" && !Array.isArray(elem)) {
            const subObj = elem as Record<string, unknown>;
            let subChanged = false;
            const nextSub: Record<string, unknown> = {};
            for (const [sk, sv] of Object.entries(subObj)) {
              if (
                typeof sv === "string" &&
                (sk === "uri" ||
                  sk === "path" ||
                  sk === "fsPath" ||
                  sk === "cwd" ||
                  sk === "rootPath" ||
                  sk === "workspace" ||
                  sk === "workspaceUri")
              ) {
                const nextSv = rewriteFileUriString(sv, map);
                if (nextSv !== sv) subChanged = true;
                nextSub[sk] = nextSv;
              } else {
                const nested = rewriteStructuredJsonValue(sv, map, options);
                if (nested.changed) subChanged = true;
                nextSub[sk] = nested.value;
              }
            }
            if (subChanged) arrChanged = true;
            return subChanged ? nextSub : elem;
          }
          return elem;
        });
        if (arrChanged) changed = true;
        out[k] = arrChanged ? nextArr : v;
        continue;
      }
    }

    const nested = rewriteStructuredJsonValue(v, map, options);
    if (nested.changed) changed = true;
    out[k] = nested.value;
  }

  return { value: changed ? out : value, changed };
}

export function rewriteJsonlPaths(
  rawText: string,
  map: PathRewriteMap,
  options: JsonRewriteOptions,
): string {
  if (!rawText) return rawText;
  const lineParts = rawText.split(/(\r?\n)/);
  let anyChanged = false;

  for (let i = 0; i < lineParts.length; i += 2) {
    const line = lineParts[i]!;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Preserve malformed or partial JSONL lines verbatim.
      continue;
    }
    const { value, changed } = rewriteStructuredJsonValue(parsed, map, options);
    if (!changed) continue;
    lineParts[i] = stringifyJsonPreservingSurrogates(value);
    anyChanged = true;
  }

  return anyChanged ? lineParts.join("") : rawText;
}

function rewriteJsonFilePaths(
  rawText: string,
  map: PathRewriteMap,
  options: JsonRewriteOptions,
): string {
  if (!rawText.trim()) return rawText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return rawText;
  }
  const { value, changed } = rewriteStructuredJsonValue(parsed, map, options);
  if (!changed) return rawText;
  const pretty = rawText.includes("\n");
  const trailingNewline = rawText.endsWith("\n") ? "\n" : "";
  return `${stringifyJsonPreservingSurrogates(value, pretty ? 2 : undefined)}${trailingNewline}`;
}

// ---------------------------------------------------------------------------
// Pure-JS POSIX USTAR + PAX tar.gz encoder & strict security-validating decoder
// ---------------------------------------------------------------------------

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const digits = length - 1;
  const encoded = Math.max(0, Math.floor(value)).toString(8).padStart(digits, "0");
  buf.write(encoded.slice(-digits), offset, digits, "ascii");
  buf[offset + digits] = 0;
}

function parseTarNumber(buf: Buffer, offset: number, length: number): number {
  const first = buf[offset]!;
  // GNU base-256 extension
  if ((first & 0x80) !== 0) {
    let val = first & 0x7f;
    for (let i = 1; i < length; i++) {
      val = val * 256 + buf[offset + i]!;
    }
    return val;
  }
  const raw = buf
    .subarray(offset, offset + length)
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new TeleportArchiveError("ARCHIVE_CORRUPT", `Invalid octal number in tar header: ${JSON.stringify(raw)}`);
  }
  return Number.parseInt(raw, 8);
}

function readCString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  const effective = nul >= 0 ? slice.subarray(0, nul) : slice;
  return effective.toString("utf8");
}

function computeHeaderChecksums(header: Buffer): { unsigned: number; signed: number } {
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  return { unsigned, signed };
}

function buildUstarHeader(params: {
  name: string;
  size: number;
  mode: number;
  mtimeMs: number;
  typeflag: string;
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  const safeAsciiName = params.name.replace(/[^\x20-\x7e]/g, "_").slice(0, 100);
  header.write(safeAsciiName, 0, Math.min(safeAsciiName.length, 100), "ascii");
  writeOctal(header, 100, 8, params.mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, params.size);
  writeOctal(header, 136, 12, Math.floor(params.mtimeMs / 1000));
  header.fill(0x20, 148, 156);
  header[156] = params.typeflag.charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  const { unsigned } = computeHeaderChecksums(header);
  const chksum = `${unsigned.toString(8).padStart(6, "0")}\0 `;
  header.write(chksum, 148, 8, "ascii");
  return header;
}

function formatPaxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, "utf8");
  let len = body.byteLength + 1;
  for (let i = 0; i < 10; i++) {
    const prefix = String(len);
    const total = Buffer.byteLength(prefix, "utf8") + body.byteLength;
    if (total === len) {
      return Buffer.concat([Buffer.from(prefix, "utf8"), body]);
    }
    len = total;
  }
  throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Failed to encode PAX record length");
}

function padToTarBlock(buf: Buffer): Buffer {
  const rem = buf.byteLength % TAR_BLOCK_SIZE;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(TAR_BLOCK_SIZE - rem, 0)]);
}

function parsePaxHeader(payload: Buffer): { path?: string; size?: number; hasLinkpath: boolean } {
  let bytePos = 0;
  let path: string | undefined;
  let size: number | undefined;
  let hasLinkpath = false;

  while (bytePos < payload.byteLength) {
    const spaceByteIdx = payload.indexOf(0x20, bytePos);
    if (spaceByteIdx < 0) break;
    const lenStr = payload.subarray(bytePos, spaceByteIdx).toString("ascii");
    const recLen = Number.parseInt(lenStr, 10);
    if (
      !Number.isFinite(recLen) ||
      recLen <= 0 ||
      bytePos + recLen > payload.byteLength
    ) {
      throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Malformed PAX extended header length");
    }
    const recordStr = payload.subarray(spaceByteIdx + 1, bytePos + recLen).toString("utf8");
    const eq = recordStr.indexOf("=");
    if (eq > 0) {
      const key = recordStr.slice(0, eq);
      const val = recordStr.slice(eq + 1).replace(/\n$/, "");
      if (key === "path") path = val;
      else if (key === "size") {
        const parsed = Number.parseInt(val, 10);
        if (Number.isFinite(parsed) && parsed >= 0) size = parsed;
      } else if (key === "linkpath") {
        hasLinkpath = true;
      }
    }
    bytePos += recLen;
  }
  return { path, size, hasLinkpath };
}

function parseManifestJson<T>(buf: Buffer, label: string): T {
  try {
    return JSON.parse(buf.toString("utf8")) as T;
  } catch (err) {
    throw new TeleportArchiveError(
      "ARCHIVE_CORRUPT",
      `Invalid ${label} JSON in teleport archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

export function createTarGz(
  entries: TarEntryInput[],
  options?: { maxBytes?: number },
): Buffer {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new TeleportArchiveError("ARCHIVE_SIZE_LIMIT", `Invalid maxArchiveBytes: ${maxBytes}`);
  }
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new TeleportArchiveError(
      "ARCHIVE_SIZE_LIMIT",
      `Too many files for teleport archive (${entries.length} > ${MAX_ARCHIVE_ENTRIES})`,
    );
  }

  const seen = new Set<string>();
  const chunks: Buffer[] = [];
  let totalUncompressed = 0;

  for (const entry of entries) {
    const safeName = validateArchiveEntryPath(entry.name);
    if (seen.has(safeName)) {
      throw new TeleportArchiveError(
        "ARCHIVE_INVALID_PATH",
        `Duplicate archive entry path: ${safeName}`,
      );
    }
    seen.add(safeName);

    const size = entry.content.byteLength;
    totalUncompressed += size;
    if (totalUncompressed > maxBytes) {
      throw new TeleportArchiveError(
        "ARCHIVE_SIZE_LIMIT",
        `Teleport archive uncompressed payload exceeds size cap (${totalUncompressed} > ${maxBytes} bytes).`,
      );
    }

    const mode = entry.mode ?? 0o644;
    const mtimeMs = entry.mtimeMs ?? Date.now();
    const needsPax =
      Buffer.byteLength(safeName, "utf8") > 100 ||
      /[^\x20-\x7e]/.test(safeName) ||
      size > 0o77777777777;

    if (needsPax) {
      const paxRecords = [formatPaxRecord("path", safeName)];
      if (size > 0o77777777777) {
        paxRecords.push(formatPaxRecord("size", String(size)));
      }
      const paxPayload = Buffer.concat(paxRecords);
      chunks.push(
        buildUstarHeader({
          name: `PaxHeaders/${safeName.slice(0, 80)}`,
          size: paxPayload.byteLength,
          mode: 0o644,
          mtimeMs,
          typeflag: "x",
        }),
      );
      chunks.push(padToTarBlock(paxPayload));
    }

    chunks.push(
      buildUstarHeader({
        name: safeName,
        size: size > 0o77777777777 ? 0 : size,
        mode,
        mtimeMs,
        typeflag: "0",
      }),
    );
    if (size > 0) {
      chunks.push(padToTarBlock(entry.content));
    }
  }

  // Two 512-byte zero blocks terminate a POSIX tar archive.
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));

  const compressed = gzipSync(Buffer.concat(chunks));
  if (compressed.byteLength > maxBytes) {
    throw new TeleportArchiveError(
      "ARCHIVE_SIZE_LIMIT",
      `Compressed teleport archive exceeds size cap (${compressed.byteLength} > ${maxBytes} bytes).`,
    );
  }
  return compressed;
}

export function extractTarGzEntries(
  archiveTarGz: Buffer,
  options?: { maxBytes?: number; targetRootForValidation?: string },
): TarExtractedEntry[] {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new TeleportArchiveError("ARCHIVE_SIZE_LIMIT", `Invalid maxArchiveBytes: ${maxBytes}`);
  }
  if (archiveTarGz.byteLength > maxBytes) {
    throw new TeleportArchiveError(
      "ARCHIVE_SIZE_LIMIT",
      `Compressed teleport archive exceeds size cap (${archiveTarGz.byteLength} > ${maxBytes} bytes).`,
    );
  }

  // Allow reasonable tar header/padding overhead during gunzip while still capping gzip bombs.
  const maxGunzipBytes = Math.min(maxBytes * 2 + 64 * 1024, maxBytes + 32 * 1024 * 1024);
  let tar: Buffer;
  try {
    tar = gunzipSync(archiveTarGz, { maxOutputLength: maxGunzipBytes });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new TeleportArchiveError(
        "ARCHIVE_SIZE_LIMIT",
        `Decompressed teleport archive exceeds size cap (limit: ${maxBytes} bytes).`,
      );
    }
    throw new TeleportArchiveError(
      "ARCHIVE_CORRUPT",
      `Failed to decompress teleport archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const entries: TarExtractedEntry[] = [];
  const seen = new Set<string>();
  let totalExtractedBytes = 0;
  let offset = 0;
  let pendingPax: { path?: string; size?: number; hasLinkpath: boolean } | null = null;
  let pendingGnuLongName: string | null = null;

  while (offset < tar.byteLength) {
    if (offset + TAR_BLOCK_SIZE > tar.byteLength) {
      throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Truncated tar header block");
    }
    if (isZeroBlock(tar, offset)) {
      break;
    }

    const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
    const storedChksum = parseTarNumber(header, 148, 8);
    const { unsigned, signed } = computeHeaderChecksums(header);
    if (storedChksum !== unsigned && storedChksum !== signed) {
      throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Invalid tar header checksum");
    }

    const rawTypeByte = header[156]!;
    const typeflag = rawTypeByte === 0 ? "0" : String.fromCharCode(rawTypeByte);
    const rawHeaderSize = parseTarNumber(header, 124, 12);
    const mode = parseTarNumber(header, 100, 8);

    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 155);
    const rawLinkname = readCString(header, 157, 100);
    const ustarName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;

    if (typeflag === "x") {
      const dataStart = offset + TAR_BLOCK_SIZE;
      const dataEnd = dataStart + rawHeaderSize;
      if (dataEnd > tar.byteLength) {
        throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Truncated PAX extended header");
      }
      pendingPax = parsePaxHeader(tar.subarray(dataStart, dataEnd));
      if (pendingPax.hasLinkpath) {
        throw new TeleportArchiveError(
          "ARCHIVE_UNSAFE_ENTRY",
          "Refusing tar entry with PAX linkpath attribute",
        );
      }
      offset = dataStart + Math.ceil(rawHeaderSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
      continue;
    }

    if (typeflag === "g") {
      const dataStart = offset + TAR_BLOCK_SIZE;
      const dataEnd = dataStart + rawHeaderSize;
      if (dataEnd > tar.byteLength) {
        throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Truncated PAX global header");
      }
      const globalPax = parsePaxHeader(tar.subarray(dataStart, dataEnd));
      if (globalPax.hasLinkpath) {
        throw new TeleportArchiveError(
          "ARCHIVE_UNSAFE_ENTRY",
          "Refusing tar archive with global PAX linkpath attribute",
        );
      }
      offset = dataStart + Math.ceil(rawHeaderSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
      continue;
    }

    if (typeflag === "L") {
      const dataStart = offset + TAR_BLOCK_SIZE;
      const dataEnd = dataStart + rawHeaderSize;
      if (dataEnd > tar.byteLength) {
        throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Truncated GNU longname header");
      }
      pendingGnuLongName = tar
        .subarray(dataStart, dataEnd)
        .toString("utf8")
        .replace(/\0+$/, "");
      offset = dataStart + Math.ceil(rawHeaderSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
      continue;
    }

    const effectiveName = pendingPax?.path ?? pendingGnuLongName ?? ustarName;
    const effectiveSize = pendingPax?.size ?? rawHeaderSize;
    pendingPax = null;
    pendingGnuLongName = null;

    if (typeflag === "1" || typeflag === "2" || typeflag === "K" || rawLinkname.length > 0) {
      throw new TeleportArchiveError(
        "ARCHIVE_UNSAFE_ENTRY",
        `Refusing unsafe link entry (type "${typeflag}") in teleport archive: ${JSON.stringify(effectiveName)}`,
      );
    }

    if (typeflag === "5") {
      const safeDir = validateArchiveEntryPath(effectiveName, { allowTrailingSlash: true });
      if (options?.targetRootForValidation) {
        assertPathWithinRoot(options.targetRootForValidation, safeDir);
      }
      offset += TAR_BLOCK_SIZE + Math.ceil(effectiveSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
      continue;
    }

    if (typeflag !== "0") {
      throw new TeleportArchiveError(
        "ARCHIVE_UNSAFE_ENTRY",
        `Refusing unsupported tar entry type "${typeflag}" in teleport archive: ${JSON.stringify(effectiveName)}`,
      );
    }

    const safePath = validateArchiveEntryPath(effectiveName);
    if (options?.targetRootForValidation) {
      assertPathWithinRoot(options.targetRootForValidation, safePath);
    }
    if (seen.has(safePath)) {
      throw new TeleportArchiveError(
        "ARCHIVE_INVALID_PATH",
        `Duplicate entry in teleport archive: ${safePath}`,
      );
    }
    seen.add(safePath);

    if (entries.length >= MAX_ARCHIVE_ENTRIES) {
      throw new TeleportArchiveError(
        "ARCHIVE_SIZE_LIMIT",
        `Teleport archive exceeds maximum entry count (${MAX_ARCHIVE_ENTRIES}).`,
      );
    }

    totalExtractedBytes += effectiveSize;
    if (totalExtractedBytes > maxBytes) {
      throw new TeleportArchiveError(
        "ARCHIVE_SIZE_LIMIT",
        `Teleport archive extracted payload exceeds size cap (${totalExtractedBytes} > ${maxBytes} bytes).`,
      );
    }

    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataEnd = dataStart + effectiveSize;
    if (dataEnd > tar.byteLength) {
      throw new TeleportArchiveError("ARCHIVE_CORRUPT", `Truncated file payload for ${safePath}`);
    }

    entries.push({
      name: safePath,
      content: Buffer.from(tar.subarray(dataStart, dataEnd)),
      mode: mode || 0o644,
    });

    offset = dataStart + Math.ceil(effectiveSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Filesystem helpers (atomic writes, safe recursive collection)
// ---------------------------------------------------------------------------

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function collectRegularFilesRecursive(rootDir: string): Array<{ relativePath: string; fullPath: string; mtimeMs: number }> {
  if (!existsSync(rootDir)) return [];
  try {
    const rootStat = lstatSync(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  } catch {
    return [];
  }

  const out: Array<{ relativePath: string; fullPath: string; mtimeMs: number }> = [];
  const walk = (dir: string, relPrefix: string): void => {
    const names = safeReaddir(dir).sort();
    for (const name of names) {
      const full = join(dir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      // Never follow symlinks when exporting session state.
      if (st.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        out.push({ relativePath: rel, fullPath: full, mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(rootDir, "");
  return out;
}

function writeFileAtomically(destPath: string, data: Buffer | string): void {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.hq2-teleport-tmp-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmpPath, data);
    renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // best effort cleanup
    }
    throw err;
  }
}

function replaceDirectoryAtomically(destDir: string, stagedDir: string): void {
  const parent = dirname(destDir);
  mkdirSync(parent, { recursive: true });

  if (!existsSync(destDir)) {
    renameSync(stagedDir, destDir);
    return;
  }

  const backupDir = join(parent, `.hq2-teleport-bak-${randomBytes(6).toString("hex")}`);
  renameSync(destDir, backupDir);
  try {
    renameSync(stagedDir, destDir);
  } catch (err) {
    try {
      renameSync(backupDir, destDir);
    } catch {
      // best effort rollback
    }
    throw err;
  }
  try {
    rmSync(backupDir, { recursive: true, force: true });
  } catch {
    // best effort cleanup
  }
}

function makeSiblingStagingDir(parentDir: string): string {
  mkdirSync(parentDir, { recursive: true });
  return mkdtempSync(join(parentDir, ".hq2-teleport-stage-"));
}

// ---------------------------------------------------------------------------
// Claude Code teleport exporter & importer
// ---------------------------------------------------------------------------

const CLAUDE_PATH_KEYS = new Set(["cwd", "projectPath", "workingDirectory"]);

interface ClaudeTeleportManifest {
  version: number;
  harness: "claude";
  sessionId: string;
  sourceProjectKey: string;
  hasMemory: boolean;
}

function findClaudeTranscriptLocation(
  sessionId: string,
  cwd: string | undefined,
  homeDir: string,
): { projectKey: string; transcriptPath: string } | null {
  const projectsDir = join(homeDir, ".claude", "projects");
  if (!existsSync(projectsDir)) return null;
  const targetFile = `${sessionId}.jsonl`;

  if (cwd) {
    const encoded = encodeClaudeProjectKey(cwd);
    const direct = join(projectsDir, encoded, targetFile);
    if (existsSync(direct)) {
      return { projectKey: encoded, transcriptPath: direct };
    }
  }

  for (const projKey of safeReaddir(projectsDir).sort()) {
    const candidate = join(projectsDir, projKey, targetFile);
    if (existsSync(candidate)) {
      return { projectKey: projKey, transcriptPath: candidate };
    }
  }
  return null;
}

export async function exportClaudeTeleportState(
  ctx: TeleportHarnessExportContext,
): Promise<TeleportHarnessExportResult> {
  if (!ctx.session.harnessSessionId) {
    return { kind: "fallback-only", reason: "Claude session has no harnessSessionId." };
  }
  const sid = validateSessionId(ctx.session.harnessSessionId);
  const found = findClaudeTranscriptLocation(sid, ctx.session.cwd, ctx.homeDir);
  if (!found) {
    return { kind: "fallback-only", reason: `No Claude transcript found on disk for session ${sid}.` };
  }

  const claudeHome = join(ctx.homeDir, ".claude");
  const projectDir = join(claudeHome, "projects", found.projectKey);
  const entries: TarEntryInput[] = [];

  const mainBuf = readFileSync(found.transcriptPath);
  const mainStat = statSync(found.transcriptPath);
  entries.push({ name: "transcript.jsonl", content: mainBuf, mtimeMs: mainStat.mtimeMs });

  // Sidecar directory: <claudeHome>/projects/<srcKey>/<sid>/**
  const sidecarDir = join(projectDir, sid);
  for (const file of collectRegularFilesRecursive(sidecarDir)) {
    entries.push({
      name: `sidecar/${file.relativePath}`,
      content: readFileSync(file.fullPath),
      mtimeMs: file.mtimeMs,
    });
  }

  // File history: <claudeHome>/file-history/<sid>/**
  const fileHistoryDir = join(claudeHome, "file-history", sid);
  for (const file of collectRegularFilesRecursive(fileHistoryDir)) {
    entries.push({
      name: `file-history/${file.relativePath}`,
      content: readFileSync(file.fullPath),
      mtimeMs: file.mtimeMs,
    });
  }

  // Project memory: <claudeHome>/projects/<srcKey>/memory/** (when syncMemory !== false)
  let hasMemory = false;
  if (ctx.syncMemory !== false) {
    const memoryDir = join(projectDir, "memory");
    const memoryFiles = collectRegularFilesRecursive(memoryDir);
    if (memoryFiles.length > 0) {
      hasMemory = true;
      for (const file of memoryFiles) {
        entries.push({
          name: `memory/${file.relativePath}`,
          content: readFileSync(file.fullPath),
          mtimeMs: file.mtimeMs,
        });
      }
    }
  }

  const manifest: ClaudeTeleportManifest = {
    version: TELEPORT_FORMAT_VERSION,
    harness: "claude",
    sessionId: sid,
    sourceProjectKey: found.projectKey,
    hasMemory,
  };
  entries.unshift({
    name: "manifest.json",
    content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
  });

  const uncompressedBytes = entries.reduce((sum, e) => sum + e.content.byteLength, 0);
  const archiveTarGz = createTarGz(entries, { maxBytes: ctx.maxArchiveBytes });
  return {
    kind: "archive",
    archiveTarGz,
    formatVersion: TELEPORT_FORMAT_VERSION,
    fileCount: entries.length,
    uncompressedBytes,
  };
}

export async function importClaudeTeleportState(
  ctx: TeleportHarnessImportContext,
): Promise<void> {
  if (!ctx.session.harnessSessionId) {
    throw new Error("Cannot import Claude teleport state without session.harnessSessionId.");
  }
  const sid = validateSessionId(ctx.session.harnessSessionId);
  const claudeHome = join(ctx.targetHome, ".claude");
  const dstKey = encodeClaudeProjectKey(ctx.targetCwd);
  const dstProjectDir = join(claudeHome, "projects", dstKey);
  const dstMainPath = join(dstProjectDir, `${sid}.jsonl`);

  if (existsSync(dstMainPath) && !ctx.forceOverwrite && !ctx.allowKnownRoundTrip) {
    throw new TeleportCollisionError("claude", sid, dstMainPath);
  }

  const entries = extractTarGzEntries(ctx.archiveTarGz, {
    maxBytes: ctx.maxArchiveBytes,
    targetRootForValidation: claudeHome,
  });

  const byName = new Map(entries.map((e) => [e.name, e]));
  const manifestEntry = byName.get("manifest.json");
  if (manifestEntry) {
    const manifest = parseManifestJson<Partial<ClaudeTeleportManifest>>(manifestEntry.content, "manifest.json");
    if (manifest.harness && manifest.harness !== "claude") {
      throw new TeleportArchiveError(
        "ARCHIVE_CORRUPT",
        `Expected claude teleport archive, got ${manifest.harness}`,
      );
    }
  }

  const transcriptEntry = byName.get("transcript.jsonl");
  if (!transcriptEntry) {
    throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Claude teleport archive missing transcript.jsonl");
  }

  const pathMap: PathRewriteMap = {
    sourceCwd: ctx.sourceCwd,
    targetCwd: ctx.targetCwd,
    sourceHome: ctx.sourceHome,
    targetHome: ctx.targetHome,
  };

  // Rewrite main transcript
  const rewrittenMain = rewriteJsonlPaths(transcriptEntry.content.toString("utf8"), pathMap, {
    pathKeys: CLAUDE_PATH_KEYS,
  });

  // Prepare sidecar & file-history staging before touching live files
  const sidecarEntries = entries.filter((e) => e.name.startsWith("sidecar/"));
  const fileHistoryEntries = entries.filter((e) => e.name.startsWith("file-history/"));
  const memoryEntries =
    ctx.syncMemory !== false ? entries.filter((e) => e.name.startsWith("memory/")) : [];

  let stagedSidecarDir: string | null = null;
  let stagedFileHistoryDir: string | null = null;

  try {
    if (sidecarEntries.length > 0) {
      stagedSidecarDir = makeSiblingStagingDir(dstProjectDir);
      for (const entry of sidecarEntries) {
        const rel = entry.name.slice("sidecar/".length);
        const target = assertPathWithinRoot(stagedSidecarDir, rel);
        mkdirSync(dirname(target), { recursive: true });
        if (rel.endsWith(".jsonl")) {
          const rewritten = rewriteJsonlPaths(entry.content.toString("utf8"), pathMap, {
            pathKeys: CLAUDE_PATH_KEYS,
          });
          writeFileSync(target, rewritten, "utf8");
        } else {
          writeFileSync(target, entry.content);
        }
      }
    }

    if (fileHistoryEntries.length > 0) {
      const fhParent = join(claudeHome, "file-history");
      stagedFileHistoryDir = makeSiblingStagingDir(fhParent);
      for (const entry of fileHistoryEntries) {
        const rel = entry.name.slice("file-history/".length);
        const target = assertPathWithinRoot(stagedFileHistoryDir, rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, entry.content);
      }
    }

    // Commit main transcript, sidecar, file-history, and memory
    writeFileAtomically(dstMainPath, rewrittenMain);

    if (stagedSidecarDir) {
      replaceDirectoryAtomically(join(dstProjectDir, sid), stagedSidecarDir);
      stagedSidecarDir = null;
    }

    if (stagedFileHistoryDir) {
      replaceDirectoryAtomically(join(claudeHome, "file-history", sid), stagedFileHistoryDir);
      stagedFileHistoryDir = null;
    }

    if (memoryEntries.length > 0) {
      const dstMemoryDir = join(dstProjectDir, "memory");
      mkdirSync(dstMemoryDir, { recursive: true });
      for (const entry of memoryEntries) {
        const rel = entry.name.slice("memory/".length);
        const target = assertPathWithinRoot(dstMemoryDir, rel);
        writeFileAtomically(target, entry.content);
      }
    }
  } finally {
    if (stagedSidecarDir) {
      rmSync(stagedSidecarDir, { recursive: true, force: true });
    }
    if (stagedFileHistoryDir) {
      rmSync(stagedFileHistoryDir, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Codex CLI teleport exporter & importer
// ---------------------------------------------------------------------------

const CODEX_PATH_KEYS = new Set(["cwd", "workdir", "working_directory"]);

interface CodexTeleportManifest {
  version: number;
  harness: "codex";
  sessionId: string;
  rolloutRelativePath: string;
}

function inspectCodexRolloutMeta(
  filePath: string,
): { id?: string; isSubagent: boolean } {
  try {
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/).slice(0, 40);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry.type === "session_meta" && entry.payload && typeof entry.payload === "object") {
          const p = entry.payload as Record<string, unknown>;
          const isSubagent =
            (typeof p.parent_thread_id === "string" && p.parent_thread_id.length > 0) ||
            Boolean(p.source && typeof p.source === "object" && "subagent" in (p.source as Record<string, unknown>));
          return {
            id: typeof p.id === "string" ? p.id : undefined,
            isSubagent,
          };
        }
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    // ignore unreadable
  }
  return { isSubagent: false };
}

function findCodexRolloutLocation(
  sessionId: string,
  homeDir: string,
): { fullPath: string; relativePath: string } | null {
  const sessionsRoot = join(homeDir, ".codex", "sessions");
  if (!existsSync(sessionsRoot)) return null;

  const files = collectRegularFilesRecursive(sessionsRoot).filter((f) =>
    f.relativePath.endsWith(".jsonl"),
  );

  const exactSuffix = `${sessionId}.jsonl`;
  const exactMatches = files.filter((f) => {
    const base = f.relativePath.split("/").pop() ?? "";
    return base === exactSuffix || base.endsWith(`-${exactSuffix}`);
  });
  const looseMatches =
    exactMatches.length > 0
      ? exactMatches
      : files.filter((f) => (f.relativePath.split("/").pop() ?? "").includes(sessionId));

  if (looseMatches.length === 0) return null;
  if (looseMatches.length === 1) {
    const only = looseMatches[0]!;
    return { fullPath: only.fullPath, relativePath: only.relativePath };
  }

  // Prefer non-subagent rollout whose session_meta.payload.id matches sessionId
  let fallback = looseMatches[0]!;
  for (const candidate of looseMatches) {
    const meta = inspectCodexRolloutMeta(candidate.fullPath);
    if (meta.id === sessionId && !meta.isSubagent) {
      return { fullPath: candidate.fullPath, relativePath: candidate.relativePath };
    }
    if (!meta.isSubagent) {
      fallback = candidate;
    }
  }
  return { fullPath: fallback.fullPath, relativePath: fallback.relativePath };
}

function extractCodexIndexLinesForSession(homeDir: string, sessionId: string): string[] {
  const indexPath = join(homeDir, ".codex", "session_index.jsonl");
  if (!existsSync(indexPath)) return [];
  const raw = readFileSync(indexPath, "utf8");
  const matched: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.id === sessionId) {
        matched.push(line);
      }
    } catch {
      // ignore malformed lines
    }
  }
  return matched;
}

export async function exportCodexTeleportState(
  ctx: TeleportHarnessExportContext,
): Promise<TeleportHarnessExportResult> {
  if (!ctx.session.harnessSessionId) {
    return { kind: "fallback-only", reason: "Codex session has no harnessSessionId." };
  }
  const sid = validateSessionId(ctx.session.harnessSessionId);
  const found = findCodexRolloutLocation(sid, ctx.homeDir);
  if (!found) {
    return { kind: "fallback-only", reason: `No Codex rollout found on disk for session ${sid}.` };
  }

  const rolloutRelPath = validateArchiveEntryPath(found.relativePath.split(sep).join("/"));
  const rolloutBuf = readFileSync(found.fullPath);
  const rolloutStat = statSync(found.fullPath);

  const manifest: CodexTeleportManifest = {
    version: TELEPORT_FORMAT_VERSION,
    harness: "codex",
    sessionId: sid,
    rolloutRelativePath: rolloutRelPath,
  };

  const entries: TarEntryInput[] = [
    {
      name: "manifest.json",
      content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
    },
    {
      name: "rollout.jsonl",
      content: rolloutBuf,
      mtimeMs: rolloutStat.mtimeMs,
    },
  ];

  const indexLines = extractCodexIndexLinesForSession(ctx.homeDir, sid);
  if (indexLines.length > 0) {
    entries.push({
      name: "session_index_entries.jsonl",
      content: Buffer.from(`${indexLines.join("\n")}\n`, "utf8"),
    });
  }

  const uncompressedBytes = entries.reduce((sum, e) => sum + e.content.byteLength, 0);
  const archiveTarGz = createTarGz(entries, { maxBytes: ctx.maxArchiveBytes });
  return {
    kind: "archive",
    archiveTarGz,
    formatVersion: TELEPORT_FORMAT_VERSION,
    fileCount: entries.length,
    uncompressedBytes,
  };
}

export async function importCodexTeleportState(
  ctx: TeleportHarnessImportContext,
): Promise<void> {
  if (!ctx.session.harnessSessionId) {
    throw new Error("Cannot import Codex teleport state without session.harnessSessionId.");
  }
  const sid = validateSessionId(ctx.session.harnessSessionId);
  const codexHome = join(ctx.targetHome, ".codex");
  const sessionsRoot = join(codexHome, "sessions");

  const entries = extractTarGzEntries(ctx.archiveTarGz, {
    maxBytes: ctx.maxArchiveBytes,
    targetRootForValidation: codexHome,
  });

  const byName = new Map(entries.map((e) => [e.name, e]));
  const manifestEntry = byName.get("manifest.json");
  if (!manifestEntry) {
    throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Codex teleport archive missing manifest.json");
  }
  const manifest = parseManifestJson<Partial<CodexTeleportManifest>>(manifestEntry.content, "manifest.json");
  if (manifest.harness !== "codex" || typeof manifest.rolloutRelativePath !== "string") {
    throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Invalid Codex teleport manifest");
  }

  const rolloutEntry = byName.get("rollout.jsonl");
  if (!rolloutEntry) {
    throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Codex teleport archive missing rollout.jsonl");
  }

  const dstRolloutPath = assertPathWithinRoot(sessionsRoot, manifest.rolloutRelativePath);
  const existingRollout = findCodexRolloutLocation(sid, ctx.targetHome);
  const existingCollisionPath = existsSync(dstRolloutPath)
    ? dstRolloutPath
    : existingRollout?.fullPath;

  if (existingCollisionPath && !ctx.forceOverwrite && !ctx.allowKnownRoundTrip) {
    throw new TeleportCollisionError("codex", sid, existingCollisionPath);
  }

  const pathMap: PathRewriteMap = {
    sourceCwd: ctx.sourceCwd,
    targetCwd: ctx.targetCwd,
    sourceHome: ctx.sourceHome,
    targetHome: ctx.targetHome,
  };

  const rewrittenRollout = rewriteJsonlPaths(rolloutEntry.content.toString("utf8"), pathMap, {
    pathKeys: CODEX_PATH_KEYS,
  });

  // Write rollout atomically first
  writeFileAtomically(dstRolloutPath, rewrittenRollout);

  // If round-trip/force replaced an older rollout at a different relative path, remove the stale duplicate
  if (
    existingRollout &&
    resolve(existingRollout.fullPath) !== resolve(dstRolloutPath) &&
    existsSync(existingRollout.fullPath)
  ) {
    try {
      rmSync(existingRollout.fullPath, { force: true });
    } catch {
      // best effort cleanup
    }
  }

  // Upsert matching entry in ~/.codex/session_index.jsonl preserving all other sessions
  const indexEntry = byName.get("session_index_entries.jsonl");
  if (indexEntry) {
    const rewrittenIndexChunk = rewriteJsonlPaths(indexEntry.content.toString("utf8"), pathMap, {
      pathKeys: CODEX_PATH_KEYS,
    });
    const newLines = rewrittenIndexChunk
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (newLines.length > 0) {
      const indexPath = join(codexHome, "session_index.jsonl");
      const preservedLines: string[] = [];
      if (existsSync(indexPath)) {
        const existingRaw = readFileSync(indexPath, "utf8");
        for (const line of existingRaw.split(/\r?\n/)) {
          if (!line.trim()) continue;
          let keep = true;
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.id === sid) {
              keep = false;
            }
          } catch {
            // Preserve unparseable lines verbatim
          }
          if (keep) preservedLines.push(line);
        }
      }
      const finalContent = `${[...preservedLines, ...newLines].join("\n")}\n`;
      writeFileAtomically(indexPath, finalContent);
    }
  }
}

// ---------------------------------------------------------------------------
// Antigravity (agy) teleport exporter & importer
// ---------------------------------------------------------------------------

const AGY_PATH_KEYS = new Set([
  "cwd",
  "workspace",
  "workspacePath",
  "workspaceRoot",
  "workspaceDir",
  "projectPath",
  "rootPath",
  "workingDirectory",
]);

const AGY_URI_AND_COLLECTION_KEYS = new Set([
  "workspaceUri",
  "workspaceUris",
  "workspace_uri",
  "workspace_uris",
  "workspaces",
  "workspacePaths",
  "workspaceFolders",
]);

interface AgyTeleportManifest {
  version: number;
  harness: "agy";
  sessionId: string;
  hasConversationDb?: boolean;
  hasBrain?: boolean;
}

function resolveAgyRoot(homeDir: string): string {
  return join(homeDir, ".gemini", "antigravity-cli");
}

function resolveAgyBrainDir(homeDir: string, sessionId: string): string {
  return join(resolveAgyRoot(homeDir), "brain", sessionId);
}

function resolveAgyConversationDbPath(homeDir: string, sessionId: string): string {
  return join(resolveAgyRoot(homeDir), "conversations", `${sessionId}.db`);
}

function readRegularFileIfPresent(
  filePath: string,
): { content: Buffer; mtimeMs: number } | null {
  if (!existsSync(filePath)) return null;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return { content: readFileSync(filePath), mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export async function exportAgyTeleportState(
  ctx: TeleportHarnessExportContext,
): Promise<TeleportHarnessExportResult> {
  if (!ctx.session.harnessSessionId) {
    return { kind: "fallback-only", reason: "Antigravity session has no harnessSessionId." };
  }
  const sid = validateSessionId(ctx.session.harnessSessionId);
  const agyRoot = resolveAgyRoot(ctx.homeDir);
  const convDir = join(agyRoot, "conversations");
  const annotationsDir = join(agyRoot, "annotations");
  const brainDir = resolveAgyBrainDir(ctx.homeDir, sid);

  const dbFile = readRegularFileIfPresent(join(convDir, `${sid}.db`));
  const dbWalFile = readRegularFileIfPresent(join(convDir, `${sid}.db-wal`));
  const dbShmFile = readRegularFileIfPresent(join(convDir, `${sid}.db-shm`));
  const pbFile = readRegularFileIfPresent(join(convDir, `${sid}.pb`));
  const annotationFile = readRegularFileIfPresent(join(annotationsDir, `${sid}.pbtxt`));
  const brainFiles = collectRegularFilesRecursive(brainDir);

  const hasConversationDb = dbFile !== null;
  const hasBrain = brainFiles.length > 0;

  if (!hasConversationDb && !hasBrain) {
    return {
      kind: "fallback-only",
      reason: `No Antigravity conversation database or brain directory found on disk for session ${sid}.`,
    };
  }

  const manifest: AgyTeleportManifest = {
    version: TELEPORT_FORMAT_VERSION,
    harness: "agy",
    sessionId: sid,
    hasConversationDb,
    hasBrain,
  };

  const entries: TarEntryInput[] = [
    {
      name: "manifest.json",
      content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
    },
  ];

  if (dbFile) {
    entries.push({
      name: `conversations/${sid}.db`,
      content: dbFile.content,
      mtimeMs: dbFile.mtimeMs,
    });
  }
  if (dbWalFile) {
    entries.push({
      name: `conversations/${sid}.db-wal`,
      content: dbWalFile.content,
      mtimeMs: dbWalFile.mtimeMs,
    });
  }
  if (dbShmFile) {
    entries.push({
      name: `conversations/${sid}.db-shm`,
      content: dbShmFile.content,
      mtimeMs: dbShmFile.mtimeMs,
    });
  }
  if (pbFile) {
    entries.push({
      name: `conversations/${sid}.pb`,
      content: pbFile.content,
      mtimeMs: pbFile.mtimeMs,
    });
  }
  if (annotationFile) {
    entries.push({
      name: `annotations/${sid}.pbtxt`,
      content: annotationFile.content,
      mtimeMs: annotationFile.mtimeMs,
    });
  }
  for (const file of brainFiles) {
    entries.push({
      name: `brain/${file.relativePath}`,
      content: readFileSync(file.fullPath),
      mtimeMs: file.mtimeMs,
    });
  }

  const uncompressedBytes = entries.reduce((sum, e) => sum + e.content.byteLength, 0);
  const archiveTarGz = createTarGz(entries, { maxBytes: ctx.maxArchiveBytes });
  return {
    kind: "archive",
    archiveTarGz,
    formatVersion: TELEPORT_FORMAT_VERSION,
    fileCount: entries.length,
    uncompressedBytes,
  };
}

export async function importAgyTeleportState(
  ctx: TeleportHarnessImportContext,
): Promise<void> {
  if (!ctx.session.harnessSessionId) {
    throw new Error("Cannot import Antigravity teleport state without session.harnessSessionId.");
  }
  const sid = validateSessionId(ctx.session.harnessSessionId);
  const agyRoot = resolveAgyRoot(ctx.targetHome);
  const convRoot = join(agyRoot, "conversations");
  const annotationsRoot = join(agyRoot, "annotations");
  const brainRoot = join(agyRoot, "brain");
  const dstDbPath = join(convRoot, `${sid}.db`);
  const dstDbWalPath = join(convRoot, `${sid}.db-wal`);
  const dstDbShmPath = join(convRoot, `${sid}.db-shm`);
  const dstPbPath = join(convRoot, `${sid}.pb`);
  const dstAnnotationPath = join(annotationsRoot, `${sid}.pbtxt`);
  const dstBrainDir = join(brainRoot, sid);

  const existingCollision = existsSync(dstDbPath)
    ? dstDbPath
    : existsSync(dstBrainDir)
      ? dstBrainDir
      : null;
  if (existingCollision && !ctx.forceOverwrite && !ctx.allowKnownRoundTrip) {
    throw new TeleportCollisionError("agy", sid, existingCollision);
  }

  const entries = extractTarGzEntries(ctx.archiveTarGz, {
    maxBytes: ctx.maxArchiveBytes,
    targetRootForValidation: agyRoot,
  });

  const byName = new Map(entries.map((e) => [e.name, e]));
  const manifestEntry = byName.get("manifest.json");
  if (manifestEntry) {
    const manifest = parseManifestJson<Partial<AgyTeleportManifest>>(
      manifestEntry.content,
      "manifest.json",
    );
    if (manifest.harness && manifest.harness !== "agy") {
      throw new TeleportArchiveError(
        "ARCHIVE_CORRUPT",
        `Expected agy teleport archive, got ${manifest.harness}`,
      );
    }
  }

  const dbEntry = byName.get(`conversations/${sid}.db`);
  const dbWalEntry = byName.get(`conversations/${sid}.db-wal`);
  const dbShmEntry = byName.get(`conversations/${sid}.db-shm`);
  const pbEntry = byName.get(`conversations/${sid}.pb`);
  const annotationEntry = byName.get(`annotations/${sid}.pbtxt`);
  const brainEntries = entries.filter((e) => e.name.startsWith("brain/"));

  if (!dbEntry && brainEntries.length === 0) {
    throw new TeleportArchiveError(
      "ARCHIVE_CORRUPT",
      "Antigravity teleport archive contains neither conversation database nor brain files",
    );
  }

  const pathMap: PathRewriteMap = {
    sourceCwd: ctx.sourceCwd,
    targetCwd: ctx.targetCwd,
    sourceHome: ctx.sourceHome,
    targetHome: ctx.targetHome,
  };
  const rewriteOptions: JsonRewriteOptions = {
    pathKeys: AGY_PATH_KEYS,
    uriOrCollectionKeys: AGY_URI_AND_COLLECTION_KEYS,
    supportFileUriOnPathKeys: true,
  };

  let stagedDir: string | null = null;
  try {
    if (brainEntries.length > 0) {
      stagedDir = makeSiblingStagingDir(brainRoot);
      for (const entry of brainEntries) {
        const rel = entry.name.slice("brain/".length);
        const target = assertPathWithinRoot(stagedDir, rel);
        mkdirSync(dirname(target), { recursive: true });
        if (rel.endsWith(".json")) {
          const rewritten = rewriteJsonFilePaths(entry.content.toString("utf8"), pathMap, rewriteOptions);
          writeFileSync(target, rewritten, "utf8");
        } else if (rel.endsWith(".jsonl")) {
          const rewritten = rewriteJsonlPaths(entry.content.toString("utf8"), pathMap, rewriteOptions);
          writeFileSync(target, rewritten, "utf8");
        } else {
          writeFileSync(target, entry.content);
        }
      }
    }

    // Restore conversation SQLite database & optional sidecars (.db-wal, .db-shm, .pb)
    if (dbEntry) {
      writeFileAtomically(dstDbPath, dbEntry.content);
      if (dbWalEntry) {
        writeFileAtomically(dstDbWalPath, dbWalEntry.content);
      } else if (existsSync(dstDbWalPath)) {
        rmSync(dstDbWalPath, { force: true });
      }
      if (dbShmEntry) {
        writeFileAtomically(dstDbShmPath, dbShmEntry.content);
      } else if (existsSync(dstDbShmPath)) {
        rmSync(dstDbShmPath, { force: true });
      }
    } else {
      if (dbWalEntry) writeFileAtomically(dstDbWalPath, dbWalEntry.content);
      if (dbShmEntry) writeFileAtomically(dstDbShmPath, dbShmEntry.content);
    }

    if (pbEntry) {
      writeFileAtomically(dstPbPath, pbEntry.content);
    }
    if (annotationEntry) {
      writeFileAtomically(dstAnnotationPath, annotationEntry.content);
    }

    if (stagedDir) {
      replaceDirectoryAtomically(dstBrainDir, stagedDir);
      stagedDir = null;
    }
  } finally {
    if (stagedDir) {
      rmSync(stagedDir, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Grok Build teleport exporter & importer
// Stores sessions under `~/.grok/sessions/<encodeURIComponent(cwd)>/<sid>/`
// ---------------------------------------------------------------------------

const GROK_PATH_KEYS = new Set([
  "cwd",
  "working_directory",
  "file_path",
  "workspace",
  "workingDirectory",
]);
const GROK_HOME_FIRST_KEYS = new Set(["grok_home"]);

interface GrokTeleportManifest {
  version: number;
  harness: "grok";
  sessionId: string;
  entryKind: "dir";
  entryName: string;
}

function isGrokLockFile(relativePath: string): boolean {
  const base = relativePath.split("/").pop() ?? relativePath;
  return base.endsWith(".lock");
}

function findGrokSessionDir(
  sessionId: string,
  cwd: string | undefined,
  homeDir: string,
): string | null {
  const sessionsRoot = join(homeDir, ".grok", "sessions");
  if (!existsSync(sessionsRoot)) return null;

  const checkCwdDir = (cwdDir: string): string | null => {
    const candidate = join(cwdDir, sessionId);
    if (!existsSync(candidate)) return null;
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      return candidate;
    } catch {
      return null;
    }
  };

  if (cwd) {
    const direct = checkCwdDir(join(sessionsRoot, encodeURIComponent(cwd)));
    if (direct) return direct;
  }

  for (const encodedCwd of safeReaddir(sessionsRoot).sort()) {
    const found = checkCwdDir(join(sessionsRoot, encodedCwd));
    if (found) return found;
  }
  return null;
}

export async function exportGrokTeleportState(
  ctx: TeleportHarnessExportContext,
): Promise<TeleportHarnessExportResult> {
  if (!ctx.session.harnessSessionId) {
    return { kind: "fallback-only", reason: "Grok session has no harnessSessionId." };
  }
  const sid = validateSessionId(ctx.session.harnessSessionId);
  const sessionDir = findGrokSessionDir(sid, ctx.session.cwd, ctx.homeDir);
  if (!sessionDir) {
    return {
      kind: "fallback-only",
      reason: `No portable Grok session directory found on disk for session ${sid}.`,
    };
  }

  // Bundle all regular files inside the session dir, excluding transient *.lock files
  const files = collectRegularFilesRecursive(sessionDir).filter(
    (f) => !isGrokLockFile(f.relativePath),
  );
  if (files.length === 0) {
    return {
      kind: "fallback-only",
      reason: `Grok session directory contains no portable files for session ${sid}.`,
    };
  }

  const manifest: GrokTeleportManifest = {
    version: TELEPORT_FORMAT_VERSION,
    harness: "grok",
    sessionId: sid,
    entryKind: "dir",
    entryName: sid,
  };

  const entries: TarEntryInput[] = [
    {
      name: "manifest.json",
      content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
    },
  ];

  for (const file of files) {
    entries.push({
      name: `session/${file.relativePath}`,
      content: readFileSync(file.fullPath),
      mtimeMs: file.mtimeMs,
    });
  }

  const uncompressedBytes = entries.reduce((sum, e) => sum + e.content.byteLength, 0);
  const archiveTarGz = createTarGz(entries, { maxBytes: ctx.maxArchiveBytes });
  return {
    kind: "archive",
    archiveTarGz,
    formatVersion: TELEPORT_FORMAT_VERSION,
    fileCount: entries.length,
    uncompressedBytes,
  };
}

export async function importGrokTeleportState(
  ctx: TeleportHarnessImportContext,
): Promise<void> {
  if (!ctx.session.harnessSessionId) {
    throw new Error("Cannot import Grok teleport state without session.harnessSessionId.");
  }
  const sid = validateSessionId(ctx.session.harnessSessionId);
  const dstCwdDir = join(ctx.targetHome, ".grok", "sessions", encodeURIComponent(ctx.targetCwd));
  const dstTarget = assertPathWithinRoot(dstCwdDir, sid);

  if (existsSync(dstTarget) && !ctx.forceOverwrite && !ctx.allowKnownRoundTrip) {
    throw new TeleportCollisionError("grok", sid, dstTarget);
  }

  const entries = extractTarGzEntries(ctx.archiveTarGz, {
    maxBytes: ctx.maxArchiveBytes,
    targetRootForValidation: dstCwdDir,
  });

  const manifestEntry = entries.find((e) => e.name === "manifest.json");
  if (!manifestEntry) {
    throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Grok teleport archive missing manifest.json");
  }
  const manifest = parseManifestJson<Partial<GrokTeleportManifest>>(
    manifestEntry.content,
    "manifest.json",
  );
  if (manifest.harness !== "grok") {
    throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Invalid Grok teleport manifest");
  }
  if (manifest.entryName !== undefined && manifest.entryName !== sid) {
    throw new TeleportArchiveError(
      "ARCHIVE_INVALID_PATH",
      `Grok archive entryName "${manifest.entryName}" does not match session "${sid}"`,
    );
  }

  const dirEntries = entries.filter((e) => {
    if (!e.name.startsWith("session/")) return false;
    const rel = e.name.slice("session/".length);
    return !isGrokLockFile(rel);
  });
  if (dirEntries.length === 0) {
    throw new TeleportArchiveError("ARCHIVE_CORRUPT", "Grok teleport archive contains no session files");
  }

  const pathMap: PathRewriteMap = {
    sourceCwd: ctx.sourceCwd,
    targetCwd: ctx.targetCwd,
    sourceHome: ctx.sourceHome,
    targetHome: ctx.targetHome,
  };
  const rewriteOptions: JsonRewriteOptions = {
    pathKeys: GROK_PATH_KEYS,
    homeFirstPathKeys: GROK_HOME_FIRST_KEYS,
  };

  let stagedDir: string | null = null;
  try {
    stagedDir = makeSiblingStagingDir(dstCwdDir);
    for (const entry of dirEntries) {
      const rel = entry.name.slice("session/".length);
      const target = assertPathWithinRoot(stagedDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      if (rel.endsWith(".json")) {
        writeFileSync(
          target,
          rewriteJsonFilePaths(entry.content.toString("utf8"), pathMap, rewriteOptions),
          "utf8",
        );
      } else if (rel.endsWith(".jsonl")) {
        writeFileSync(
          target,
          rewriteJsonlPaths(entry.content.toString("utf8"), pathMap, rewriteOptions),
          "utf8",
        );
      } else {
        writeFileSync(target, entry.content);
      }
    }
    replaceDirectoryAtomically(dstTarget, stagedDir);
    stagedDir = null;
  } finally {
    if (stagedDir) {
      rmSync(stagedDir, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Top-level registry / dispatcher & collision probe
// ---------------------------------------------------------------------------

export async function exportHarnessTeleportState(
  ctx: TeleportHarnessExportContext,
  adapter?: Pick<HarnessAdapter, "id" | "exportTeleportState">,
): Promise<TeleportHarnessExportResult> {
  if (adapter?.exportTeleportState) {
    const custom = await adapter.exportTeleportState(ctx);
    if (!custom) {
      return {
        kind: "fallback-only",
        reason: `Harness adapter "${adapter.id}" returned no portable teleport archive.`,
      };
    }
    if (custom.kind === "archive") {
      const maxBytes = ctx.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
      if (custom.archiveTarGz.byteLength > maxBytes) {
        throw new TeleportArchiveError(
          "ARCHIVE_SIZE_LIMIT",
          `Adapter "${adapter.id}" produced teleport archive exceeding size cap (${custom.archiveTarGz.byteLength} > ${maxBytes} bytes).`,
        );
      }
    }
    return custom;
  }

  switch (ctx.session.harness) {
    case "claude":
      return exportClaudeTeleportState(ctx);
    case "codex":
      return exportCodexTeleportState(ctx);
    case "agy":
      return exportAgyTeleportState(ctx);
    case "grok":
      return exportGrokTeleportState(ctx);
    default:
      return {
        kind: "fallback-only",
        reason: `Harness "${ctx.session.harness}" has no built-in native teleport exporter.`,
      };
  }
}

export async function importHarnessTeleportState(
  ctx: TeleportHarnessImportContext,
  adapter?: Pick<HarnessAdapter, "id" | "importTeleportState">,
): Promise<void> {
  const maxBytes = ctx.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  if (ctx.archiveTarGz.byteLength > maxBytes) {
    throw new TeleportArchiveError(
      "ARCHIVE_SIZE_LIMIT",
      `Teleport archive exceeds size cap (${ctx.archiveTarGz.byteLength} > ${maxBytes} bytes).`,
    );
  }

  if (adapter?.importTeleportState) {
    await adapter.importTeleportState(ctx);
    return;
  }

  switch (ctx.session.harness) {
    case "claude":
      return importClaudeTeleportState(ctx);
    case "codex":
      return importCodexTeleportState(ctx);
    case "agy":
      return importAgyTeleportState(ctx);
    case "grok":
      return importGrokTeleportState(ctx);
    default:
      throw new Error(
        `Unsupported harness "${ctx.session.harness}" for native teleport archive import.`,
      );
  }
}

export function probeHarnessTeleportCollision(
  params: TeleportCollisionProbeParams,
): TeleportCollisionProbeResult {
  if (!params.harnessSessionId) {
    return { collides: false };
  }
  const sid = validateSessionId(params.harnessSessionId);

  switch (params.harness) {
    case "claude": {
      const dstKey = encodeClaudeProjectKey(params.targetCwd);
      const dstMain = join(params.targetHome, ".claude", "projects", dstKey, `${sid}.jsonl`);
      if (existsSync(dstMain)) {
        return {
          collides: true,
          existingPath: dstMain,
          reason: `Existing Claude transcript found at ${dstMain}`,
        };
      }
      return { collides: false };
    }
    case "codex": {
      const found = findCodexRolloutLocation(sid, params.targetHome);
      if (found) {
        return {
          collides: true,
          existingPath: found.fullPath,
          reason: `Existing Codex rollout found at ${found.fullPath}`,
        };
      }
      return { collides: false };
    }
    case "agy": {
      const dstDb = resolveAgyConversationDbPath(params.targetHome, sid);
      if (existsSync(dstDb)) {
        return {
          collides: true,
          existingPath: dstDb,
          reason: `Existing Antigravity conversation database found at ${dstDb}`,
        };
      }
      const dstDir = resolveAgyBrainDir(params.targetHome, sid);
      if (existsSync(dstDir)) {
        return {
          collides: true,
          existingPath: dstDir,
          reason: `Existing Antigravity brain directory found at ${dstDir}`,
        };
      }
      return { collides: false };
    }
    case "grok": {
      const dstTarget = join(
        params.targetHome,
        ".grok",
        "sessions",
        encodeURIComponent(params.targetCwd),
        sid,
      );
      if (existsSync(dstTarget)) {
        return {
          collides: true,
          existingPath: dstTarget,
          reason: `Existing Grok session directory found at ${dstTarget}`,
        };
      }
      return { collides: false };
    }
    default:
      return { collides: false };
  }
}

// ---------------------------------------------------------------------------
// Context handoff prompt builder (for fallback-only harnesses / opt-in handoff)
// ---------------------------------------------------------------------------

function parseStreamItemsJsonl(streamItemsJsonl: string): ConversationItem[] {
  const items: ConversationItem[] = [];
  if (!streamItemsJsonl) return items;
  for (const rawLine of streamItemsJsonl.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<ConversationItem>;
      if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") {
        items.push(parsed as ConversationItem);
      }
    } catch {
      // ignore malformed stream item line
    }
  }
  return items;
}

function truncateBlock(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  const keepHead = Math.max(40, Math.floor(maxLen * 0.7));
  const keepTail = Math.max(20, maxLen - keepHead - 16);
  return `${clean.slice(0, keepHead).trimEnd()}\n… (truncated) …\n${clean.slice(-keepTail).trimStart()}`;
}

function singleLine(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Builds a concise, high-signal structured handoff prompt from `hq2`'s `.items.jsonl`
 * conversation stream for harnesses without portable native session state.
 */
export function buildContextHandoffPrompt(
  streamItemsJsonl: string,
  session: Pick<
    AgentSession,
    "id" | "name" | "title" | "role" | "harness" | "host" | "cwd" | "branch" | "model"
  >,
  meta?: ContextHandoffMeta,
): string {
  const maxChars = Math.max(1_000, meta?.maxChars ?? 12_000);
  const maxItems = Math.max(1, meta?.maxItems ?? 30);
  const allItems = parseStreamItemsJsonl(streamItemsJsonl);

  const sourceHost = meta?.sourceHost ?? session.host;
  const targetHost = meta?.targetHost ?? "target";
  const sourceCwd = meta?.sourceCwd ?? session.cwd;
  const targetCwd = meta?.targetCwd ?? session.cwd;
  const branch = meta?.branch ?? session.branch;

  // Summarize files modified across the entire stream (deduplicated)
  const modifiedFiles = new Map<string, { added: number; removed: number; ops: number }>();
  const recentErrors: string[] = [];

  for (const item of allItems) {
    if (item.kind === "tool") {
      if ((item.category === "edit" || item.category === "write") && item.target) {
        const prev = modifiedFiles.get(item.target) ?? { added: 0, removed: 0, ops: 0 };
        prev.added += item.diff?.added ?? 0;
        prev.removed += item.diff?.removed ?? 0;
        prev.ops += 1;
        modifiedFiles.set(item.target, prev);
      }
      if (item.status === "error") {
        const target = item.target ? `(${singleLine(item.target, 70)})` : "";
        const errSnippet = item.outputLines[0] ? `: ${singleLine(item.outputLines[0], 100)}` : "";
        const exitInfo = item.exitCode !== undefined ? ` [exit ${item.exitCode}]` : "";
        recentErrors.push(`${item.name}${target}${exitInfo}${errSnippet}`);
      }
    } else if (item.kind === "error") {
      recentErrors.push(singleLine(item.text, 140));
    }
  }

  // Filter to high-signal conversation entries (exclude internal thinking & token metadata)
  const highSignal = allItems.filter(
    (item) => item.kind !== "thinking" && item.kind !== "turn_meta",
  );
  const omittedCount = Math.max(0, highSignal.length - maxItems);
  const recentItems = highSignal.slice(-maxItems);

  const headerLines: string[] = [
    "# Teleported Session Context Handoff",
    "",
    "This session was migrated via hq2 context handoff because native harness disk state was not available for direct transfer. Continue the work seamlessly from this state without repeating already-completed steps.",
    "",
    "## Session Metadata",
    `- Session: ${session.name}${session.title ? ` — ${session.title}` : ""} (id: ${session.id})`,
    ...(session.role ? [`- Role: ${session.role}`] : []),
    `- Harness: ${session.harness}${session.model ? ` (${session.model})` : ""}`,
    `- Host: ${sourceHost} → ${targetHost}`,
    `- Workspace: ${sourceCwd} → ${targetCwd}`,
    ...(branch ? [`- Branch: ${branch}`] : []),
    ...(meta?.reason ? [`- Handoff reason: ${meta.reason}`] : []),
  ];

  const summarySections: string[] = [];
  if (modifiedFiles.size > 0) {
    const fileLines = [...modifiedFiles.entries()]
      .slice(-20)
      .map(([file, stats]) => {
        const diffPart =
          stats.added > 0 || stats.removed > 0 ? ` (+${stats.added}/-${stats.removed})` : "";
        return `- ${file}${diffPart}`;
      });
    summarySections.push(["## Files Modified", ...fileLines].join("\n"));
  }

  if (recentErrors.length > 0) {
    const errLines = recentErrors.slice(-6).map((e) => `- ${e}`);
    summarySections.push(["## Recent Errors / Failures", ...errLines].join("\n"));
  }

  const footer =
    "\n## Next Step\nResume work in the target workspace above. Verify current working-tree state if needed, then pick up cleanly from the latest user request and assistant progress.";

  const prefixText = [headerLines.join("\n"), ...summarySections].join("\n\n");

  const formattedEntries: string[] = [];
  for (const item of recentItems) {
    switch (item.kind) {
      case "user": {
        const tag = item.source?.label
          ? `User (${item.source.label})`
          : item.source?.kind && item.source.kind !== "human"
            ? `User (${item.source.kind})`
            : "User";
        formattedEntries.push(`### ${tag}\n${truncateBlock(item.text, 900)}`);
        break;
      }
      case "assistant": {
        formattedEntries.push(`### Assistant\n${truncateBlock(item.text, 1_100)}`);
        break;
      }
      case "tool": {
        const target = item.target ? `(${singleLine(item.target, 80)})` : "";
        const statusTag =
          item.status === "error"
            ? item.exitCode !== undefined
              ? `error exit ${item.exitCode}`
              : "error"
            : item.status;
        const diffSummary = item.diff ? ` [+${item.diff.added}/-${item.diff.removed}]` : "";
        const outPreview =
          item.status === "error" && item.outputLines.length > 0
            ? ` — ${singleLine(item.outputLines.slice(0, 2).join(" | "), 120)}`
            : "";
        formattedEntries.push(`- Tool: ${item.name}${target} [${statusTag}]${diffSummary}${outPreview}`);
        break;
      }
      case "permission": {
        formattedEntries.push(
          `- Permission (${item.status}): ${item.toolName}${item.summary ? ` — ${singleLine(item.summary, 100)}` : ""}`,
        );
        break;
      }
      case "error": {
        formattedEntries.push(`- Error: ${singleLine(item.text, 180)}`);
        break;
      }
      case "notice": {
        formattedEntries.push(`- Notice: ${singleLine(item.text, 160)}`);
        break;
      }
      case "compaction": {
        formattedEntries.push(`- Context compacted (${item.trigger ?? "auto"})`);
        break;
      }
    }
  }

  // Fit transcript entries from most-recent backwards within remaining character budget
  const historyHeading = "\n\n## Recent Conversation & Activity\n";
  const budgetForHistory = maxChars - prefixText.length - historyHeading.length - footer.length;

  let historyBody: string;
  if (formattedEntries.length === 0) {
    historyBody = "_No prior conversation items were recorded in the hq2 stream._";
  } else if (budgetForHistory <= 120) {
    historyBody = `_${formattedEntries.length} recent item(s) omitted due to handoff size limit._`;
  } else {
    const keptReversed: string[] = [];
    let used = 0;
    let droppedForBudget = 0;
    for (let i = formattedEntries.length - 1; i >= 0; i--) {
      const entry = formattedEntries[i]!;
      const cost = entry.length + 2;
      if (used + cost > budgetForHistory - 64 && keptReversed.length > 0) {
        droppedForBudget = i + 1;
        break;
      }
      keptReversed.push(entry);
      used += cost;
    }
    const totalOmitted = omittedCount + droppedForBudget;
    const kept = keptReversed.reverse();
    if (totalOmitted > 0) {
      kept.unshift(`_(${totalOmitted} earlier stream item(s) omitted)_`);
    }
    historyBody = kept.join("\n\n");
  }

  const full = `${prefixText}${historyHeading}${historyBody}${footer}`;
  return full.length <= maxChars ? full : `${full.slice(0, maxChars - 1)}…`;
}
