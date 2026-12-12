import type { SessionRuntimeMode, SessionRuntimeStatus } from "../../shared/protocol.js";
import type { KeyHint } from "../ui/KeyHints.js";

/**
 * Pure footer key-hint model. The footer is the ONE place contextual key hints appear (pane
 * headers, composers, the Board and transcript views no longer carry hint rows), so every hint
 * here mirrors a binding that really works in that context in `App.tsx`'s `useKeyboard` handler.
 * Higher `priority` survives narrower terminals (see `fitKeyHints`).
 */

/** Footer pill. `DIALOG` = an overlay (modal / palette / confirm) owns the keyboard: quiet footer. */
export type FooterMode = "TYPING" | "READER" | "KEYS" | "DIALOG";

/**
 * Who receives the next key — THE condition `App.tsx`'s keyboard handler routes keys by, and the
 * footer pill / hints are derived from (so the pill can never say TYPING while keys run shortcuts).
 */
export type KeyboardOwner =
  | "overlay"
  | "filter"
  | "composer"
  | "thread-prompt"
  | "conv-prompt"
  | "thread-reader"
  | "move"
  | "conv-reader"
  | "keys";

export interface KeyboardOwnerInput {
  /** Modal / Help / Settings / palette / delete confirm / tmux handoff dialog. */
  overlayOpen: boolean;
  /** Agents sidebar `/` filter input is open. */
  filterMode: boolean;
  tab: "agents" | "board" | "assistant" | "plugin";
  /** The always-open composer has a target in this view. */
  composerAvailable: boolean;
  composerFocused: boolean;
  moveMode: boolean;
  /** Board thread-reader `/` `?` `&` prompt is open. */
  threadPromptOpen: boolean;
  boardFocus: "channels" | "messages" | "thread";
  boardThreadOpen: boolean;
  /** Conversation-reader `/` `?` `&` prompt is open. */
  convPromptOpen: boolean;
  /** An agent conversation is on screen and has focus (full screen, or preview with conversation focus). */
  conversationFocused: boolean;
}

/** Resolves the effective keyboard owner (prompts only own keys on the tab / pane that draws them). */
export function resolveKeyboardOwner(i: KeyboardOwnerInput): KeyboardOwner {
  if (i.overlayOpen) return "overlay";
  if (i.filterMode) return "filter";
  const threadPrompt = i.tab === "board" && i.boardFocus === "thread" && i.threadPromptOpen;
  const convPrompt = i.tab === "agents" && i.convPromptOpen;
  if (i.composerAvailable && i.composerFocused && !i.moveMode && !threadPrompt && !convPrompt) return "composer";
  if (threadPrompt) return "thread-prompt";
  if (i.tab === "board" && i.boardThreadOpen && i.boardFocus === "thread") return "thread-reader";
  if (i.moveMode) return "move";
  if (convPrompt) return "conv-prompt";
  if (i.tab === "agents" && !i.composerFocused && i.conversationFocused) return "conv-reader";
  return "keys";
}

/** Pill for an owner. */
export function ownerFooterMode(owner: KeyboardOwner): FooterMode {
  switch (owner) {
    case "overlay":
      return "DIALOG";
    case "filter":
    case "composer":
    case "thread-prompt":
    case "conv-prompt":
      return "TYPING";
    case "thread-reader":
    case "conv-reader":
      return "READER";
    default:
      return "KEYS";
  }
}

export interface FooterAgentsContext {
  /** Agents-tab pane focus (`→` / `tab` moves list → conversation). */
  focus: "list" | "conversation";
  /** Full-screen SessionView is open. */
  fullScreen: boolean;
  /** `less`-style conversation reader has the keyboard (preview or full screen, composer unfocused). */
  readerActive: boolean;
  /** Kind of the selected sidebar row. */
  selected: "agent" | "team" | "none";
  sessionStatus?: SessionRuntimeStatus;
  runtimeMode?: SessionRuntimeMode;
  /** Messages queued for the selected / focused agent (`^P` / `^X` in the composer). */
  queuedCount?: number;
  /** `/` filter input is open. */
  filterMode?: boolean;
  /** A `/` filter query is applied to the list. */
  filterActive?: boolean;
  /** Narrow single-pane layout (< NARROW_LAYOUT_COLUMNS). */
  narrow?: boolean;
  /** A reader search / filter prompt (`/`, `?`, `&`) is open. */
  promptOpen?: boolean;
  /** The team row can post to the Board (`backend.postBoardMessage`). */
  canPost?: boolean;
}

export interface FooterBoardContext {
  focus: "channels" | "messages" | "thread";
  threadOpen: boolean;
  /** Active composer target (`none` when the Board is not ready). */
  composerMode: "none" | "board-post" | "board-reply";
  /** The custom `#channel` editor (`^K`) is open inside the post composer. */
  editingChannel?: boolean;
  /** A thread-reader search / filter prompt (`/`, `?`, `&`) is open. */
  promptOpen?: boolean;
  /** Thread reader is in `less` follow mode (`F`). */
  follow?: boolean;
  /** Board not configured or auth not ready. */
  notConfigured?: boolean;
  /** `L` (Vercel login) is available in this backend. */
  canLogin?: boolean;
  /** `p` (new post) is available in this backend. */
  canPost?: boolean;
  /** The selected post is still sending (no thread yet): no `enter thread` / `r reply`. */
  selectedPending?: boolean;
}

export interface FooterAssistantContext {
  configured: boolean;
  /** Installed harnesses are available to pick during setup. */
  hasHarnesses?: boolean;
  /** Pending Assistant approval request (its own card shows the answer keys). */
  pendingRequest?: "code-edit" | "bug-report" | null;
}

export interface FooterHintContext {
  tab: "agents" | "board" | "assistant" | "plugin";
  /**
   * The effective keyboard owner (`resolveKeyboardOwner`). When given, the pill is derived from it
   * and an `overlay` owner yields a quiet footer (no background hints; dialogs draw their own).
   */
  owner?: KeyboardOwner;
  /** The composer (agent / team / board / assistant) has keyboard focus. */
  composerFocused: boolean;
  /**
   * A pending answerable card is on screen for the current conversation (interaction card,
   * notification auth, waiting-for-input passthrough, Assistant code-edit / bug-report approval).
   * Cards are never answered from a focused composer — `esc` drops to keys mode first.
   */
  cardPending?: boolean;
  agents?: FooterAgentsContext;
  board?: FooterBoardContext;
  assistant?: FooterAssistantContext;
  /** Move-agent mode (`M`) is active. */
  moveMode?: { restart: boolean } | null;
  /** Waiting for an agent's turn to finish before opening tmux. */
  pendingAttach?: boolean;
}

/** Mode shown in the footer pill. */
export function footerMode(ctx: FooterHintContext): FooterMode {
  if (ctx.owner) return ownerFooterMode(ctx.owner);
  if (ctx.moveMode) return "KEYS";
  if (ctx.tab === "agents") {
    const a = ctx.agents;
    if (a?.filterMode || a?.promptOpen) return "TYPING";
    if (ctx.composerFocused && (a?.selected !== "none" || a?.fullScreen)) return "TYPING";
    if (a?.readerActive) return "READER";
    return "KEYS";
  }
  if (ctx.tab === "board") {
    const b = ctx.board;
    if (b?.promptOpen) return "TYPING";
    if (ctx.composerFocused && b && b.composerMode !== "none") return "TYPING";
    if (b?.threadOpen && b.focus === "thread") return "READER";
    return "KEYS";
  }
  if (ctx.tab === "assistant") {
    return ctx.composerFocused && ctx.assistant?.configured ? "TYPING" : "KEYS";
  }
  return "KEYS";
}

const h = (key: string, label: string, priority: number): KeyHint => ({ key, label, priority });

/** Right-aligned always-present pair (`?` is a literal char while typing and `search ↑` in readers). */
export function footerGlobalHints(mode: FooterMode): KeyHint[] {
  if (mode === "DIALOG") return [];
  if (mode === "TYPING") return [h("^O", "commands", 1)];
  if (mode === "READER") return [h("^O", "commands", 1), h("h", "help", 0)];
  return [h("^O", "commands", 1), h("?", "help", 0)];
}

function moveHints(restart: boolean): KeyHint[] {
  return [
    h("↑↓", "target", 8),
    h("←", "standalone", 3),
    h("→", "team", 4),
    h("r", `restart ${restart ? "on" : "off"}`, 6),
    h("enter", "confirm", 10),
    h("esc", "cancel", 9),
  ];
}

function promptHints(): KeyHint[] {
  return [h("enter", "apply", 9), h("esc", "cancel", 8)];
}

function readerHints(kind: "conversation" | "thread", opts: { fullScreen?: boolean; follow?: boolean }): KeyHint[] {
  const out: KeyHint[] = [h("j/k", "scroll", 7), h("d/u", "half page", 4)];
  if (kind === "conversation") {
    out.push(h("r", "reply", 9));
    if (!opts.fullScreen) out.push(h("o", "full view", 6));
  } else {
    out.push(h("r", "reply", 9));
  }
  out.push(h("/", "search", 5), h("&", "filter", 3));
  out.push(opts.follow ? h("esc", "stop follow", 8) : h("F", "follow", 2));
  if (kind === "thread") out.push(h("c", "copy", 3));
  out.push(h(kind === "thread" ? "q/esc" : "q", kind === "thread" ? "close" : "back", 8));
  if (kind === "conversation") out.push(h("t", "tmux", 1));
  return out;
}

function agentsHints(ctx: FooterHintContext, a: FooterAgentsContext): KeyHint[] {
  if (a.filterMode) return [h("enter", "apply", 9), h("esc", "clear", 8)];
  if (a.promptOpen) return promptHints();

  const typing = ctx.composerFocused && (a.selected !== "none" || a.fullScreen);
  if (typing && a.selected === "team" && !a.fullScreen) {
    return [h("enter", "post", 9), h("@", "mention", 5), h("^E", "editor", 3), h("esc", "list", 8)];
  }
  if (typing) {
    const busy =
      a.runtimeMode === "protocol" && (a.sessionStatus === "working" || a.sessionStatus === "waiting_for_input");
    const out: KeyHint[] = [];
    if (ctx.cardPending) out.push(h("esc", "answer card", 12));
    out.push(h("enter", busy ? "queue" : "send", 10));
    out.push(h("/", "commands", 5), h("@", "file", 4));
    out.push(h("^G", "steer", busy ? 7 : 2));
    if ((a.queuedCount ?? 0) > 0) out.push(h("^P", "edit queued", 6), h("^X", "clear queue", 1));
    out.push(h("^E", "editor", 3));
    if (!ctx.cardPending) out.push(h("esc", "reader", 8));
    // `←` on an empty composer returns to the list (the only way back in the narrow single-pane layout).
    out.push(h("←", "list", a.narrow ? 6 : 1));
    return out;
  }
  if (a.readerActive) return readerHints("conversation", { fullScreen: a.fullScreen });

  // Agent list (keys mode).
  const filter = h("/", a.filterActive ? "edit filter" : "filter", a.filterActive ? 6 : 2);
  if (a.selected === "team") {
    const out: KeyHint[] = [];
    if (a.canPost !== false) out.push(h("p", "post", 9));
    out.push(
      h("enter", "board", 8),
      h("+", "add teammate", 7),
      h("c", "mode", 5),
      h("e", "context", 4),
      h("x", "stop", 3),
      h("d", "delete", 1),
      h("n", "new", 2),
      filter,
    );
    return out;
  }
  if (a.selected === "agent") {
    const stopped =
      a.sessionStatus === "stopped" ||
      a.sessionStatus === "crashed" ||
      a.sessionStatus === "error";
    const out: KeyHint[] = [h("→", "message", 9), h("enter", "full view", 8)];
    if (stopped) out.push(h("r", "resume", 7));
    out.push(h("t", "tmux", 6), h("n", "new", 5));
    out.push(stopped ? h("d", "delete", 4) : h("x", "stop", 4));
    out.push(h("M", "move", 3), h("v", "verbose", 1), h("m", "import", 1), filter);
    return out;
  }
  return [h("n", "new", 9), h("m", "import", 8), filter];
}

function boardHints(ctx: FooterHintContext, b: FooterBoardContext): KeyHint[] {
  if (b.notConfigured) {
    const out: KeyHint[] = [h("B", "board setup", 9)];
    if (b.canLogin) out.push(h("L", "vercel login", 8));
    return out;
  }
  if (b.promptOpen) return promptHints();

  if (ctx.composerFocused && b.composerMode !== "none") {
    if (b.editingChannel) return [h("enter", "set channel", 9), h("esc", "close", 8)];
    const out: KeyHint[] = [h("enter", "send", 10)];
    if (b.composerMode === "board-post") out.push(h("tab", "channel", 6), h("^K", "custom channel", 3));
    out.push(h("@", "mention", 5), h("^E", "editor", 4), h("esc", "keys", 8), h("↑↓", "select", 2));
    return out;
  }

  if (b.threadOpen && b.focus === "thread") return readerHints("thread", { follow: b.follow });

  const canPost = b.canPost !== false;
  if (b.focus === "channels") {
    const out: KeyHint[] = [h("↑↓", "channel", 8), h("enter", "open", 9), h("→", "feed", 5)];
    if (canPost) out.push(h("p", "post", 6));
    out.push(h("R", "refresh", 3));
    return out;
  }
  const out: KeyHint[] = b.selectedPending
    ? [h("↑↓", "select", 7)]
    : [h("↑↓", "select", 7), h("enter", "thread", 8), h("r", "reply", 9)];
  if (canPost) out.push(h("p", "post", 6));
  out.push(h("←", "channels", 4), h("R", "refresh", 3));
  return out;
}

function assistantHints(ctx: FooterHintContext, s: FooterAssistantContext): KeyHint[] {
  if (!s.configured) {
    return s.hasHarnesses
      ? [h("↑↓", "choose", 8), h("enter", "enable", 9), h("S", "settings", 5)]
      : [h("S", "settings", 9)];
  }
  if (ctx.composerFocused) {
    const out: KeyHint[] = [];
    if (ctx.cardPending || s.pendingRequest) out.push(h("esc", "answer card", 12));
    out.push(h("enter", "send", 10), h("/", "commands", 4), h("^G", "steer", 2), h("^E", "editor", 3));
    if (!(ctx.cardPending || s.pendingRequest)) out.push(h("esc", "keys", 8));
    out.push(h("↑↓", "scroll", 1));
    return out;
  }
  // Keys mode: a pending approval card shows its own y / a / n / e keys; Esc answers it too.
  const pendingEsc =
    s.pendingRequest === "code-edit"
      ? [h("esc", "deny", 11)]
      : s.pendingRequest === "bug-report"
        ? [h("esc", "cancel report", 11)]
        : [];
  return [
    ...pendingEsc,
    h("enter", "type", 9),
    h("g", "code-edit auth", 6),
    h("N", "new session", 5),
    h("t", "tmux", 4),
    h("v", "verbose", 3),
    h("j/k", "scroll", 2),
  ];
}

/** Prioritised contextual key hints for the footer (excluding the right-aligned global pair). */
export function buildFooterHints(ctx: FooterHintContext): KeyHint[] {
  if (ctx.owner === "overlay") return [];
  if (ctx.moveMode) return moveHints(ctx.moveMode.restart);
  switch (ctx.tab) {
    case "agents":
      return agentsHints(ctx, ctx.agents ?? { focus: "list", fullScreen: false, readerActive: false, selected: "none" });
    case "board":
      return boardHints(
        ctx,
        ctx.board ?? { focus: "messages", threadOpen: false, composerMode: "none" },
      );
    case "assistant":
      return assistantHints(ctx, ctx.assistant ?? { configured: false });
    default:
      return [h("a", "agents", 3), h("b", "board", 2), h("s", "assistant", 1), h("q", "quit", 0)];
  }
}
