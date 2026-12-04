import type { ReactNode } from "react";
import { T } from "../tokens.js";
import { toneColor } from "./ModePill.js";

type Dim = number | "auto" | `${number}%`;

export interface ComposerFrameProps {
  /** Shown in the top border, e.g. `Message Miles`. */
  title: string;
  /** Shown in the bottom border, e.g. `3 lines`. */
  bottomTitle?: string;
  /** Focused → `T.focus` border, otherwise `T.border`. */
  focused?: boolean;
  width?: Dim;
  /** Total height including the two border rows. Defaults to content height. */
  height?: Dim;
  flexGrow?: number;
  /** The textarea / input row(s). No hint row belongs inside the frame. */
  children?: ReactNode;
}

/** Rounded composer box with its label in the top border. */
export function ComposerFrame({ title, bottomTitle, focused = false, width, height, flexGrow, children }: ComposerFrameProps) {
  const color = focused ? T.focus : T.border;
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={color}
      title={` ${title} `}
      titleColor={focused ? T.ink : T.dim}
      titleAlignment="left"
      bottomTitle={bottomTitle ? ` ${bottomTitle} ` : undefined}
      bottomTitleAlignment="right"
      backgroundColor={T.paper}
      paddingLeft={1}
      paddingRight={1}
      width={width}
      height={height}
      flexGrow={flexGrow}
      flexShrink={0}
      flexDirection="column"
    >
      {children}
    </box>
  );
}

export type CardTone = "warn" | "danger" | "info" | "neutral";

export interface CardProps {
  title: string;
  tone?: CardTone;
  bottomTitle?: string;
  width?: Dim;
  height?: Dim;
  flexGrow?: number;
  children?: ReactNode;
}

/** Rounded, titled card for permission / notification / quota prompts. Border + title take the tone. */
export function Card({ title, tone = "neutral", bottomTitle, width, height, flexGrow, children }: CardProps) {
  const color = tone === "neutral" ? T.borderStrong : toneColor(tone);
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={color}
      title={` ${title} `}
      titleColor={tone === "neutral" ? T.ink : color}
      titleAlignment="left"
      bottomTitle={bottomTitle ? ` ${bottomTitle} ` : undefined}
      bottomTitleAlignment="right"
      backgroundColor={T.elevated}
      paddingLeft={1}
      paddingRight={1}
      width={width}
      height={height}
      flexGrow={flexGrow}
      flexShrink={0}
      flexDirection="column"
    >
      {children}
    </box>
  );
}
