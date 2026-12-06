import type { AgentSession, Ide2RepoCandidate, Team } from "../../shared/protocol.js";
import type { SettingsSection } from "../modals/SettingsModal.js";

/** In-progress "move agent between teams" interaction state (`M` hotkey). */
export type MoveModeState = {
  sessionId: string;
  originalTeamId: string | null;
  targetTeamId: string | null;
  restartOverride?: boolean;
};

/** Which modal (if any) is currently covering the main content area. */
export type ActiveModal =
  | null
  | { kind: "new"; initialMode?: "team" | "solo" }
  | { kind: "import" }
  | { kind: "add-member"; team: Team }
  | { kind: "team-mode"; team: Team }
  | { kind: "settings"; section: SettingsSection; focus?: "nav" | "content" }
  | { kind: "ide2-picker"; label: string; repos: Ide2RepoCandidate[] }
  | { kind: "help" };

/** Top-level cockpit tab: built-in tabs or a plugin-contributed view. */
export type ActiveTab = "agents" | "board" | "assistant" | { pluginId: string; viewId: string; title: string };

/** Transient footer notice (info / warn / error). */
export type NoticeState = { level: "info" | "warn" | "error"; text: string };

/** Pending "delete agent/team?" confirmation shown in the footer. */
export type ConfirmDeleteState = { kind: "agent" | "team"; id: string; label: string };

/** Pending "agent is working in stream mode — how to hand off to tmux?" confirmation. */
export type HandoffConfirmState = { session: AgentSession; label: string };

/** Waiting for an agent's turn to finish before attaching tmux. */
export type PendingAttachState = { sessionId: string; label: string };

/** Which always-open composer target is active for the current view & selection. */
export type EffectiveComposerMode =
  | "none"
  | "agent"
  | "assistant"
  | "team-post"
  | "board-reply"
  | "board-post";
