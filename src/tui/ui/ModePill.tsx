import { T } from "../tokens.js";

export type Tone = "focus" | "working" | "warn" | "danger" | "neutral";

/** Resolves a semantic tone to the live token colour. */
export function toneColor(tone: Tone | "info" = "neutral"): string {
  switch (tone) {
    case "focus":
    case "info":
      return T.focus;
    case "working":
      return T.working;
    case "warn":
      return T.warn;
    case "danger":
      return T.danger;
    default:
      return T.dim;
  }
}

export interface ModePillProps {
  /** Mode name, rendered upper-case with one space of padding (` TYPING `). */
  label: string;
  tone?: Tone;
}

/** Inverse mode pill (` TYPING `, ` READER `, ` KEYS `): paper text on a tone background. */
export function ModePill({ label, tone = "focus" }: ModePillProps) {
  return (
    <text wrapMode="none" height={1}>
      <span fg={T.paper} bg={toneColor(tone)}>
        <b>{` ${label.toUpperCase()} `}</b>
      </span>
    </text>
  );
}
