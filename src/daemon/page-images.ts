import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { DEFAULT_MAX_ASSET_BYTES, detectImageMimeType } from "../pages/store.js";
import {
  PageAuthorityError,
  type PageApplyOp,
  type PageBlockInput,
} from "../pages/types.js";

function resolveImageBlockLocalFile(
  block: PageBlockInput,
  baseDir: string,
  maxAssetBytes: number,
): PageBlockInput {
  if (!block || typeof block !== "object" || block.type !== "image") {
    return block;
  }
  const raw = block as unknown as Record<string, unknown>;
  if (!("filePath" in raw) || raw.filePath === undefined) {
    return block;
  }
  if (typeof raw.filePath !== "string" || !raw.filePath.trim()) {
    throw new PageAuthorityError("invalid_block", "Image block filePath must be a non-empty string.", 400);
  }
  if (raw.bytesBase64 !== undefined || raw.assetHash !== undefined) {
    throw new PageAuthorityError(
      "invalid_block",
      "Image block with filePath must not also specify bytesBase64 or assetHash.",
      400,
    );
  }
  const resolvedPath = resolve(baseDir, raw.filePath.trim());
  let realBase: string;
  try {
    realBase = realpathSync(baseDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new PageAuthorityError(
      "image_file_not_found",
      `Cannot resolve workspace directory "${baseDir}"${code ? ` (${code})` : ""}.`,
      400,
    );
  }
  let realFile: string;
  try {
    realFile = realpathSync(resolvedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new PageAuthorityError(
      "image_file_not_found",
      `Cannot read image file "${resolvedPath}"${code ? ` (${code})` : ""}.`,
      400,
    );
  }
  const rel = relative(realBase, realFile);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  ) {
    throw new PageAuthorityError(
      "image_path_outside_workspace",
      `Image filePath "${raw.filePath.trim()}" resolves outside the allowed workspace directory.`,
      403,
    );
  }
  let st;
  try {
    st = statSync(realFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new PageAuthorityError(
      "image_file_not_found",
      `Cannot read image file "${resolvedPath}"${code ? ` (${code})` : ""}.`,
      400,
    );
  }
  if (!st.isFile()) {
    throw new PageAuthorityError(
      "invalid_image_file",
      `Image filePath "${resolvedPath}" is not a regular file.`,
      400,
    );
  }
  if (st.size === 0) {
    throw new PageAuthorityError("empty_asset", `Image file "${resolvedPath}" is empty.`, 400);
  }
  if (st.size > maxAssetBytes) {
    throw new PageAuthorityError(
      "asset_too_large",
      `Image file "${resolvedPath}" (${st.size} bytes) exceeds maximum ${maxAssetBytes} bytes.`,
      413,
    );
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(realFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new PageAuthorityError(
      "image_file_unreadable",
      `Failed to read image file "${resolvedPath}"${code ? ` (${code})` : ""}.`,
      400,
    );
  }
  if (bytes.byteLength === 0) {
    throw new PageAuthorityError("empty_asset", `Image file "${resolvedPath}" is empty.`, 400);
  }
  if (bytes.byteLength > maxAssetBytes) {
    throw new PageAuthorityError(
      "asset_too_large",
      `Image file "${resolvedPath}" (${bytes.byteLength} bytes) exceeds maximum ${maxAssetBytes} bytes.`,
      413,
    );
  }
  const detectedMime = detectImageMimeType(bytes);
  if (!detectedMime) {
    throw new PageAuthorityError(
      "unsupported_media_type",
      `File "${resolvedPath}" is not a supported image (PNG, JPEG, WebP, GIF).`,
      415,
    );
  }
  if (raw.mimeType !== undefined && raw.mimeType !== detectedMime) {
    throw new PageAuthorityError(
      "unsupported_media_type",
      `Declared MIME type "${String(raw.mimeType)}" does not match detected image format "${detectedMime}" for "${resolvedPath}".`,
      415,
    );
  }

  const next: Record<string, unknown> = { ...raw };
  delete next.filePath;
  next.bytesBase64 = bytes.toString("base64");
  next.mimeType = detectedMime;
  return next as unknown as PageBlockInput;
}

function mapOpBlocks(
  ops: PageApplyOp[],
  transformBlock: (block: PageBlockInput) => PageBlockInput,
): PageApplyOp[] {
  return ops.map((op) => {
    if (!op || typeof op !== "object") return op;
    if (op.op === "propose_block") {
      let changed = false;
      let nextBlock = op.block;
      if (op.block) {
        const mapped = transformBlock(op.block);
        if (mapped !== op.block) {
          nextBlock = mapped;
          changed = true;
        }
      }
      let nextDraftBlocks = op.draftBlocks;
      if (Array.isArray(op.draftBlocks)) {
        const mappedList = op.draftBlocks.map((b) => transformBlock(b));
        if (mappedList.some((b, i) => b !== op.draftBlocks![i])) {
          nextDraftBlocks = mappedList;
          changed = true;
        }
      }
      return changed
        ? {
            ...op,
            ...(nextBlock !== undefined ? { block: nextBlock } : {}),
            ...(nextDraftBlocks !== undefined ? { draftBlocks: nextDraftBlocks } : {}),
          }
        : op;
    }
    if (op.op === "update_draft") {
      let changed = false;
      let nextBlocks = op.blocks;
      if (Array.isArray(op.blocks)) {
        const mappedList = op.blocks.map((b) => transformBlock(b));
        if (mappedList.some((b, i) => b !== op.blocks![i])) {
          nextBlocks = mappedList;
          changed = true;
        }
      }
      let nextAppend = op.appendBlock;
      if (op.appendBlock) {
        const mapped = transformBlock(op.appendBlock);
        if (mapped !== op.appendBlock) {
          nextAppend = mapped;
          changed = true;
        }
      }
      return changed
        ? {
            ...op,
            ...(nextBlocks !== undefined ? { blocks: nextBlocks } : {}),
            ...(nextAppend !== undefined ? { appendBlock: nextAppend } : {}),
          }
        : op;
    }
    return op;
  });
}

/**
 * Resolves local `filePath` references on image blocks inside `page_apply` ops into validated
 * `bytesBase64` + `mimeType` and strips `filePath` before forwarding to `PageAuthorityStore`.
 *
 * Only trusted local daemon/CLI paths invoke this helper; `PageAuthorityStore` always rejects `filePath`.
 */
export function resolveLocalImagePathsInPageApplyOps(
  ops: PageApplyOp[],
  baseDir: string,
  maxAssetBytes = DEFAULT_MAX_ASSET_BYTES,
): PageApplyOp[] {
  if (!Array.isArray(ops) || ops.length === 0) return ops;
  return mapOpBlocks(ops, (block) => resolveImageBlockLocalFile(block, baseDir, maxAssetBytes));
}

/**
 * Resolves relative `filePath` values on image blocks against `baseDir` (e.g. CLI `process.cwd()`)
 * without reading file bytes, so the local daemon RPC handler resolves the exact caller-relative file.
 */
export function resolveRelativeImagePathsInPageApplyOps(
  ops: PageApplyOp[],
  baseDir: string,
): PageApplyOp[] {
  if (!Array.isArray(ops) || ops.length === 0) return ops;
  return mapOpBlocks(ops, (block) => {
    if (!block || typeof block !== "object" || block.type !== "image") return block;
    const raw = block as unknown as Record<string, unknown>;
    if (typeof raw.filePath !== "string" || !raw.filePath.trim()) return block;
    const abs = resolve(baseDir, raw.filePath.trim());
    if (abs === raw.filePath) return block;
    return { ...raw, filePath: abs } as unknown as PageBlockInput;
  });
}
