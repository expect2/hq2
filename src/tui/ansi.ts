import { T } from "./tokens.js";

export interface AnsiRun {
  text: string;
  fg?: string;
  bold?: boolean;
  dim?: boolean;
}

const ANSI_16_FG: Record<number, string> = {
  30: "#52525c",
  31: "#f87171",
  32: "#4ade80",
  33: "#facc15",
  34: "#60a5fa",
  35: "#c084fc",
  36: "#22d3ee",
  37: "#d4d4d8",
  90: "#71717a",
  91: "#fca5a5",
  92: "#86efac",
  93: "#fde047",
  94: "#93c5fd",
  95: "#d8b4fe",
  96: "#67e8f9",
  97: "#ededf0",
};

/**
 * Parses `tmux capture-pane -e -p` ANSI escape sequences into structured styled lines
 * suitable for rendering inside OpenTUI `<text>` / `<span>` primitives.
 */
export function parseAnsiLines(raw: string, maxLines = 60): AnsiRun[][] {
  // Strip non-SGR CSI and OSC sequences cleanly
  const cleaned = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, "")
    .replace(/\r/g, "");

  const lines = cleaned.split("\n");
  // Trim trailing empty capture rows while keeping visible content
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }
  const sliced = lines.slice(-maxLines);

  let fg: string | undefined;
  let bold = false;
  let dim = false;

  return sliced.map((line) => {
    const runs: AnsiRun[] = [];
    const sgrRe = /\x1b\[([0-9;]*)m/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = sgrRe.exec(line)) !== null) {
      if (match.index > lastIndex) {
        runs.push({
          text: line.slice(lastIndex, match.index),
          fg,
          bold,
          dim,
        });
      }

      const codes = (match[1] || "0").split(";").map((n) => Number.parseInt(n || "0", 10));
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i]!;
        if (c === 0) {
          fg = undefined;
          bold = false;
          dim = false;
        } else if (c === 1) {
          bold = true;
        } else if (c === 2) {
          dim = true;
        } else if (c === 22) {
          bold = false;
          dim = false;
        } else if (c === 39) {
          fg = undefined;
        } else if (c in ANSI_16_FG) {
          fg = ANSI_16_FG[c];
        } else if (c === 38 && codes[i + 1] === 2 && i + 4 < codes.length) {
          const r = clampByte(codes[i + 2]!);
          const g = clampByte(codes[i + 3]!);
          const b = clampByte(codes[i + 4]!);
          fg = `#${toHex(r)}${toHex(g)}${toHex(b)}`;
          i += 4;
        } else if (c === 38 && codes[i + 1] === 5 && i + 2 < codes.length) {
          fg = ansi256ToHex(codes[i + 2]!);
          i += 2;
        }
      }

      lastIndex = sgrRe.lastIndex;
    }

    if (lastIndex < line.length) {
      runs.push({
        text: line.slice(lastIndex),
        fg,
        bold,
        dim,
      });
    }

    if (runs.length === 0) {
      runs.push({ text: " ", fg: T.muted });
    }
    return runs;
  });
}

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex(n: number): string {
  return n.toString(16).padStart(2, "0");
}

function ansi256ToHex(code: number): string {
  if (code < 16) {
    const base = code < 8 ? 30 + code : 90 + (code - 8);
    return ANSI_16_FG[base] ?? T.ink;
  }
  if (code >= 232) {
    const gray = clampByte(8 + (code - 232) * 10);
    return `#${toHex(gray)}${toHex(gray)}${toHex(gray)}`;
  }
  const idx = code - 16;
  const r = Math.floor(idx / 36);
  const g = Math.floor((idx % 36) / 6);
  const b = idx % 6;
  const map = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  return `#${toHex(map(r))}${toHex(map(g))}${toHex(map(b))}`;
}
