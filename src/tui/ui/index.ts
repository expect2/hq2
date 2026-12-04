/**
 * Shared presentational primitives for the hq2 TUI.
 *
 * Design language: panes separated by background shade + one hairline `Rule` (not full boxes);
 * rounded borders only on floating things (`ComposerFrame`, `Card`, `ModalOverlay`, popups);
 * labels live in border titles; key hints are two-tone `key label` with no square brackets;
 * text is single-line (`wrapMode="none"`, `height={1}`) unless designed to wrap.
 */
export { fitKeyHints, KEY_HINT_GAP, type KeyHint, KeyHints, type KeyHintsProps, keyHintsWidth } from "./KeyHints.js";
export { ModePill, type ModePillProps, type Tone, toneColor } from "./ModePill.js";
export { layoutTabs, type TabItem, type TabLayoutCell, Tabs, type TabsProps } from "./Tabs.js";
export { Card, type CardProps, type CardTone, ComposerFrame, type ComposerFrameProps } from "./Frames.js";
export { ConfirmDialog, type ConfirmDialogProps, ModalOverlay, type ModalOverlayProps } from "./ModalOverlay.js";
export {
  EmptyState,
  type EmptyStateProps,
  Rule,
  type RuleProps,
  Scrollbar,
  type ScrollbarProps,
  scrollbarThumb,
  SectionLabel,
  type SectionLabelProps,
  type Toast,
  type ToastLevel,
  ToastStack,
  type ToastStackProps,
} from "./Feedback.js";
