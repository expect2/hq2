import { spawnSync } from "node:child_process";
import type { PasteEvent } from "@opentui/core";
import type { BoardThread, ConversationItem } from "../shared/protocol.js";

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export function sanitizePastedText(
  raw: string,
  options?: { singleLine?: boolean; stripChannelChars?: boolean },
): string {
  // Normalize CRLF / CR -> LF, strip control chars except \n and \t
  let text = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

  if (options?.stripChannelChars) {
    return text.replace(/[\s#]+/g, "");
  }
  if (options?.singleLine) {
    text = text.replace(/\s+/g, " ").trim();
  }
  return text;
}

export function decodePasteEventText(
  event: PasteEvent,
  options?: { singleLine?: boolean; stripChannelChars?: boolean },
): string {
  const bytes = event?.bytes;
  if (!bytes || bytes.length === 0) return "";
  const decoded = utf8Decoder.decode(bytes);
  return sanitizePastedText(decoded, options);
}

/**
 * Copies text to the OS clipboard AND (when available) emits an OSC 52 sequence
 * so copy works both locally on macOS/Linux/WSL2 and inside remote SSH terminals.
 */
export function writeSystemClipboard(
  text: string,
  osc52Copy?: (text: string) => boolean,
): boolean {
  let oscOk = false;
  if (osc52Copy) {
    try {
      oscOk = Boolean(osc52Copy(text));
    } catch {
      oscOk = false;
    }
  }

  const commands: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "win32"
        ? [["clip", []]]
        : [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]],
            ["clip.exe", []],
          ];

  for (const [bin, args] of commands) {
    try {
      const res = spawnSync(bin, args, {
        input: text,
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["pipe", "ignore", "ignore"],
      });
      if (!res.error && res.status === 0) {
        return true;
      }
    } catch {
      // try next tool
    }
  }

  return oscOk;
}

/**
 * Reads plain text from the OS clipboard (used for Ctrl+V fallback when a terminal
 * does not emit bracketed paste sequences).
 */
export function readSystemClipboard(): string | null {
  const commands: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["pbpaste", []]]
      : process.platform === "win32"
        ? [["powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard"]]]
        : [
            ["wl-paste", ["--no-newline"]],
            ["xclip", ["-selection", "clipboard", "-o"]],
            ["xsel", ["--clipboard", "--output"]],
            ["powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard"]],
          ];

  for (const [bin, args] of commands) {
    try {
      const res = spawnSync(bin, args, {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (!res.error && res.status === 0 && typeof res.stdout === "string") {
        return res.stdout;
      }
    } catch {
      // try next tool
    }
  }

  return null;
}

/**
 * Extracts clean, border-free text from structured ConversationItems for clipboard copy.
 * - `"latest"`: returns the most recent non-empty assistant response (or falls back to last error/user message).
 * - `"full"`: formats all user prompts, assistant responses, errors, and tool summaries cleanly.
 */
export function formatTranscriptForCopy(
  items: ConversationItem[],
  mode: "latest" | "full" = "latest",
): string | null {
  if (items.length === 0) return null;

  if (mode === "latest") {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      if (it.kind === "assistant" && it.text.trim()) {
        return it.text.trim();
      }
    }
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      if ((it.kind === "error" || it.kind === "user" || it.kind === "notice") && it.text.trim()) {
        return it.text.trim();
      }
    }
    return null;
  }

  const blocks: string[] = [];
  for (const it of items) {
    if (it.kind === "user" && it.text.trim()) {
      blocks.push(`> ${it.text.trim()}`);
    } else if (it.kind === "assistant" && it.text.trim()) {
      blocks.push(it.text.trim());
    } else if (it.kind === "error" && it.text.trim()) {
      blocks.push(`[error] ${it.text.trim()}`);
    } else if (it.kind === "tool") {
      const head = it.target ? `${it.name}(${it.target})` : it.name;
      if (it.diff && it.diff.lines.length > 0) {
        const diffBody = it.diff.lines
          .map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "} ${l.text}`)
          .join("\n");
        blocks.push(`[tool] ${head}\n${diffBody}`);
      } else if (it.outputLines.length > 0) {
        blocks.push(`[tool] ${head}\n${it.outputLines.join("\n")}`);
      } else {
        blocks.push(`[tool] ${head}`);
      }
    }
  }
  const joined = blocks.join("\n\n").trim();
  return joined || null;
}

/**
 * Formats a Vercel Board thread (root + replies) into clean, border-free Markdown text.
 */
export function formatBoardThreadForCopy(thread: BoardThread): string {
  const fmtAuthor = (by?: { profile?: string; handle?: string; name?: string }) =>
    by?.profile ? `@${by.profile}` : by?.handle ? `@${by.handle}` : by?.name ?? "unknown";

  const sections: string[] = [
    `#${thread.root.channel} — ${fmtAuthor(thread.root.by)}`,
    thread.root.text.trim(),
  ];

  for (const rep of thread.replies) {
    sections.push(`---\n${fmtAuthor(rep.by)}:\n${rep.text.trim()}`);
  }

  return sections.join("\n\n").trim();
}
