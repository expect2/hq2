import { useKeyboard } from "@opentui/react";
import type { ReactNode } from "react";
import { T } from "../tokens.js";
import { type KeyHint, KeyHints } from "./KeyHints.js";
import { toneColor, type Tone } from "./ModePill.js";

export interface ModalOverlayProps {
  /** Dialog title, rendered in the top-left border. */
  title: string;
  /** Dialog width in columns (clamped to the overlay by layout). */
  width: number;
  /** Dialog height in rows including borders. Defaults to content height. */
  height?: number;
  /** Optional hint rendered in the bottom border (default `esc close`; pass `""` to hide). */
  closeHint?: string;
  /** Optional two-tone hint row rendered inside the dialog, below the content. */
  footerHints?: KeyHint[];
  /** Border colour tone. Defaults to a neutral strong border. */
  tone?: Tone;
  children?: ReactNode;
}

export interface BackdropProps {
  /** Stacking order (default 100, same as `ModalOverlay`). */
  zIndex?: number;
  children?: ReactNode;
}

/**
 * How far content BEHIND an open overlay recedes, as OpenTUI container `opacity` values (the host
 * wraps its content in `<box opacity={…}>` while any overlay is open). `opacity` blends BOTH the
 * foreground and background colours of every cell toward the ground beneath, so text, borders and
 * selection bars all dim together and wide glyphs stay intact — unlike a translucent fill on top,
 * which only tinted backgrounds, left text at full brightness and blanked wide glyphs.
 *
 * Derived from the theme's `backdrop` alpha (`#000000b0` → content ≈ 0.31) so themes keep control.
 * `chrome` (app header / footer rows) stays brighter so the operator can still orient.
 */
export function overlayDimOpacity(backdrop: string = T.backdrop): { content: number; chrome: number } {
  const hex = backdrop.replace(/^#/, "");
  const alpha = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 0.7;
  const content = Math.max(0.2, Math.min(0.6, 1 - (Number.isFinite(alpha) ? alpha : 0.7)));
  return { content, chrome: Math.min(1, content + 0.3) };
}

/**
 * Frameless overlay layer: an absolutely-positioned layer covering its parent with the children
 * centred. It paints NO fill of its own — the host dims the content behind it (see
 * {@link overlayDimOpacity}). Use it when the child draws its own frame (e.g. the
 * `src/tui/modals/*` dialogs). Render it as the LAST child of the container it should cover.
 */
export function Backdrop({ zIndex = 100, children }: BackdropProps) {
  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      zIndex={zIndex}
      justifyContent="center"
      alignItems="center"
    >
      {children}
    </box>
  );
}

/**
 * Full-screen overlay layer over whatever is already rendered (content behind stays visible — a true
 * overlay — and is dimmed by the host, see {@link overlayDimOpacity}) plus a centred rounded dialog.
 * Render it as the LAST child of the container it should cover.
 */
export function ModalOverlay({ title, width, height, closeHint = "esc close", footerHints, tone, children }: ModalOverlayProps) {
  const border = tone && tone !== "neutral" ? toneColor(tone) : T.borderStrong;
  const innerW = Math.max(1, width - 4);
  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      zIndex={100}
      justifyContent="center"
      alignItems="center"
    >
      <box
        border
        borderStyle="rounded"
        borderColor={border}
        title={` ${title} `}
        titleColor={T.ink}
        titleAlignment="left"
        bottomTitle={closeHint ? ` ${closeHint} ` : undefined}
        bottomTitleAlignment="right"
        backgroundColor={T.elevated}
        width={width}
        height={height}
        maxWidth="100%"
        maxHeight="100%"
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
        flexShrink={0}
      >
        <box flexDirection="column" flexGrow={1}>
          {children}
        </box>
        {footerHints && footerHints.length > 0 ? (
          <box height={1} flexShrink={0}>
            <KeyHints hints={footerHints} width={innerW} />
          </box>
        ) : null}
      </box>
    </box>
  );
}

export interface ConfirmDialogProps {
  title: string;
  /** Body text (wraps inside the dialog) or custom content. */
  body: ReactNode;
  /** Verb for the confirm action, e.g. `Delete`. Shown as `y Delete`. */
  confirmLabel: string;
  /** `danger` for destructive actions. */
  tone?: "danger" | "warn" | "info" | "neutral";
  onConfirm: () => void;
  onCancel: () => void;
  width?: number;
}

/**
 * Yes/no confirmation built on `ModalOverlay`. ONLY `y`/`Y` confirms; `n`/`N`/`Esc` cancels.
 * `Enter` deliberately does nothing (destructive actions must never be confirmed by reflex).
 * Handled keys are `preventDefault()`ed + `stopPropagation()`ed.
 */
export function ConfirmDialog({ title, body, confirmLabel, tone = "danger", onConfirm, onCancel, width = 56 }: ConfirmDialogProps) {
  useKeyboard((key) => {
    const ch = key.sequence;
    const name = key.name;
    if (!key.ctrl && !key.meta && (ch === "y" || ch === "Y")) {
      key.preventDefault();
      key.stopPropagation();
      onConfirm();
      return;
    }
    if ((!key.ctrl && !key.meta && (ch === "n" || ch === "N")) || name === "escape") {
      key.preventDefault();
      key.stopPropagation();
      onCancel();
    }
  });
  const modalTone: Tone = tone === "info" ? "focus" : tone;
  return (
    <ModalOverlay
      title={title}
      width={width}
      tone={modalTone}
      closeHint=""
      footerHints={[
        { key: "y", label: confirmLabel, priority: 2 },
        { key: "n", label: "cancel", priority: 1 },
        { key: "esc", label: "cancel", priority: 0 },
      ]}
    >
      {typeof body === "string" ? (
        <text fg={T.ink} wrapMode="word">
          {body}
        </text>
      ) : (
        body
      )}
      <box height={1} />
    </ModalOverlay>
  );
}
