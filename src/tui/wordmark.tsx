import { T } from "./tokens.js";

/**
 * Smallest faithful Expect2 / ide2 retrofuture pixel-art wordmark for `hq2`
 * with a true 45° 4-colour diagonal staircase trail (`#6dffa6`, `#ffe45c`, `#ff5d4d`, `#3d6bff`).
 *
 * Rendered in terminal / OpenTUI using Unicode half-blocks (`▀`, `▄`, `█`) at 2 vertical pixels per row:
 * 19 cols × 6 rows (11 active pixel rows + 1px bottom cushion).
 */
const PIXEL_LETTERS: Record<string, readonly [number, readonly string[]]> = {
  h: [0, ["#...", "#...", "###.", "#..#", "#..#", "#..#"]],
  q: [2, [".###", "#..#", "#..#", ".###", "...#", "...#"]],
  "2": [1, ["###", "..#", "###", "#..", "###"]],
};

export const WORDMARK_BLOCK_AT = 10;
export const WORDMARK_BLOCK_W = 5;
export const WORDMARK_BLOCK_H = 7;
export const WORDMARK_LOGO_W = WORDMARK_BLOCK_AT + WORDMARK_BLOCK_W; // 15 cols
export const WORDMARK_LOGO_H = 8; // h (0..5), q (2..7), block (0..6)

/** Brand trail palette (nearest echo first), matching expect2 & ide2. */
export const WORDMARK_TRAIL = ["#6dffa6", "#ffe45c", "#ff5d4d", "#3d6bff"] as const;

export const WORDMARK_ROWS_WITH_TRAIL = Math.ceil((WORDMARK_BLOCK_H + WORDMARK_TRAIL.length) / 2); // 6 rows (11 px)
export const WORDMARK_ROWS_PLAIN = Math.ceil(WORDMARK_LOGO_H / 2); // 4 rows (8 px)

export interface WordmarkRun {
  text: string;
  fg?: string;
  bg?: string;
}

function buildPixelGrid(trail: boolean, ground: string, ink: string): string[][] {
  const trailLen = trail ? WORDMARK_TRAIL.length : 0;
  const width = WORDMARK_LOGO_W + trailLen; // 19 cols with trail
  const maxY = Math.max(WORDMARK_LOGO_H, WORDMARK_BLOCK_H + trailLen);
  const pixelRows = Math.ceil(maxY / 2) * 2; // 12 pixels = 6 rows with trail
  const grid: string[][] = Array.from({ length: pixelRows }, () =>
    Array<string>(width).fill(ground),
  );

  const fillRect = (x: number, y: number, w: number, h: number, color: string) => {
    for (let r = y; r < y + h; r++) {
      if (r < 0 || r >= pixelRows) continue;
      for (let c = x; c < x + w; c++) {
        if (c < 0 || c >= width) continue;
        grid[r]![c] = color;
      }
    }
  };

  // 1. Draw the 4 true 45° diagonal trail echoes behind the cursor-`2` block (farthest first)
  if (trail) {
    for (let e = WORDMARK_TRAIL.length; e >= 1; e--) {
      fillRect(
        WORDMARK_BLOCK_AT + e,
        e,
        WORDMARK_BLOCK_W,
        WORDMARK_BLOCK_H,
        WORDMARK_TRAIL[e - 1]!,
      );
    }
  }

  // 2. Paint the cursor-`2` block in ink and knock out `2` in ground color
  fillRect(WORDMARK_BLOCK_AT, 0, WORDMARK_BLOCK_W, WORDMARK_BLOCK_H, ink);
  const [twoTop, twoRows] = PIXEL_LETTERS["2"]!;
  twoRows.forEach((line, r) => {
    [...line].forEach((ch, c) => {
      if (ch === "#") {
        grid[twoTop + r]![WORDMARK_BLOCK_AT + 1 + c] = ground;
      }
    });
  });

  // 3. Draw lowercase `h` and `q` in ink (sharing row 5 baseline with `2`)
  let colOffset = 0;
  for (const ch of ["h", "q"] as const) {
    const [top, rows] = PIXEL_LETTERS[ch]!;
    rows.forEach((line, r) => {
      [...line].forEach((px, c) => {
        if (px === "#") {
          grid[top + r]![colOffset + c] = ink;
        }
      });
    });
    colOffset += (rows[0]?.length ?? 4) + 1;
  }

  return grid;
}

/**
 * Resolves the 2-pixels-per-row pixel grid into merged styled text runs using `▀`, `▄`, `█`, and ` `.
 */
export function buildHq2WordmarkRuns(options?: {
  trail?: boolean;
  ground?: string;
  ink?: string;
}): WordmarkRun[][] {
  const trail = options?.trail ?? true;
  const ground = options?.ground ?? T.pane;
  const ink = options?.ink ?? T.ink;
  const grid = buildPixelGrid(trail, ground, ink);
  const cellRows = Math.ceil(grid.length / 2);
  const width = grid[0]?.length ?? 0;

  const out: WordmarkRun[][] = [];
  for (let row = 0; row < cellRows; row++) {
    const topRow = grid[row * 2]!;
    const botRow = grid[row * 2 + 1] ?? Array<string>(width).fill(ground);
    const runs: WordmarkRun[] = [];

    for (let col = 0; col < width; col++) {
      const top = topRow[col]!;
      const bot = botRow[col]!;
      let ch: string;
      let fg: string | undefined;
      let bg: string | undefined;

      if (top === bot) {
        if (top === ground) {
          ch = " ";
          bg = ground;
        } else {
          ch = "█";
          fg = top;
          bg = ground;
        }
      } else if (top === ground) {
        ch = "▄";
        fg = bot;
        bg = ground;
      } else if (bot === ground) {
        ch = "▀";
        fg = top;
        bg = ground;
      } else {
        ch = "▀";
        fg = top;
        bg = bot;
      }

      const prev = runs[runs.length - 1];
      if (prev && prev.fg === fg && prev.bg === bg) {
        prev.text += ch;
      } else {
        runs.push({ text: ch, fg, bg });
      }
    }
    out.push(runs);
  }

  return out;
}

export interface Hq2WordmarkProps {
  trail?: boolean;
  ground?: string;
  ink?: string;
}

/**
 * Compact 6-row half-block pixel-art `hq2` wordmark with true 4-colour diagonal trail.
 */
export function Hq2Wordmark(props: Hq2WordmarkProps) {
  const trail = props.trail ?? true;
  const ground = props.ground ?? T.pane;
  const ink = props.ink ?? T.ink;
  const rows = buildHq2WordmarkRuns({ trail, ground, ink });
  const width = WORDMARK_LOGO_W + (trail ? WORDMARK_TRAIL.length : 0);

  return (
    <box flexDirection="column" width={width} height={rows.length} backgroundColor={ground}>
      {rows.map((runs, rowIdx) => (
        <text key={rowIdx} wrapMode="none" height={1} bg={ground}>
          {runs.map((run, runIdx) => (
            <span key={runIdx} fg={run.fg ?? ink} bg={run.bg ?? ground}>
              {run.text}
            </span>
          ))}
        </text>
      ))}
    </box>
  );
}

/**
 * Compact 1-row retrofuture `hq2` badge for short terminals (< 26 rows):
 * crisp `hq` + inverted cursor-`2` block + 4-colour trail bars.
 */
export function Hq2CompactBadge(props: { ground?: string }) {
  const ground = props.ground ?? T.pane;
  return (
    <text wrapMode="none" height={1} bg={ground}>
      <span fg={T.ink} bg={ground}>
        <b>hq</b>
      </span>
      <span fg={T.paper} bg={T.ink}>
        <b>2</b>
      </span>
      {WORDMARK_TRAIL.map((color, idx) => (
        <span key={idx} fg={color} bg={ground}>
          ▌
        </span>
      ))}
    </text>
  );
}
