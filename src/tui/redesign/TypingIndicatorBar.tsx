import { memo, useEffect, useState } from "react";
import { formatTypingIndicator } from "../BoardView.js";
import { truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";

export interface TypingIndicatorBarProps {
  names: readonly string[];
  width: number;
  ground: string;
  reducedMotion?: boolean;
}

/**
 * Isolated leaf typing-indicator strip (`⠋ fable is typing…`).
 * Owns its own 110ms spinner clock ONLY while at least one agent is actively
 * typing and reduced motion is off, so the parent workspace, streams, and
 * PromptBox never re-render on animation ticks.
 */
export const TypingIndicatorBar = memo(function TypingIndicatorBar({
  names,
  width,
  ground,
  reducedMotion = false,
}: TypingIndicatorBarProps) {
  const active = names.length > 0;
  const [spinnerFrame, setSpinnerFrame] = useState(0);

  useEffect(() => {
    if (!active || reducedMotion) {
      setSpinnerFrame(0);
      return;
    }
    const timer = setInterval(() => {
      setSpinnerFrame((prev) => (prev + 1) % 10);
    }, 110);
    return () => clearInterval(timer);
  }, [active, reducedMotion]);

  if (!active) return null;

  const formatted = formatTypingIndicator([...names], spinnerFrame);
  if (!formatted) return null;
  const display = reducedMotion ? formatted.replace(/^\S+/, "●") : formatted;
  const innerW = Math.max(8, width - 4);

  return (
    <box
      height={1}
      flexShrink={0}
      width={width}
      paddingLeft={2}
      paddingRight={2}
      backgroundColor={ground}
    >
      <text fg={T.working} wrapMode="none">
        {truncateToWidth(display, innerW)}
      </text>
    </box>
  );
});
