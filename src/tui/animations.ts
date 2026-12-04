import { statusGlyph, T } from "./tokens.js";

export interface MotionSpan {
  text: string;
  fg: string;
  bold?: boolean;
}

export const BRAILLE_SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const SPARKLE_SPINNER = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"] as const;

let reducedMotion = false;

/**
 * Globally toggles reduced motion (client-local `reducedMotion` pref / `HQ2_REDUCED_MOTION=1`).
 * When on, spinners return a static glyph, shimmer returns unhighlighted text and pulse bars freeze.
 */
export function setReducedMotion(on: boolean): void {
  reducedMotion = on;
}

export function isReducedMotion(): boolean {
  return reducedMotion;
}

export function brailleSpinner(frame: number): string {
  if (reducedMotion) return "●";
  const idx = ((frame % BRAILLE_SPINNER.length) + BRAILLE_SPINNER.length) % BRAILLE_SPINNER.length;
  return BRAILLE_SPINNER[idx]!;
}

export function sparkleSpinner(frame: number): string {
  if (reducedMotion) return "✻";
  const idx = ((frame % SPARKLE_SPINNER.length) + SPARKLE_SPINNER.length) % SPARKLE_SPINNER.length;
  return SPARKLE_SPINNER[idx]!;
}

export function blinkingCursor(frame: number): string {
  if (reducedMotion) return "▍";
  return frame % 6 < 4 ? "▍" : " ";
}

/**
 * Returns an animated status glyph for active (`working`) sessions while keeping
 * idle/waiting/stopped/crashed glyphs identical to `statusGlyph()`.
 */
export function animatedStatusGlyph(
  status: string,
  frame?: number,
): { glyph: string; color: string; label: string } {
  if (status === "working" && frame !== undefined) {
    return { glyph: brailleSpinner(frame), color: T.working, label: "working" };
  }
  return statusGlyph(status);
}

/**
 * Builds a compact ping-pong indeterminate progress bar (`───━━━──────`) for pure-black surfaces.
 */
export function buildPulseBarSpans(
  frame: number,
  width = 12,
  activeColor: string = T.working,
  trackColor: string = T.border,
): MotionSpan[] {
  if (reducedMotion) frame = 0;
  const safeW = Math.max(6, width);
  const pulseW = Math.max(2, Math.min(4, Math.floor(safeW / 3)));
  const travel = Math.max(1, safeW - pulseW);
  const cycle = travel * 2;
  const step = ((frame % cycle) + cycle) % cycle;
  const pos = step <= travel ? step : cycle - step;

  const leftLen = pos;
  const rightLen = Math.max(0, safeW - pos - pulseW);
  const spans: MotionSpan[] = [];
  if (leftLen > 0) spans.push({ text: "─".repeat(leftLen), fg: trackColor });
  spans.push({ text: "━".repeat(pulseW), fg: activeColor, bold: true });
  if (rightLen > 0) spans.push({ text: "─".repeat(rightLen), fg: trackColor });
  return spans;
}

const BRAND_TRAIL_STOPS = [T.working, T.warn, T.danger, T.cobalt] as const;

/**
 * Signature `hq2` 4-color trail pulse bar sweeping mint → gold → coral → cobalt
 * across a quiet pitch-black track (reverses order on the bounce-back).
 */
export function buildTrailPulseBarSpans(
  frame: number,
  width = 12,
  trackColor: string = T.border,
): MotionSpan[] {
  if (reducedMotion) frame = 0;
  const safeW = Math.max(6, width);
  const pulseW = Math.min(BRAND_TRAIL_STOPS.length, Math.max(2, Math.floor(safeW / 3)));
  const travel = Math.max(1, safeW - pulseW);
  const cycle = travel * 2;
  const step = ((frame % cycle) + cycle) % cycle;
  const forward = step <= travel;
  const pos = forward ? step : cycle - step;

  const leftLen = pos;
  const rightLen = Math.max(0, safeW - pos - pulseW);
  const spans: MotionSpan[] = [];
  if (leftLen > 0) spans.push({ text: "─".repeat(leftLen), fg: trackColor });
  const stops = BRAND_TRAIL_STOPS.slice(0, pulseW);
  const ordered = forward ? [...stops].reverse() : stops;
  for (const color of ordered) {
    spans.push({ text: "━", fg: color, bold: true });
  }
  if (rightLen > 0) spans.push({ text: "─".repeat(rightLen), fg: trackColor });
  return spans;
}

/**
 * Builds a subtle Claude-Code-style light sweep across an active status label.
 */
export function buildShimmerSpans(
  text: string,
  frame: number,
  baseFg: string = T.dim,
  highlightFg: string = T.ink,
): MotionSpan[] {
  if (!text) return [];
  if (reducedMotion) return [{ text, fg: baseFg }];
  const bandWidth = 4;
  const totalCycle = text.length + bandWidth * 3;
  const pos = ((frame % totalCycle) + totalCycle) % totalCycle - bandWidth;
  const start = Math.max(0, pos);
  const end = Math.min(text.length, pos + bandWidth);

  if (end <= start) {
    return [{ text, fg: baseFg }];
  }
  const spans: MotionSpan[] = [];
  if (start > 0) spans.push({ text: text.slice(0, start), fg: baseFg });
  spans.push({ text: text.slice(start, end), fg: highlightFg, bold: true });
  if (end < text.length) spans.push({ text: text.slice(end), fg: baseFg });
  return spans;
}
