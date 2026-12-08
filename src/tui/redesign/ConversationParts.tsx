import type { BorderCharacters } from "@opentui/core";
import { memo } from "react";
import { T } from "../tokens.js";
import { displayWidth } from "../text-wrap.js";

/** Left-edge neutral bar `▌` for your own message turns (A30). */
export const YOUR_BAND_BORDER: BorderCharacters = {
  topLeft: "▌",
  topRight: " ",
  bottomLeft: "▌",
  bottomRight: " ",
  horizontal: " ",
  vertical: "▌",
  topT: " ",
  bottomT: " ",
  leftT: "▌",
  rightT: " ",
  cross: " ",
};

/** Left-edge focus bar `▎` for selected message rows (drawn over your band when selected). */
export const SELECTED_BAR_BORDER: BorderCharacters = {
  topLeft: "▎",
  topRight: " ",
  bottomLeft: "▎",
  bottomRight: " ",
  horizontal: " ",
  vertical: "▎",
  topT: " ",
  bottomT: " ",
  leftT: "▎",
  rightT: " ",
  cross: " ",
};

/** Neutral raised band surface for your turns: `T.pane` on pure-black ground, `T.elevated` if already on `T.pane`. */
export function yourBandBackground(ground: string): string {
  return ground === T.pane ? T.elevated : T.pane;
}

/**
 * Centered calendar day divider (`── Today ──`, `── Yesterday ──`, `── Mon 7 Dec ──`)
 * on pure-black ground using `T.border` rules and `T.muted` text.
 * Intentionally carries no `tmsg-` / `post-` / `tp-row-` id so scroll anchor tracking skips it.
 */
export const DayBreakDivider = memo(function DayBreakDivider(props: {
  label: string;
  width: number;
  ground?: string;
  marginTop?: number;
  marginBottom?: number;
}) {
  const { label, width, ground = T.paper, marginTop = 0, marginBottom = 0 } = props;
  if (!label) return null;
  const full = `── ${label} ──`;
  const pad = Math.max(0, Math.floor((width - displayWidth(full)) / 2));
  return (
    <box
      height={1}
      width={Math.max(10, width)}
      marginTop={marginTop}
      marginBottom={marginBottom}
      backgroundColor={ground}
    >
      <text wrapMode="none">
        {" ".repeat(pad)}
        <span fg={T.border}>──</span>
        <span fg={T.muted}>{` ${label} `}</span>
        <span fg={T.border}>──</span>
      </text>
    </box>
  );
});
