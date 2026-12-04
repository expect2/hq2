import { memo } from "react";
import { brailleSpinner } from "../animations.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { fitKeyHints, type KeyHint, KeyHints, keyHintsWidth } from "../ui/KeyHints.js";
import { ModePill } from "../ui/ModePill.js";
import {
  buildFooterHints,
  footerGlobalHints,
  type FooterHintContext,
  footerMode,
} from "./hints.js";

/** Props for the single global footer hint strip. */
export interface AppFooterProps {
  /** Terminal width (layout budget). */
  columns: number;
  /** Plain context describing what currently owns the keyboard (see `buildFooterHints`). */
  context: FooterHintContext;
  /** Agent label while waiting for its turn to finish before opening tmux (special state). */
  pendingAttachLabel: string | null;
  /** Destination label (`team x` / `Standalone`) while moving an agent (special state). */
  moveTargetLabel: string | null;
  /** Shared animation clock frame. */
  spinnerFrame: number;
}

const PAD = 1;
const GAP = 2;

/** Pure footer layout: pill label, optional status text, fitted contextual hints, global pair. */
export function layoutFooter(props: Omit<AppFooterProps, "spinnerFrame"> & { spinnerFrame?: number }): {
  pill: string;
  status: string | null;
  hints: KeyHint[];
  global: KeyHint[];
} {
  const { columns, context, pendingAttachLabel, moveTargetLabel } = props;
  const mode = footerMode(context);
  const pill = context.moveMode && mode !== "DIALOG" ? "MOVE" : mode;
  const global = footerGlobalHints(mode);
  const inner = Math.max(0, columns - 2 * PAD);
  const pillW = displayWidth(pill) + 2;
  const globalW = keyHintsWidth(global);
  let budget = Math.max(0, inner - pillW - 1 - GAP - globalW);

  let status: string | null = null;
  let hints: KeyHint[];
  if (mode === "DIALOG") {
    // An overlay owns the keyboard: quiet footer (the dialog draws its own hints).
    hints = [];
  } else if (pendingAttachLabel && !context.moveMode) {
    hints = [{ key: "esc", label: "cancel", priority: 9 }];
    const statusBudget = Math.max(0, budget - keyHintsWidth(hints) - GAP);
    status = truncateToWidth(
      `${brailleSpinner(props.spinnerFrame ?? 0)} waiting for “${pendingAttachLabel}” to finish its turn before tmux`,
      statusBudget,
    );
    budget = Math.max(0, budget - displayWidth(status) - GAP);
  } else {
    hints = buildFooterHints(context);
    if (context.moveMode && moveTargetLabel) {
      const raw = `to ${moveTargetLabel}`;
      // The summary only shows when at least the top hints still fit beside it.
      const minHints = keyHintsWidth(fitKeyHints(hints, Math.floor(budget / 2)));
      const room = budget - minHints - GAP;
      if (room >= 6) {
        status = truncateToWidth(raw, Math.min(room, 32));
        budget = Math.max(0, budget - displayWidth(status) - GAP);
      }
    }
  }
  return { pill, status, hints: fitKeyHints(hints, budget), global };
}

/** Bottom footer: mode pill · contextual key hints (or a special state) · `^O commands  ? help`. */
export const AppFooter = memo(function AppFooter(props: AppFooterProps) {
  const { columns, context } = props;
  const layout = layoutFooter(props);
  const mode = footerMode(context);
  const pillTone = mode === "DIALOG" ? "neutral" : context.moveMode ? "focus" : mode === "TYPING" ? "focus" : "neutral";
  const hintsW = keyHintsWidth(layout.hints);
  const globalW = keyHintsWidth(layout.global);
  const pillW = displayWidth(layout.pill) + 2;
  return (
    <box flexDirection="row" backgroundColor={T.pane} paddingLeft={PAD} paddingRight={PAD} height={1}>
      <box width={pillW} height={1} flexShrink={0}>
        <ModePill label={layout.pill} tone={pillTone} />
      </box>
      <box width={1} height={1} flexShrink={0} />
      {layout.status ? (
        <box flexDirection="row" height={1} flexShrink={0}>
          <text wrapMode="none" height={1} width={displayWidth(layout.status)}>
            {props.pendingAttachLabel && !context.moveMode && mode !== "DIALOG" ? (
              <>
                <span fg={T.working}>{layout.status.slice(0, 1)}</span>
                <span fg={T.ink}>{layout.status.slice(1)}</span>
              </>
            ) : (
              <span fg={T.muted}>{layout.status}</span>
            )}
          </text>
          <box width={GAP} height={1} />
        </box>
      ) : null}
      <box width={hintsW} height={1} flexShrink={0}>
        <KeyHints hints={layout.hints} width={hintsW} />
      </box>
      <box flexGrow={1} height={1} />
      <box width={Math.min(globalW, Math.max(0, columns - 2 * PAD))} height={1} flexShrink={0}>
        <KeyHints hints={layout.global} width={globalW} />
      </box>
    </box>
  );
});
