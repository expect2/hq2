import { createHmac, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getHq2Home, getHq2Paths } from "./paths.js";

export const ANALYTICS_SCHEMA_VERSION = 1 as const;
export const ANALYTICS_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const ANALYTICS_MAX_ROTATED_FILES = 5;

export type AnalyticsSource = "daemon" | "tui" | "cli";
export type AnalyticsUiMode = "redesign" | "classic";
export type AnalyticsHarness = "claude" | "agy" | "grok" | "codex" | "plugin" | "other";
export type AnalyticsEffort = "low" | "medium" | "high" | "xhigh" | "max" | "inherit";

export type AnalyticsViewKind =
  | "activity"
  | "assistant"
  | "team"
  | "group"
  | "standalone"
  | "session"
  | "team:thread"
  | "team:agents"
  | "team:artifacts"
  | "group:thread"
  | "group:agents"
  | "group:artifacts"
  | "standalone:thread"
  | "standalone:agents"
  | "standalone:artifacts"
  | "session:thread"
  | "session:agents"
  | "session:artifacts"
  | "agents"
  | "board"
  | "board:thread"
  | "plugin"
  | "other";

export type AnalyticsCommandKind = "slash" | "palette" | "shortcut";

export type AnalyticsRequestKind =
  | "permission"
  | "question"
  | "decision"
  | "work_cleanup"
  | "assistant_edit"
  | "notify_auth";

export type AnalyticsRequestStage = "appeared" | "opened" | "answered" | "withdrawn";

export type AnalyticsRequestOutcome =
  | "allow"
  | "allow_session"
  | "allow_always"
  | "deny"
  | "answered"
  | "remove"
  | "keep"
  | "once"
  | "session"
  | "timeout"
  | "withdrawn"
  | "cancelled"
  | "other";

export type AnalyticsMessageChannel = "direct" | "thread";
export type AnalyticsMessageDelivery = "immediate" | "steered" | "queued";
export type AnalyticsMessageSource = "human" | "peer" | "system";

export type AnalyticsHelperStage =
  | "spawned"
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted"
  | "done";

export type AnalyticsTeleportStage = "started" | "completed" | "failed";
export type AnalyticsTeleportDirection =
  | "push"
  | "pull"
  | "local_to_remote"
  | "remote_to_local"
  | "remote_to_remote"
  | "other";
export type AnalyticsTeleportGitMode = "patch" | "wip-commit" | "branch" | "clone" | "none" | "other";
export type AnalyticsTeleportResumeMode = "native" | "context-handoff" | "resume" | "fork" | "fresh" | "other";

export type AnalyticsDaemonStage = "started" | "restarted" | "shutdown";

export type AnalyticsToastTone = "warn" | "danger" | "error";

/** Activity log (`activity.item`): one row in the TUI's Activity list appearing, clearing, or already there at open. */
export type AnalyticsActivityStage = "appeared" | "cleared" | "present_at_open";
export type AnalyticsActivityGroup = "awaiting" | "for_you";
export type AnalyticsActivityClearedBy = "you" | "elsewhere";
export type AnalyticsActivityKind =
  | "native_prompt"
  | "permission"
  | "question"
  | "decision"
  | "assistant_request"
  | "notify_auth"
  | "work_cleanup"
  | "session_error"
  | "interrupted_turn"
  | "undelivered_message"
  | "pending_upgrade"
  | "chatter_hold"
  | "review"
  | "mention"
  | "new_replies"
  | "slack_assignment"
  | "other";

export type ToastFrictionCategory =
  | "send_failed"
  | "delivery_unconfirmed"
  | "decision_settle_failed"
  | "stale_request"
  | "approval_arm_guard"
  | "unknown_command"
  | "ambiguous_recipient"
  | "thread_not_ready"
  | "daemon_unavailable"
  | "clipboard_failed"
  | "external_open_failed"
  | "workspace_warning"
  | "state_or_policy_blocked"
  | "daemon_notice"
  | "quota"
  | "network"
  | "config"
  | "other";

export type AnalyticsDialogKind =
  | "settings"
  | "new_team"
  | "new_session"
  | "add_teammate"
  | "import_session"
  | "team_settings"
  | "team_mode"
  | "board_setup"
  | "templates"
  | "plugins"
  | "hosts"
  | "palette"
  | "ide2_picker"
  | "new_group"
  | "remove_group"
  | "ranking"
  | "review"
  | "notification_auth"
  | "assistant_code_edit"
  | "assistant_bug_report"
  | "work_cleanup"
  | "take_control_guard"
  | "confirm_delete"
  | "handoff_confirm"
  | "teleport"
  | "other";

export type AnalyticsMentionHintEventType =
  | "mention_hint_shown"
  | "mention_hint_accepted"
  | "mention_hint_dismissed"
  | "mention_hint_ignored"
  | "mention_hint_overridden";
export type AnalyticsMentionTargetKind = "all" | "peer";
export type AnalyticsMentionConfidenceBucket = "0.90-0.94" | "0.95+";

export function bucketMentionConfidence(confidence: number): AnalyticsMentionConfidenceBucket {
  return confidence >= 0.95 ? "0.95+" : "0.90-0.94";
}

export interface AnalyticsBaseEvent {
  v: typeof ANALYTICS_SCHEMA_VERSION;
  ts: string;
  src: AnalyticsSource;
  anonTeamId?: string;
  anonSessionId?: string;
  anonThreadId?: string;
  harness?: AnalyticsHarness;
  ui?: AnalyticsUiMode;
  ms?: number;
  count?: number;
}

export type AnalyticsEvent =
  | (AnalyticsBaseEvent & {
      type: "nav.view";
      view: AnalyticsViewKind;
      dwellMs?: number;
    })
  | (AnalyticsBaseEvent & {
      type: "nav.command";
      kind: AnalyticsCommandKind;
      command: string;
    })
  | (AnalyticsBaseEvent & {
      type: "ui.session";
      ui: AnalyticsUiMode;
      action: "start" | "end";
      dwellMs?: number;
      cols?: number;
      rows?: number;
    })
  | (AnalyticsBaseEvent & {
      type: "request.lifecycle";
      stage: AnalyticsRequestStage;
      requestKind: AnalyticsRequestKind;
      outcome?: AnalyticsRequestOutcome;
      waitMs?: number;
      openToAnswerMs?: number;
    })
  | (AnalyticsBaseEvent & {
      type: "message.sent";
      channel: AnalyticsMessageChannel;
      delivery: AnalyticsMessageDelivery;
      source?: AnalyticsMessageSource;
      replyMs?: number;
    })
  | (AnalyticsBaseEvent & {
      type: "message.reply";
      channel: AnalyticsMessageChannel;
      replyMs: number;
    })
  | (AnalyticsBaseEvent & {
      type: "helper.lifecycle";
      stage: AnalyticsHelperStage;
      harness: AnalyticsHarness;
      effort?: AnalyticsEffort;
      durationMs?: number;
      removedWorktree?: boolean;
    })
  | (AnalyticsBaseEvent & {
      type: "teleport.lifecycle";
      stage: AnalyticsTeleportStage;
      direction?: AnalyticsTeleportDirection;
      gitMode?: AnalyticsTeleportGitMode;
      resumeMode?: AnalyticsTeleportResumeMode;
      durationMs?: number;
    })
  | (AnalyticsBaseEvent & {
      type: "daemon.lifecycle";
      stage: AnalyticsDaemonStage;
      durationMs?: number;
      sessionCount?: number;
    })
  | (AnalyticsBaseEvent & {
      type: "friction.toast";
      tone: AnalyticsToastTone;
      category: ToastFrictionCategory;
    })
  | (AnalyticsBaseEvent & {
      type: "friction.noop_key";
      key: string;
      view: AnalyticsViewKind;
      repeatCount: number;
    })
  | (AnalyticsBaseEvent & {
      type: "friction.dialog_abandoned";
      dialog: AnalyticsDialogKind;
      dwellMs: number;
    })
  | (AnalyticsBaseEvent & {
      type: "friction.slow_send";
      channel: AnalyticsMessageChannel;
      waitMs: number;
      failed?: boolean;
    })
  | (AnalyticsBaseEvent & {
      type: "activity.item";
      stage: AnalyticsActivityStage;
      group: AnalyticsActivityGroup;
      itemKind: AnalyticsActivityKind;
      /** Salted hash of the row's stable key, so several TUIs (and repeat rows) can be matched up. */
      anonItemId?: string;
      /** Random per-TUI-process id (`c_` + 12 hex), never derived from the user or machine. */
      anonClientId?: string;
      /** Now minus the row's own timestamp (request time, thread update, …). */
      ageMs?: number;
      /** For `cleared`: how long this TUI showed the row. */
      visibleMs?: number;
      clearedBy?: AnalyticsActivityClearedBy;
    })
  | (AnalyticsBaseEvent & {
      type: AnalyticsMentionHintEventType;
      targetKind: AnalyticsMentionTargetKind;
      confidenceBucket: AnalyticsMentionConfidenceBucket;
      latencyMs: number;
    });

export type AnalyticsEventType = AnalyticsEvent["type"];

/** Raw input accepted by `recordAnalyticsEvent` — raw IDs are anonymized and unknown keys stripped. */
export type AnalyticsEventInput = {
  type: AnalyticsEventType;
  src: AnalyticsSource;
  ts?: string;
  teamId?: string;
  sessionId?: string;
  threadId?: string;
  anonTeamId?: string;
  anonSessionId?: string;
  anonThreadId?: string;
  harness?: string;
  ui?: AnalyticsUiMode;
  ms?: number;
  count?: number;
  // nav.view / friction.noop_key
  view?: string;
  dwellMs?: number;
  // nav.command
  kind?: AnalyticsCommandKind;
  command?: string;
  // ui.session
  action?: "start" | "end";
  cols?: number;
  rows?: number;
  // request.lifecycle / helper.lifecycle / teleport.lifecycle / daemon.lifecycle
  stage?: string;
  requestKind?: string;
  outcome?: string;
  waitMs?: number;
  openToAnswerMs?: number;
  // message.sent / message.reply / friction.slow_send
  channel?: string;
  delivery?: string;
  source?: string;
  replyMs?: number;
  failed?: boolean;
  // helper.lifecycle
  effort?: string;
  durationMs?: number;
  removedWorktree?: boolean;
  // teleport.lifecycle
  direction?: string;
  gitMode?: string;
  resumeMode?: string;
  // daemon.lifecycle
  sessionCount?: number;
  // friction.toast
  tone?: string;
  category?: string;
  // friction.noop_key
  key?: string;
  repeatCount?: number;
  // friction.dialog_abandoned
  dialog?: string;
  // activity.item
  group?: string;
  itemKind?: string;
  /** Raw stable row key; only its salted hash (`anonItemId`) is stored. */
  itemKey?: string;
  anonItemId?: string;
  anonClientId?: string;
  ageMs?: number;
  visibleMs?: number;
  clearedBy?: string;
  // mention_hint_*
  targetKind?: string;
  confidenceBucket?: string;
  latencyMs?: number;
};

export interface AnalyticsStatus {
  enabled: boolean;
  source: "env" | "config" | "default";
  envOverride?: boolean;
  envValue?: string;
  configEnabled?: boolean;
  eventsPath: string;
  analyticsDir: string;
}

export interface RecordAnalyticsOptions {
  hq2Home?: string;
  configEnabled?: boolean;
  env?: NodeJS.ProcessEnv;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
}

const VALID_SOURCES = new Set<AnalyticsSource>(["daemon", "tui", "cli"]);
const VALID_UI_MODES = new Set<AnalyticsUiMode>(["redesign", "classic"]);
const VALID_HARNESSES = new Set<AnalyticsHarness>(["claude", "agy", "grok", "codex", "plugin", "other"]);
const VALID_EFFORTS = new Set<AnalyticsEffort>(["low", "medium", "high", "xhigh", "max", "inherit"]);

const VALID_VIEWS = new Set<AnalyticsViewKind>([
  "activity",
  "assistant",
  "team",
  "group",
  "standalone",
  "session",
  "team:thread",
  "team:agents",
  "team:artifacts",
  "group:thread",
  "group:agents",
  "group:artifacts",
  "standalone:thread",
  "standalone:agents",
  "standalone:artifacts",
  "session:thread",
  "session:agents",
  "session:artifacts",
  "agents",
  "board",
  "board:thread",
  "plugin",
  "other",
]);

const VALID_COMMAND_KINDS = new Set<AnalyticsCommandKind>(["slash", "palette", "shortcut"]);

const ALLOWED_SLASH_COMMANDS = new Set<string>([
  "/help",
  "/review",
  "/team",
  "/group",
  "/new",
  "/import",
  "/settings",
  "/appearance",
  "/board",
  "/templates",
  "/plugins",
  "/hosts",
  "/mode",
  "/agents",
  "/artifacts",
  "/thread",
  "/activity",
  "/assistant",
  "/queue",
  "/steer",
  "/interrupt",
  "/auto-approve",
  "/quota",
  "/quota-clear",
  "/unblock",
  "/ide2",
  "/watch",
  "/stop",
  "/start",
  "/clear",
  "/reset",
  "/ranking",
  "/panes",
  "/quit",
  "/exit",
  "/rename",
  "/move",
  "/helpers",
]);

const ALLOWED_PALETTE_ACTIONS = new Set<string>([
  "jump-activity",
  "jump-hq2",
  "toggle-sidebar",
  "new-team",
  "import-session",
  "new-group",
  "settings-main",
  "ranking",
  "help",
  "team-settings",
  "add-agent",
  "open-panes",
  "remove-group",
  "interrupt-session",
  "watch-session",
  "action:new",
  "action:import",
  "action:team",
  "action:settings",
  "action:board",
  "action:plugins",
  "action:hosts",
  "action:templates",
  "action:help",
  "action:assistant",
  "action:appearance",
  "action:ide2",
  "action:quit",
  "palette:team",
  "palette:group",
  "palette:thread",
  "palette:agent",
  "palette:artifact",
  "palette:point-person",
  "palette:channel",
  "palette:plugin",
  "palette:other",
]);

const ALLOWED_SHORTCUTS = new Set<string>([
  "palette",
  "help",
  "settings",
  "new_team",
  "import_session",
  "add_teammate",
  "toggle_sidebar",
  "search",
  "interrupt",
  "copy",
  "quit",
  "jump_activity",
  "jump_assistant",
  "tab_agents",
  "tab_board",
  "tab_assistant",
  "steer",
  "queue",
  "review",
  "open_ide2",
  "watch",
  "reader_scroll",
  "other",
]);

const VALID_REQUEST_STAGES = new Set<AnalyticsRequestStage>(["appeared", "opened", "answered", "withdrawn"]);
const VALID_REQUEST_KINDS = new Set<AnalyticsRequestKind>([
  "permission",
  "question",
  "decision",
  "work_cleanup",
  "assistant_edit",
  "notify_auth",
]);
const VALID_REQUEST_OUTCOMES = new Set<AnalyticsRequestOutcome>([
  "allow",
  "allow_session",
  "allow_always",
  "deny",
  "answered",
  "remove",
  "keep",
  "once",
  "session",
  "timeout",
  "withdrawn",
  "cancelled",
  "other",
]);

const VALID_CHANNELS = new Set<AnalyticsMessageChannel>(["direct", "thread"]);
const VALID_DELIVERIES = new Set<AnalyticsMessageDelivery>(["immediate", "steered", "queued"]);
const VALID_MESSAGE_SOURCES = new Set<AnalyticsMessageSource>(["human", "peer", "system"]);

const VALID_HELPER_STAGES = new Set<AnalyticsHelperStage>([
  "spawned",
  "completed",
  "failed",
  "stopped",
  "interrupted",
  "done",
]);

const VALID_TELEPORT_STAGES = new Set<AnalyticsTeleportStage>(["started", "completed", "failed"]);
const VALID_TELEPORT_DIRECTIONS = new Set<AnalyticsTeleportDirection>([
  "push",
  "pull",
  "local_to_remote",
  "remote_to_local",
  "remote_to_remote",
  "other",
]);
const VALID_TELEPORT_GIT_MODES = new Set<AnalyticsTeleportGitMode>([
  "patch",
  "wip-commit",
  "branch",
  "clone",
  "none",
  "other",
]);
const VALID_TELEPORT_RESUME_MODES = new Set<AnalyticsTeleportResumeMode>([
  "native",
  "context-handoff",
  "resume",
  "fork",
  "fresh",
  "other",
]);

const VALID_DAEMON_STAGES = new Set<AnalyticsDaemonStage>(["started", "restarted", "shutdown"]);
const VALID_TOAST_TONES = new Set<AnalyticsToastTone>(["warn", "danger", "error"]);
const VALID_TOAST_CATEGORIES = new Set<ToastFrictionCategory>([
  "send_failed",
  "delivery_unconfirmed",
  "decision_settle_failed",
  "stale_request",
  "approval_arm_guard",
  "unknown_command",
  "ambiguous_recipient",
  "thread_not_ready",
  "daemon_unavailable",
  "clipboard_failed",
  "external_open_failed",
  "workspace_warning",
  "state_or_policy_blocked",
  "daemon_notice",
  "quota",
  "network",
  "config",
  "other",
]);

const VALID_DIALOGS = new Set<AnalyticsDialogKind>([
  "settings",
  "new_team",
  "new_session",
  "add_teammate",
  "import_session",
  "team_settings",
  "team_mode",
  "board_setup",
  "templates",
  "plugins",
  "hosts",
  "palette",
  "ide2_picker",
  "new_group",
  "remove_group",
  "ranking",
  "review",
  "notification_auth",
  "assistant_code_edit",
  "assistant_bug_report",
  "work_cleanup",
  "take_control_guard",
  "confirm_delete",
  "handoff_confirm",
  "teleport",
  "other",
]);

const VALID_ACTIVITY_STAGES = new Set<AnalyticsActivityStage>(["appeared", "cleared", "present_at_open"]);
const VALID_ACTIVITY_GROUPS = new Set<AnalyticsActivityGroup>(["awaiting", "for_you"]);
const VALID_ACTIVITY_CLEARED_BY = new Set<AnalyticsActivityClearedBy>(["you", "elsewhere"]);
const VALID_MENTION_TARGET_KINDS = new Set<AnalyticsMentionTargetKind>(["all", "peer"]);
const VALID_MENTION_CONFIDENCE_BUCKETS = new Set<AnalyticsMentionConfidenceBucket>(["0.90-0.94", "0.95+"]);
const VALID_ACTIVITY_KINDS = new Set<AnalyticsActivityKind>([
  "native_prompt",
  "permission",
  "question",
  "decision",
  "assistant_request",
  "notify_auth",
  "work_cleanup",
  "session_error",
  "interrupted_turn",
  "undelivered_message",
  "pending_upgrade",
  "chatter_hold",
  "review",
  "mention",
  "new_replies",
  "slack_assignment",
  "other",
]);
const ANON_CLIENT_ID_RE = /^c_[0-9a-f]{12}$/;

const VALID_NAMED_KEYS = new Set<string>([
  "escape",
  "enter",
  "return",
  "tab",
  "space",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "pageup",
  "pagedown",
  "home",
  "end",
  "insert",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);

const ANON_TOKEN_RE = /^(t|s|th|i)_[0-9a-f]{12}$/;

interface CachedSaltEntry {
  salt: string;
  ino: number;
  mtimeMs: number;
  size: number;
}

const saltCache = new Map<string, CachedSaltEntry>();

// ── Env / config enablement ──────────────────────────────────────────────────

export function parseAnalyticsEnvOverride(
  env: NodeJS.ProcessEnv = process.env,
): { set: boolean; enabled?: boolean; raw?: string } {
  const raw = env.HQ2_ANALYTICS;
  if (raw === undefined) return { set: false };
  const norm = raw.trim().toLowerCase();
  if (norm === "0" || norm === "false" || norm === "off" || norm === "no") {
    return { set: true, enabled: false, raw };
  }
  if (norm === "1" || norm === "true" || norm === "on" || norm === "yes") {
    return { set: true, enabled: true, raw };
  }
  return { set: false };
}

function readConfigAnalyticsEnabled(hq2Home: string): boolean | undefined {
  try {
    const paths = getHq2Paths(hq2Home);
    if (!existsSync(paths.configPath)) return undefined;
    const parsed = JSON.parse(readFileSync(paths.configPath, "utf8")) as {
      analytics?: { enabled?: unknown };
    };
    if (typeof parsed?.analytics?.enabled === "boolean") {
      return parsed.analytics.enabled;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function getAnalyticsStatus(options?: {
  hq2Home?: string;
  configEnabled?: boolean;
  env?: NodeJS.ProcessEnv;
}): AnalyticsStatus {
  const home = options?.hq2Home ?? getHq2Home();
  const paths = getHq2Paths(home);
  const envCheck = parseAnalyticsEnvOverride(options?.env);
  const configEnabled =
    options?.configEnabled !== undefined
      ? options.configEnabled
      : readConfigAnalyticsEnabled(home);

  if (envCheck.set) {
    return {
      enabled: Boolean(envCheck.enabled),
      source: "env",
      envOverride: true,
      envValue: envCheck.raw,
      configEnabled,
      eventsPath: paths.analyticsEventsPath,
      analyticsDir: paths.analyticsDir,
    };
  }
  if (typeof configEnabled === "boolean") {
    return {
      enabled: configEnabled,
      source: "config",
      configEnabled,
      eventsPath: paths.analyticsEventsPath,
      analyticsDir: paths.analyticsDir,
    };
  }
  return {
    enabled: true,
    source: "default",
    eventsPath: paths.analyticsEventsPath,
    analyticsDir: paths.analyticsDir,
  };
}

export function isAnalyticsEnabled(options?: {
  hq2Home?: string;
  configEnabled?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return getAnalyticsStatus(options).enabled;
}

// ── Salted deterministic anonymization ───────────────────────────────────────

export function getAnalyticsSaltPath(hq2Home = getHq2Home()): string {
  return join(getHq2Paths(hq2Home).analyticsDir, "salt");
}

export function getOrCreateAnalyticsSalt(hq2Home = getHq2Home()): string {
  const saltPath = getAnalyticsSaltPath(hq2Home);
  const cached = saltCache.get(saltPath);
  try {
    const st = statSync(saltPath);
    if (
      cached &&
      cached.ino === st.ino &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size
    ) {
      return cached.salt;
    }
    const existing = readFileSync(saltPath, "utf8").trim();
    if (existing.length >= 16) {
      saltCache.set(saltPath, {
        salt: existing,
        ino: st.ino,
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
      return existing;
    }
  } catch {
    // Missing or unreadable salt file — invalidate stale cache and recreate below
    saltCache.delete(saltPath);
  }

  const paths = getHq2Paths(hq2Home);
  mkdirSync(paths.analyticsDir, { recursive: true, mode: 0o700 });

  const fresh = randomBytes(32).toString("hex");
  const cacheFromDisk = (fallbackSalt: string): string => {
    try {
      const st = statSync(saltPath);
      const diskSalt = readFileSync(saltPath, "utf8").trim();
      const chosen = diskSalt.length >= 16 ? diskSalt : fallbackSalt;
      saltCache.set(saltPath, {
        salt: chosen,
        ino: st.ino,
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
      return chosen;
    } catch {
      return fallbackSalt;
    }
  };

  try {
    writeFileSync(saltPath, `${fresh}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      chmodSync(saltPath, 0o600);
    } catch {
      // ignore chmod errors on unsupported filesystems
    }
    return cacheFromDisk(fresh);
  } catch {
    // Another process may have created the salt concurrently
    if (existsSync(saltPath)) {
      return cacheFromDisk(fresh);
    }
    writeFileSync(saltPath, `${fresh}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(saltPath, 0o600);
    } catch {
      // ignore
    }
    return cacheFromDisk(fresh);
  }
}

export type AnonIdKind = "team" | "session" | "thread" | "item";

function anonPrefix(kind: AnonIdKind): string {
  return kind === "team" ? "t_" : kind === "session" ? "s_" : kind === "thread" ? "th_" : "i_";
}

export function anonymizeId(
  kind: AnonIdKind,
  rawId: string,
  hq2Home = getHq2Home(),
): string {
  const prefix = anonPrefix(kind);
  const salt = getOrCreateAnalyticsSalt(hq2Home);
  const hex = createHmac("sha256", salt).update(`${kind}:${rawId}`).digest("hex").slice(0, 12);
  return `${prefix}${hex}`;
}

// ── Strict normalization & privacy allowlisting ──────────────────────────────

function clampInt(value: unknown, min = 0, max = 365 * 24 * 60 * 60 * 1000): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

export function normalizeAnalyticsHarness(raw: unknown): AnalyticsHarness | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (!norm) return undefined;
  if (VALID_HARNESSES.has(norm as AnalyticsHarness)) return norm as AnalyticsHarness;
  return "other";
}

export function normalizeAnalyticsEffort(raw: unknown): AnalyticsEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (VALID_EFFORTS.has(norm as AnalyticsEffort)) return norm as AnalyticsEffort;
  return undefined;
}

export function normalizeAnalyticsView(raw: unknown): AnalyticsViewKind {
  if (typeof raw !== "string") return "other";
  const norm = raw.trim().toLowerCase();
  if (VALID_VIEWS.has(norm as AnalyticsViewKind)) return norm as AnalyticsViewKind;
  return "other";
}

export function normalizeAnalyticsDialog(raw: unknown): AnalyticsDialogKind {
  if (typeof raw !== "string") return "other";
  const norm = raw.trim().toLowerCase().replace(/-/g, "_");
  if (VALID_DIALOGS.has(norm as AnalyticsDialogKind)) return norm as AnalyticsDialogKind;
  if (norm === "newteam") return "new_team";
  if (norm === "import") return "import_session";
  if (norm === "addteammate") return "add_teammate";
  if (norm === "teammode") return "team_mode";
  if (norm === "ide2") return "ide2_picker";
  return "other";
}

export function normalizeAnalyticsCommand(kind: AnalyticsCommandKind, raw: unknown): string {
  if (typeof raw !== "string") return kind === "slash" ? "/custom" : kind === "palette" ? "palette:other" : "other";
  const trimmed = raw.trim();
  if (!trimmed) return kind === "slash" ? "/custom" : kind === "palette" ? "palette:other" : "other";

  if (kind === "slash") {
    const token = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
    const withSlash = token.startsWith("/") ? token : `/${token}`;
    return ALLOWED_SLASH_COMMANDS.has(withSlash) ? withSlash : "/custom";
  }

  if (kind === "palette") {
    const id = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
    if (ALLOWED_PALETTE_ACTIONS.has(id)) return id;
    if (id.startsWith("team-") || id.startsWith("team:")) return "palette:team";
    if (id.startsWith("group-")) return "palette:group";
    if (id.startsWith("thread-")) return "palette:thread";
    if (id.startsWith("agent-") || id.startsWith("agent:")) return "palette:agent";
    if (id.startsWith("art-")) return "palette:artifact";
    if (id.startsWith("point-")) return "palette:point-person";
    if (id.startsWith("channel:")) return "palette:channel";
    if (id.startsWith("action:plugin:") || id.startsWith("plugin:")) return "palette:plugin";
    return "palette:other";
  }

  const shortcut = trimmed.split(/\s+/)[0]?.toLowerCase().replace(/-/g, "_") ?? "";
  return ALLOWED_SHORTCUTS.has(shortcut) ? shortcut : "other";
}

export function normalizeAnalyticsKey(raw: unknown): string {
  if (typeof raw !== "string") return "other";
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "other";
  if (VALID_NAMED_KEYS.has(trimmed)) return trimmed;
  if (trimmed.length === 1 && trimmed >= "!" && trimmed <= "~") return trimmed;
  const modMatch = /^(ctrl|alt|meta|shift)\+([a-z0-9\[\]\\;,./'`\-=])$/.exec(trimmed);
  if (modMatch) return `${modMatch[1]}+${modMatch[2]}`;
  return "other";
}

/**
 * Classifies a toast warning/error message into a privacy-safe category enum.
 * The raw message text is NEVER persisted.
 */
export function categorizeToastMessage(rawText: string): ToastFrictionCategory {
  const lower = rawText.toLowerCase();
  if (lower.includes("delivery unconfirmed") || lower.includes("draft restored")) return "delivery_unconfirmed";
  if (
    lower.includes("send to ") && lower.includes("failed") ||
    lower.includes("thread reply failed") ||
    lower.includes("could not post") ||
    lower.includes("could not reply") ||
    lower.includes("could not send") ||
    lower.includes("could not queue") ||
    lower.includes("could not steer") ||
    lower.includes("message rejected")
  ) {
    return "send_failed";
  }
  if (lower.includes("could not record the request as answered") || lower.includes("settling failed")) {
    return "decision_settle_failed";
  }
  if (lower.includes("already answered") || lower.includes("already resolved") || lower.includes("expired")) {
    return "stale_request";
  }
  if (lower.includes("request just appeared") || lower.includes("press ") && lower.includes("again")) {
    return "approval_arm_guard";
  }
  if (lower.includes("unknown command")) return "unknown_command";
  if (lower.includes("several requests match") || lower.includes("ambiguous") || lower.includes("mention @")) {
    return "ambiguous_recipient";
  }
  if (lower.includes("thread failed to load") || lower.includes("finish loading")) return "thread_not_ready";
  if (
    lower.includes("updated hq2d") ||
    lower.includes("restart hq2d") ||
    lower.includes("unavailable in this backend") ||
    lower.includes("requires an editor backend") ||
    lower.includes("daemon")
  ) {
    return "daemon_unavailable";
  }
  if (lower.includes("clipboard") || lower.includes("couldn't copy") || lower.includes("nothing to copy")) {
    return "clipboard_failed";
  }
  if (lower.includes("ide2") || lower.includes("walkthrough") || lower.includes("proposed edit")) {
    return "external_open_failed";
  }
  if (lower.includes("workspace.json") || lower.includes("corrupt")) return "workspace_warning";
  if (lower.includes("quota") || lower.includes("rate limit")) return "quota";
  if (lower.includes("network") || lower.includes("econnrefused") || lower.includes("timed out") || lower.includes("timeout")) {
    return "network";
  }
  if (lower.includes("config") || lower.includes("tui prefs")) return "config";
  if (
    lower.includes("no waiting request") ||
    lower.includes("no active agent") ||
    lower.includes("read-only") ||
    lower.includes("policy") ||
    lower.includes("once its turn finishes")
  ) {
    return "state_or_policy_blocked";
  }
  return "other";
}

function resolveAnonToken(
  kind: AnonIdKind,
  preAnon: unknown,
  rawId: unknown,
  hq2Home: string,
): string | undefined {
  if (typeof preAnon === "string" && ANON_TOKEN_RE.test(preAnon)) {
    const expectedPrefix = anonPrefix(kind);
    if (preAnon.startsWith(expectedPrefix)) return preAnon;
  }
  if (typeof rawId === "string" && rawId.trim().length > 0) {
    return anonymizeId(kind, rawId.trim(), hq2Home);
  }
  return undefined;
}

/**
 * Strictly validates and constructs a privacy-safe AnalyticsEvent.
 * Drops any unknown keys and returns null if required fields are invalid.
 */
export function sanitizeAnalyticsEvent(
  input: AnalyticsEventInput,
  hq2Home = getHq2Home(),
): AnalyticsEvent | null {
  if (!input || typeof input !== "object") return null;
  if (!VALID_SOURCES.has(input.src)) return null;

  const tsRaw = typeof input.ts === "string" ? input.ts : new Date().toISOString();
  const parsedTs = Date.parse(tsRaw);
  const ts = Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : new Date().toISOString();

  const base: AnalyticsBaseEvent = {
    v: ANALYTICS_SCHEMA_VERSION,
    ts,
    src: input.src,
  };

  const anonTeamId = resolveAnonToken("team", input.anonTeamId, input.teamId, hq2Home);
  if (anonTeamId) base.anonTeamId = anonTeamId;
  const anonSessionId = resolveAnonToken("session", input.anonSessionId, input.sessionId, hq2Home);
  if (anonSessionId) base.anonSessionId = anonSessionId;
  const anonThreadId = resolveAnonToken("thread", input.anonThreadId, input.threadId, hq2Home);
  if (anonThreadId) base.anonThreadId = anonThreadId;

  const harness = normalizeAnalyticsHarness(input.harness);
  if (harness) base.harness = harness;

  if (input.ui && VALID_UI_MODES.has(input.ui)) {
    base.ui = input.ui;
  }

  const ms = clampInt(input.ms);
  if (ms !== undefined) base.ms = ms;
  const count = clampInt(input.count, 0, 1_000_000);
  if (count !== undefined) base.count = count;

  switch (input.type) {
    case "nav.view": {
      const view = normalizeAnalyticsView(input.view);
      const dwellMs = clampInt(input.dwellMs);
      return {
        ...base,
        type: "nav.view",
        view,
        ...(dwellMs !== undefined ? { dwellMs } : {}),
      };
    }

    case "nav.command": {
      if (!input.kind || !VALID_COMMAND_KINDS.has(input.kind)) return null;
      const command = normalizeAnalyticsCommand(input.kind, input.command);
      return {
        ...base,
        type: "nav.command",
        kind: input.kind,
        command,
      };
    }

    case "ui.session": {
      if (!input.ui || !VALID_UI_MODES.has(input.ui)) return null;
      if (input.action !== "start" && input.action !== "end") return null;
      const dwellMs = clampInt(input.dwellMs);
      const cols = clampInt(input.cols, 1, 2000);
      const rows = clampInt(input.rows, 1, 1000);
      return {
        ...base,
        type: "ui.session",
        ui: input.ui,
        action: input.action,
        ...(dwellMs !== undefined ? { dwellMs } : {}),
        ...(cols !== undefined ? { cols } : {}),
        ...(rows !== undefined ? { rows } : {}),
      };
    }

    case "request.lifecycle": {
      if (!input.stage || !VALID_REQUEST_STAGES.has(input.stage as AnalyticsRequestStage)) return null;
      if (!input.requestKind || !VALID_REQUEST_KINDS.has(input.requestKind as AnalyticsRequestKind)) return null;
      const stage = input.stage as AnalyticsRequestStage;
      const outcome =
        typeof input.outcome === "string" && VALID_REQUEST_OUTCOMES.has(input.outcome as AnalyticsRequestOutcome)
          ? (input.outcome as AnalyticsRequestOutcome)
          : input.outcome !== undefined
            ? "other"
            : undefined;
      // Withdrawn requests never carry human wait times
      const waitMs = stage === "withdrawn" ? undefined : clampInt(input.waitMs);
      const openToAnswerMs = stage === "withdrawn" ? undefined : clampInt(input.openToAnswerMs);
      return {
        ...base,
        type: "request.lifecycle",
        stage,
        requestKind: input.requestKind as AnalyticsRequestKind,
        ...(outcome ? { outcome } : {}),
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(openToAnswerMs !== undefined ? { openToAnswerMs } : {}),
      };
    }

    case "message.sent": {
      if (!input.channel || !VALID_CHANNELS.has(input.channel as AnalyticsMessageChannel)) return null;
      if (!input.delivery || !VALID_DELIVERIES.has(input.delivery as AnalyticsMessageDelivery)) return null;
      const source =
        typeof input.source === "string" && VALID_MESSAGE_SOURCES.has(input.source as AnalyticsMessageSource)
          ? (input.source as AnalyticsMessageSource)
          : undefined;
      const replyMs = clampInt(input.replyMs);
      return {
        ...base,
        type: "message.sent",
        channel: input.channel as AnalyticsMessageChannel,
        delivery: input.delivery as AnalyticsMessageDelivery,
        ...(source ? { source } : {}),
        ...(replyMs !== undefined ? { replyMs } : {}),
      };
    }

    case "message.reply": {
      if (!input.channel || !VALID_CHANNELS.has(input.channel as AnalyticsMessageChannel)) return null;
      const replyMs = clampInt(input.replyMs);
      if (replyMs === undefined) return null;
      return {
        ...base,
        type: "message.reply",
        channel: input.channel as AnalyticsMessageChannel,
        replyMs,
      };
    }

    case "helper.lifecycle": {
      if (!input.stage || !VALID_HELPER_STAGES.has(input.stage as AnalyticsHelperStage)) return null;
      const helperHarness = normalizeAnalyticsHarness(input.harness) ?? "other";
      const effort = normalizeAnalyticsEffort(input.effort);
      const durationMs = clampInt(input.durationMs);
      const removedWorktree = typeof input.removedWorktree === "boolean" ? input.removedWorktree : undefined;
      return {
        ...base,
        type: "helper.lifecycle",
        stage: input.stage as AnalyticsHelperStage,
        harness: helperHarness,
        ...(effort ? { effort } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(removedWorktree !== undefined ? { removedWorktree } : {}),
      };
    }

    case "teleport.lifecycle": {
      if (!input.stage || !VALID_TELEPORT_STAGES.has(input.stage as AnalyticsTeleportStage)) return null;
      const direction =
        typeof input.direction === "string" && VALID_TELEPORT_DIRECTIONS.has(input.direction as AnalyticsTeleportDirection)
          ? (input.direction as AnalyticsTeleportDirection)
          : input.direction !== undefined
            ? "other"
            : undefined;
      const gitMode =
        typeof input.gitMode === "string" && VALID_TELEPORT_GIT_MODES.has(input.gitMode as AnalyticsTeleportGitMode)
          ? (input.gitMode as AnalyticsTeleportGitMode)
          : input.gitMode !== undefined
            ? "other"
            : undefined;
      const resumeMode =
        typeof input.resumeMode === "string" && VALID_TELEPORT_RESUME_MODES.has(input.resumeMode as AnalyticsTeleportResumeMode)
          ? (input.resumeMode as AnalyticsTeleportResumeMode)
          : input.resumeMode !== undefined
            ? "other"
            : undefined;
      const durationMs = clampInt(input.durationMs);
      return {
        ...base,
        type: "teleport.lifecycle",
        stage: input.stage as AnalyticsTeleportStage,
        ...(direction ? { direction } : {}),
        ...(gitMode ? { gitMode } : {}),
        ...(resumeMode ? { resumeMode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }

    case "daemon.lifecycle": {
      if (!input.stage || !VALID_DAEMON_STAGES.has(input.stage as AnalyticsDaemonStage)) return null;
      const durationMs = clampInt(input.durationMs);
      const sessionCount = clampInt(input.sessionCount, 0, 100_000);
      return {
        ...base,
        type: "daemon.lifecycle",
        stage: input.stage as AnalyticsDaemonStage,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(sessionCount !== undefined ? { sessionCount } : {}),
      };
    }

    case "friction.toast": {
      if (!input.tone || !VALID_TOAST_TONES.has(input.tone as AnalyticsToastTone)) return null;
      const category =
        typeof input.category === "string" && VALID_TOAST_CATEGORIES.has(input.category as ToastFrictionCategory)
          ? (input.category as ToastFrictionCategory)
          : "other";
      return {
        ...base,
        type: "friction.toast",
        tone: input.tone as AnalyticsToastTone,
        category,
      };
    }

    case "friction.noop_key": {
      const repeatCount = clampInt(input.repeatCount, 0, 10_000);
      if (repeatCount === undefined || repeatCount < 2) return null;
      const key = normalizeAnalyticsKey(input.key);
      const view = normalizeAnalyticsView(input.view);
      return {
        ...base,
        type: "friction.noop_key",
        key,
        view,
        repeatCount,
      };
    }

    case "friction.dialog_abandoned": {
      const dialog = normalizeAnalyticsDialog(input.dialog);
      const dwellMs = clampInt(input.dwellMs);
      if (dwellMs === undefined) return null;
      return {
        ...base,
        type: "friction.dialog_abandoned",
        dialog,
        dwellMs,
      };
    }

    case "friction.slow_send": {
      if (!input.channel || !VALID_CHANNELS.has(input.channel as AnalyticsMessageChannel)) return null;
      const waitMs = clampInt(input.waitMs);
      if (waitMs === undefined) return null;
      const failed = typeof input.failed === "boolean" ? input.failed : undefined;
      return {
        ...base,
        type: "friction.slow_send",
        channel: input.channel as AnalyticsMessageChannel,
        waitMs,
        ...(failed !== undefined ? { failed } : {}),
      };
    }

    case "activity.item": {
      if (!input.stage || !VALID_ACTIVITY_STAGES.has(input.stage as AnalyticsActivityStage)) return null;
      if (!input.group || !VALID_ACTIVITY_GROUPS.has(input.group as AnalyticsActivityGroup)) return null;
      const stage = input.stage as AnalyticsActivityStage;
      const itemKind =
        typeof input.itemKind === "string" && VALID_ACTIVITY_KINDS.has(input.itemKind as AnalyticsActivityKind)
          ? (input.itemKind as AnalyticsActivityKind)
          : "other";
      const anonItemId = resolveAnonToken("item", input.anonItemId, input.itemKey, hq2Home);
      const anonClientId =
        typeof input.anonClientId === "string" && ANON_CLIENT_ID_RE.test(input.anonClientId)
          ? input.anonClientId
          : undefined;
      const ageMs = clampInt(input.ageMs);
      // Visible time and who cleared it only exist for a row that left the list.
      const visibleMs = stage === "cleared" ? clampInt(input.visibleMs) : undefined;
      const clearedBy =
        stage === "cleared"
          ? VALID_ACTIVITY_CLEARED_BY.has(input.clearedBy as AnalyticsActivityClearedBy)
            ? (input.clearedBy as AnalyticsActivityClearedBy)
            : "elsewhere"
          : undefined;
      return {
        ...base,
        type: "activity.item",
        stage,
        group: input.group as AnalyticsActivityGroup,
        itemKind,
        ...(anonItemId ? { anonItemId } : {}),
        ...(anonClientId ? { anonClientId } : {}),
        ...(ageMs !== undefined ? { ageMs } : {}),
        ...(visibleMs !== undefined ? { visibleMs } : {}),
        ...(clearedBy ? { clearedBy } : {}),
      };
    }

    case "mention_hint_shown":
    case "mention_hint_accepted":
    case "mention_hint_dismissed":
    case "mention_hint_ignored":
    case "mention_hint_overridden": {
      if (
        !input.targetKind ||
        !VALID_MENTION_TARGET_KINDS.has(input.targetKind as AnalyticsMentionTargetKind)
      ) {
        return null;
      }
      if (
        !input.confidenceBucket ||
        !VALID_MENTION_CONFIDENCE_BUCKETS.has(
          input.confidenceBucket as AnalyticsMentionConfidenceBucket,
        )
      ) {
        return null;
      }
      const latencyMs = clampInt(input.latencyMs);
      if (latencyMs === undefined) return null;
      return {
        v: base.v,
        ts: base.ts,
        src: base.src,
        ...(base.ui ? { ui: base.ui } : {}),
        type: input.type,
        targetKind: input.targetKind as AnalyticsMentionTargetKind,
        confidenceBucket: input.confidenceBucket as AnalyticsMentionConfidenceBucket,
        latencyMs,
      };
    }

    default:
      return null;
  }
}

// ── File rotation, writing, reading, clearing ────────────────────────────────

function rotatedPath(analyticsDir: string, index: number): string {
  return join(analyticsDir, `events.${index}.jsonl`);
}

const ROTATION_LOCK_STALE_MS = 5_000;

function acquireRotationLock(analyticsDir: string): string | null {
  const lockPath = join(analyticsDir, ".rotate.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
      return lockPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return null;
      if (attempt === 0) {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > ROTATION_LOCK_STALE_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          // Lock vanished between EEXIST and stat; retry once
          continue;
        }
      }
      return null;
    }
  }
  return null;
}

function rotateAnalyticsFilesIfNeeded(
  analyticsDir: string,
  eventsPath: string,
  incomingBytes: number,
  maxFileBytes: number,
  maxRotatedFiles: number,
): void {
  if (!existsSync(eventsPath)) return;
  let size = 0;
  try {
    size = statSync(eventsPath).size;
  } catch {
    return;
  }
  if (size + incomingBytes <= maxFileBytes && size < maxFileBytes) return;

  const lockPath = acquireRotationLock(analyticsDir);
  if (!lockPath) return;

  try {
    // Re-check size after acquiring the lock so concurrent daemon + TUI writers never double-rotate
    if (!existsSync(eventsPath)) return;
    let lockedSize = 0;
    try {
      lockedSize = statSync(eventsPath).size;
    } catch {
      return;
    }
    if (lockedSize + incomingBytes <= maxFileBytes && lockedSize < maxFileBytes) return;

    // Delete oldest rotated file
    const oldest = rotatedPath(analyticsDir, maxRotatedFiles);
    if (existsSync(oldest)) {
      try {
        unlinkSync(oldest);
      } catch {
        // ignore
      }
    }

    // Shift events.(i-1).jsonl -> events.i.jsonl
    for (let i = maxRotatedFiles - 1; i >= 1; i--) {
      const src = rotatedPath(analyticsDir, i);
      const dst = rotatedPath(analyticsDir, i + 1);
      if (existsSync(src)) {
        try {
          renameSync(src, dst);
        } catch {
          // ignore
        }
      }
    }

    // Move active events.jsonl -> events.1.jsonl
    if (existsSync(eventsPath)) {
      try {
        renameSync(eventsPath, rotatedPath(analyticsDir, 1));
      } catch {
        // ignore
      }
    }
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Best-effort local analytics recorder. Never throws and never blocks caller logic.
 * Returns the sanitized event if written, or null if disabled/invalid/failed.
 */
export function recordAnalyticsEvent(
  input: AnalyticsEventInput,
  options?: RecordAnalyticsOptions,
): AnalyticsEvent | null {
  try {
    const home = options?.hq2Home ?? getHq2Home();
    if (
      !isAnalyticsEnabled({
        hq2Home: home,
        configEnabled: options?.configEnabled,
        env: options?.env,
      })
    ) {
      return null;
    }

    const sanitized = sanitizeAnalyticsEvent(input, home);
    if (!sanitized) return null;

    const paths = getHq2Paths(home);
    mkdirSync(paths.analyticsDir, { recursive: true, mode: 0o700 });

    const line = `${JSON.stringify(sanitized)}\n`;
    const maxFileBytes = options?.maxFileBytes ?? ANALYTICS_MAX_FILE_BYTES;
    const maxRotatedFiles = options?.maxRotatedFiles ?? ANALYTICS_MAX_ROTATED_FILES;

    rotateAnalyticsFilesIfNeeded(
      paths.analyticsDir,
      paths.analyticsEventsPath,
      Buffer.byteLength(line, "utf8"),
      maxFileBytes,
      maxRotatedFiles,
    );

    appendFileSync(paths.analyticsEventsPath, line, { encoding: "utf8", mode: 0o600 });
    return sanitized;
  } catch {
    return null;
  }
}

/**
 * Reads all analytics events across rotated files (`events.5.jsonl` .. `events.1.jsonl` .. `events.jsonl`)
 * in chronological file order, skipping corrupt lines.
 */
export function readAnalyticsEvents(
  hq2Home = getHq2Home(),
  options?: { maxRotatedFiles?: number; sinceMs?: number; untilMs?: number },
): AnalyticsEvent[] {
  const paths = getHq2Paths(hq2Home);
  const maxRotated = options?.maxRotatedFiles ?? ANALYTICS_MAX_ROTATED_FILES;
  const files: string[] = [];
  for (let i = maxRotated; i >= 1; i--) {
    files.push(rotatedPath(paths.analyticsDir, i));
  }
  files.push(paths.analyticsEventsPath);

  const out: AnalyticsEvent[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as AnalyticsEvent;
        if (!parsed || typeof parsed !== "object" || parsed.v !== ANALYTICS_SCHEMA_VERSION) continue;
        const tsMs = Date.parse(parsed.ts);
        if (!Number.isFinite(tsMs)) continue;
        if (options?.sinceMs !== undefined && tsMs < options.sinceMs) continue;
        if (options?.untilMs !== undefined && tsMs > options.untilMs) continue;
        out.push(parsed);
      } catch {
        // skip corrupt line
      }
    }
  }
  return out;
}

export function clearAnalyticsData(
  hq2Home = getHq2Home(),
  options?: { maxRotatedFiles?: number },
): { removedFiles: number } {
  const paths = getHq2Paths(hq2Home);
  const maxRotated = options?.maxRotatedFiles ?? ANALYTICS_MAX_ROTATED_FILES;
  const targets = [paths.analyticsEventsPath, getAnalyticsSaltPath(hq2Home)];
  for (let i = 1; i <= maxRotated; i++) {
    targets.push(rotatedPath(paths.analyticsDir, i));
  }
  let removedFiles = 0;
  for (const file of targets) {
    if (!existsSync(file)) continue;
    try {
      unlinkSync(file);
      removedFiles += 1;
    } catch {
      // ignore
    }
  }
  saltCache.delete(getAnalyticsSaltPath(hq2Home));
  return { removedFiles };
}

// ── Reporter & Aggregation ───────────────────────────────────────────────────

export interface PercentilesSummary {
  count: number;
  p50Ms: number | null;
  p90Ms: number | null;
}

export interface ViewUsageSummary {
  view: AnalyticsViewKind;
  opens: number;
  totalDwellMs: number;
  medianDwellMs: number | null;
}

export interface CommandUsageSummary {
  kind: AnalyticsCommandKind;
  command: string;
  count: number;
}

export interface RequestKindSummary {
  requestKind: AnalyticsRequestKind;
  appeared: number;
  opened: number;
  answered: number;
  withdrawn: number;
  waitMs: PercentilesSummary;
  openToAnswerMs: PercentilesSummary;
  outcomes: Record<string, number>;
}

export interface TrendMetric {
  current: number | null;
  previous: number | null;
  delta: number | null;
  pctChange: number | null;
}

export interface AnalyticsPeriodSummary {
  startIso: string;
  endIso: string;
  days: number;
  activeDays: number;
  totalEvents: number;
  uiSessions: {
    redesign: { starts: number; ends: number; totalDwellMs: number };
    classic: { starts: number; ends: number; totalDwellMs: number };
  };
  features: {
    views: ViewUsageSummary[];
    topCommands: CommandUsageSummary[];
    unusedKnownFeatures: string[];
  };
  requests: {
    appeared: number;
    opened: number;
    answered: number;
    withdrawn: number;
    waitMs: PercentilesSummary;
    openToAnswerMs: PercentilesSummary;
    byKind: RequestKindSummary[];
  };
  messaging: {
    total: number;
    direct: number;
    thread: number;
    immediate: number;
    steered: number;
    queued: number;
    replyMs: PercentilesSummary;
  };
  helpers: {
    spawned: number;
    completed: number;
    failed: number;
    stopped: number;
    interrupted: number;
    done: number;
    worktreesRemoved: number;
    worktreesKept: number;
    durationMs: PercentilesSummary;
    byHarness: Record<string, number>;
  };
  daemon: {
    starts: number;
    restarts: number;
    shutdowns: number;
    startupDurationMs: PercentilesSummary;
    avgSessionCount: number | null;
  };
  teleport: {
    started: number;
    completed: number;
    failed: number;
    durationMs: PercentilesSummary;
  };
  friction: {
    total: number;
    slowSends: { count: number; failed: number; waitMs: PercentilesSummary };
    abandonedDialogs: { count: number; medianDwellMs: number | null; byDialog: Array<{ dialog: string; count: number }> };
    noopKeys: { count: number; totalPresses: number; top: Array<{ key: string; view: string; count: number }> };
    toasts: { count: number; byCategory: Array<{ category: string; count: number }> };
  };
}

export interface AnalyticsReport {
  generatedAt: string;
  days: number;
  analyticsEnabled?: boolean;
  analyticsSource?: "env" | "config" | "default";
  totalStoredEvents?: number;
  current: AnalyticsPeriodSummary;
  previous: AnalyticsPeriodSummary;
  trends: {
    activeDays: TrendMetric;
    totalEvents: TrendMetric;
    messagesSent: TrendMetric;
    requestsAnswered: TrendMetric;
    helpersSpawned: TrendMetric;
    frictionTotal: TrendMetric;
    requestWaitP50Ms: TrendMetric;
    replyP50Ms: TrendMetric;
  };
}

const KNOWN_TRACKED_FEATURES: Array<{ label: string; check: (events: AnalyticsEvent[]) => boolean }> = [
  { label: "view:activity", check: (ev) => ev.some((e) => e.type === "nav.view" && e.view === "activity") },
  { label: "view:assistant", check: (ev) => ev.some((e) => e.type === "nav.view" && e.view === "assistant") },
  { label: "view:team", check: (ev) => ev.some((e) => e.type === "nav.view" && e.view === "team") },
  { label: "view:group", check: (ev) => ev.some((e) => e.type === "nav.view" && e.view === "group") },
  { label: "view:team:thread", check: (ev) => ev.some((e) => e.type === "nav.view" && e.view === "team:thread") },
  { label: "view:team:agents", check: (ev) => ev.some((e) => e.type === "nav.view" && e.view === "team:agents") },
  { label: "view:team:artifacts", check: (ev) => ev.some((e) => e.type === "nav.view" && e.view === "team:artifacts") },
  { label: "command:/review", check: (ev) => ev.some((e) => e.type === "nav.command" && e.kind === "slash" && e.command === "/review") },
  { label: "command:/team", check: (ev) => ev.some((e) => e.type === "nav.command" && e.kind === "slash" && e.command === "/team") },
  { label: "command:/ide2", check: (ev) => ev.some((e) => e.type === "nav.command" && e.kind === "slash" && e.command === "/ide2") },
  { label: "palette", check: (ev) => ev.some((e) => e.type === "nav.command" && e.kind === "palette") },
  { label: "helpers", check: (ev) => ev.some((e) => e.type === "helper.lifecycle") },
];

export function computePercentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return Math.round(sorted[0]!);
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return Math.round(sorted[lo]!);
  const frac = idx - lo;
  return Math.round(sorted[lo]! * (1 - frac) + sorted[hi]! * frac);
}

function summarizePercentiles(values: number[]): PercentilesSummary {
  return {
    count: values.length,
    p50Ms: computePercentile(values, 0.5),
    p90Ms: computePercentile(values, 0.9),
  };
}

function summarizePeriod(
  events: AnalyticsEvent[],
  startMs: number,
  endMs: number,
  days: number,
): AnalyticsPeriodSummary {
  const activeDaySet = new Set<string>();
  const uiSessions = {
    redesign: { starts: 0, ends: 0, totalDwellMs: 0 },
    classic: { starts: 0, ends: 0, totalDwellMs: 0 },
  };

  const viewMap = new Map<AnalyticsViewKind, { opens: number; dwells: number[] }>();
  const cmdMap = new Map<string, { kind: AnalyticsCommandKind; command: string; count: number }>();

  const reqWaitAll: number[] = [];
  const reqOpenAnswerAll: number[] = [];
  let reqAppeared = 0;
  let reqOpened = 0;
  let reqAnswered = 0;
  let reqWithdrawn = 0;
  const reqKindMap = new Map<
    AnalyticsRequestKind,
    {
      appeared: number;
      opened: number;
      answered: number;
      withdrawn: number;
      waits: number[];
      openToAnswers: number[];
      outcomes: Record<string, number>;
    }
  >();

  let msgDirect = 0;
  let msgThread = 0;
  let msgImmediate = 0;
  let msgSteered = 0;
  let msgQueued = 0;
  const replyTimes: number[] = [];

  let helperSpawned = 0;
  let helperCompleted = 0;
  let helperFailed = 0;
  let helperStopped = 0;
  let helperInterrupted = 0;
  let helperDone = 0;
  let worktreesRemoved = 0;
  let worktreesKept = 0;
  const helperDurations: number[] = [];
  const helperByHarness: Record<string, number> = {};

  let daemonStarts = 0;
  let daemonRestarts = 0;
  let daemonShutdowns = 0;
  const daemonStartupDurations: number[] = [];
  const daemonSessionCounts: number[] = [];

  let teleportStarted = 0;
  let teleportCompleted = 0;
  let teleportFailed = 0;
  const teleportDurations: number[] = [];

  const slowSendWaits: number[] = [];
  let slowSendFailed = 0;

  const abandonedDwells: number[] = [];
  const abandonedByDialog = new Map<string, number>();

  let noopKeyEvents = 0;
  let noopKeyPresses = 0;
  const noopByPair = new Map<string, { key: string; view: string; count: number }>();

  let toastCount = 0;
  const toastByCategory = new Map<string, number>();

  for (const ev of events) {
    const dayKey = ev.ts.slice(0, 10);
    activeDaySet.add(dayKey);

    switch (ev.type) {
      case "ui.session": {
        const bucket = uiSessions[ev.ui];
        if (ev.action === "start") bucket.starts += 1;
        if (ev.action === "end") {
          bucket.ends += 1;
          if (typeof ev.dwellMs === "number") bucket.totalDwellMs += ev.dwellMs;
        }
        break;
      }

      case "nav.view": {
        const cur = viewMap.get(ev.view) ?? { opens: 0, dwells: [] };
        cur.opens += 1;
        if (typeof ev.dwellMs === "number") cur.dwells.push(ev.dwellMs);
        viewMap.set(ev.view, cur);
        break;
      }

      case "nav.command": {
        const key = `${ev.kind}:${ev.command}`;
        const cur = cmdMap.get(key) ?? { kind: ev.kind, command: ev.command, count: 0 };
        cur.count += 1;
        cmdMap.set(key, cur);
        break;
      }

      case "request.lifecycle": {
        const cur = reqKindMap.get(ev.requestKind) ?? {
          appeared: 0,
          opened: 0,
          answered: 0,
          withdrawn: 0,
          waits: [],
          openToAnswers: [],
          outcomes: {},
        };
        if (ev.stage === "appeared") {
          reqAppeared += 1;
          cur.appeared += 1;
        } else if (ev.stage === "opened") {
          reqOpened += 1;
          cur.opened += 1;
        } else if (ev.stage === "withdrawn") {
          reqWithdrawn += 1;
          cur.withdrawn += 1;
        } else if (ev.stage === "answered") {
          reqAnswered += 1;
          cur.answered += 1;
          if (typeof ev.waitMs === "number") {
            reqWaitAll.push(ev.waitMs);
            cur.waits.push(ev.waitMs);
          }
          if (typeof ev.openToAnswerMs === "number") {
            reqOpenAnswerAll.push(ev.openToAnswerMs);
            cur.openToAnswers.push(ev.openToAnswerMs);
          }
          if (ev.outcome) {
            cur.outcomes[ev.outcome] = (cur.outcomes[ev.outcome] ?? 0) + 1;
          }
        }
        reqKindMap.set(ev.requestKind, cur);
        break;
      }

      case "message.sent": {
        // Count human-initiated messages only (exclude peer/system traffic from human totals)
        if (ev.source !== undefined && ev.source !== "human") break;
        if (ev.channel === "direct") msgDirect += 1;
        else msgThread += 1;
        if (ev.delivery === "immediate") msgImmediate += 1;
        else if (ev.delivery === "steered") msgSteered += 1;
        else msgQueued += 1;
        if (typeof ev.replyMs === "number") replyTimes.push(ev.replyMs);
        break;
      }

      case "message.reply": {
        if (typeof ev.replyMs === "number") replyTimes.push(ev.replyMs);
        break;
      }

      case "helper.lifecycle": {
        if (ev.stage === "spawned") {
          helperSpawned += 1;
          helperByHarness[ev.harness] = (helperByHarness[ev.harness] ?? 0) + 1;
        } else if (ev.stage === "completed") {
          helperCompleted += 1;
        } else if (ev.stage === "failed") {
          helperFailed += 1;
        } else if (ev.stage === "stopped") {
          helperStopped += 1;
        } else if (ev.stage === "interrupted") {
          helperInterrupted += 1;
        } else if (ev.stage === "done") {
          helperDone += 1;
          if (ev.removedWorktree === true) worktreesRemoved += 1;
          else if (ev.removedWorktree === false) worktreesKept += 1;
        }
        if (typeof ev.durationMs === "number") helperDurations.push(ev.durationMs);
        break;
      }

      case "daemon.lifecycle": {
        if (ev.stage === "started") {
          daemonStarts += 1;
          if (typeof ev.durationMs === "number") daemonStartupDurations.push(ev.durationMs);
          if (typeof ev.sessionCount === "number") daemonSessionCounts.push(ev.sessionCount);
        } else if (ev.stage === "restarted") {
          daemonRestarts += 1;
          if (typeof ev.durationMs === "number") daemonStartupDurations.push(ev.durationMs);
          if (typeof ev.sessionCount === "number") daemonSessionCounts.push(ev.sessionCount);
        } else if (ev.stage === "shutdown") {
          daemonShutdowns += 1;
        }
        break;
      }

      case "teleport.lifecycle": {
        if (ev.stage === "started") teleportStarted += 1;
        else if (ev.stage === "completed") teleportCompleted += 1;
        else if (ev.stage === "failed") teleportFailed += 1;
        if (typeof ev.durationMs === "number") teleportDurations.push(ev.durationMs);
        break;
      }

      case "friction.slow_send": {
        slowSendWaits.push(ev.waitMs);
        if (ev.failed) slowSendFailed += 1;
        break;
      }

      case "friction.dialog_abandoned": {
        abandonedDwells.push(ev.dwellMs);
        abandonedByDialog.set(ev.dialog, (abandonedByDialog.get(ev.dialog) ?? 0) + 1);
        break;
      }

      case "friction.noop_key": {
        noopKeyEvents += 1;
        noopKeyPresses += ev.repeatCount;
        const pairKey = `${ev.key}@${ev.view}`;
        const cur = noopByPair.get(pairKey) ?? { key: ev.key, view: ev.view, count: 0 };
        cur.count += ev.repeatCount;
        noopByPair.set(pairKey, cur);
        break;
      }

      case "friction.toast": {
        toastCount += 1;
        toastByCategory.set(ev.category, (toastByCategory.get(ev.category) ?? 0) + 1);
        break;
      }
    }
  }

  const views: ViewUsageSummary[] = [...viewMap.entries()]
    .map(([view, data]) => ({
      view,
      opens: data.opens,
      totalDwellMs: data.dwells.reduce((a, b) => a + b, 0),
      medianDwellMs: computePercentile(data.dwells, 0.5),
    }))
    .sort((a, b) => b.opens - a.opens || b.totalDwellMs - a.totalDwellMs);

  const topCommands: CommandUsageSummary[] = [...cmdMap.values()].sort(
    (a, b) => b.count - a.count || a.command.localeCompare(b.command),
  );

  const unusedKnownFeatures = KNOWN_TRACKED_FEATURES.filter((f) => !f.check(events)).map((f) => f.label);

  const byKind: RequestKindSummary[] = [...reqKindMap.entries()]
    .map(([requestKind, data]) => ({
      requestKind,
      appeared: data.appeared,
      opened: data.opened,
      answered: data.answered,
      withdrawn: data.withdrawn,
      waitMs: summarizePercentiles(data.waits),
      openToAnswerMs: summarizePercentiles(data.openToAnswers),
      outcomes: data.outcomes,
    }))
    .sort((a, b) => b.appeared + b.answered - (a.appeared + a.answered));

  const avgSessionCount =
    daemonSessionCounts.length > 0
      ? Math.round((daemonSessionCounts.reduce((a, b) => a + b, 0) / daemonSessionCounts.length) * 10) / 10
      : null;

  const frictionTotal = slowSendWaits.length + abandonedDwells.length + noopKeyEvents + toastCount;

  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    days,
    activeDays: activeDaySet.size,
    totalEvents: events.length,
    uiSessions,
    features: {
      views,
      topCommands,
      unusedKnownFeatures,
    },
    requests: {
      appeared: reqAppeared,
      opened: reqOpened,
      answered: reqAnswered,
      withdrawn: reqWithdrawn,
      waitMs: summarizePercentiles(reqWaitAll),
      openToAnswerMs: summarizePercentiles(reqOpenAnswerAll),
      byKind,
    },
    messaging: {
      total: msgDirect + msgThread,
      direct: msgDirect,
      thread: msgThread,
      immediate: msgImmediate,
      steered: msgSteered,
      queued: msgQueued,
      replyMs: summarizePercentiles(replyTimes),
    },
    helpers: {
      spawned: helperSpawned,
      completed: helperCompleted,
      failed: helperFailed,
      stopped: helperStopped,
      interrupted: helperInterrupted,
      done: helperDone,
      worktreesRemoved,
      worktreesKept,
      durationMs: summarizePercentiles(helperDurations),
      byHarness: helperByHarness,
    },
    daemon: {
      starts: daemonStarts,
      restarts: daemonRestarts,
      shutdowns: daemonShutdowns,
      startupDurationMs: summarizePercentiles(daemonStartupDurations),
      avgSessionCount,
    },
    teleport: {
      started: teleportStarted,
      completed: teleportCompleted,
      failed: teleportFailed,
      durationMs: summarizePercentiles(teleportDurations),
    },
    friction: {
      total: frictionTotal,
      slowSends: {
        count: slowSendWaits.length,
        failed: slowSendFailed,
        waitMs: summarizePercentiles(slowSendWaits),
      },
      abandonedDialogs: {
        count: abandonedDwells.length,
        medianDwellMs: computePercentile(abandonedDwells, 0.5),
        byDialog: [...abandonedByDialog.entries()]
          .map(([dialog, count]) => ({ dialog, count }))
          .sort((a, b) => b.count - a.count),
      },
      noopKeys: {
        count: noopKeyEvents,
        totalPresses: noopKeyPresses,
        top: [...noopByPair.values()].sort((a, b) => b.count - a.count).slice(0, 10),
      },
      toasts: {
        count: toastCount,
        byCategory: [...toastByCategory.entries()]
          .map(([category, count]) => ({ category, count }))
          .sort((a, b) => b.count - a.count),
      },
    },
  };
}

function buildTrend(current: number | null, previous: number | null): TrendMetric {
  if (current === null || previous === null) {
    return { current, previous, delta: null, pctChange: null };
  }
  const delta = current - previous;
  const pctChange = previous === 0 ? (current === 0 ? 0 : null) : Math.round((delta / previous) * 100);
  return { current, previous, delta, pctChange };
}

export function generateAnalyticsReport(
  hq2Home = getHq2Home(),
  options?: { days?: number; now?: Date },
): AnalyticsReport {
  const days = Math.max(1, Math.min(365, Math.round(options?.days ?? 7)));
  const nowDate = options?.now ?? new Date();
  const endMs = nowDate.getTime();
  const windowMs = days * 24 * 60 * 60 * 1000;
  const currentStartMs = endMs - windowMs;
  const prevStartMs = currentStartMs - windowMs;

  const allStoredEvents = readAnalyticsEvents(hq2Home);
  const status = getAnalyticsStatus({ hq2Home });
  const currentEvents: AnalyticsEvent[] = [];
  const previousEvents: AnalyticsEvent[] = [];

  for (const ev of allStoredEvents) {
    const t = Date.parse(ev.ts);
    if (t >= currentStartMs && t <= endMs) {
      currentEvents.push(ev);
    } else if (t >= prevStartMs && t < currentStartMs) {
      previousEvents.push(ev);
    }
  }

  const current = summarizePeriod(currentEvents, currentStartMs, endMs, days);
  const previous = summarizePeriod(previousEvents, prevStartMs, currentStartMs, days);

  return {
    generatedAt: nowDate.toISOString(),
    days,
    analyticsEnabled: status.enabled,
    analyticsSource: status.source,
    totalStoredEvents: allStoredEvents.length,
    current,
    previous,
    trends: {
      activeDays: buildTrend(current.activeDays, previous.activeDays),
      totalEvents: buildTrend(current.totalEvents, previous.totalEvents),
      messagesSent: buildTrend(current.messaging.total, previous.messaging.total),
      requestsAnswered: buildTrend(current.requests.answered, previous.requests.answered),
      helpersSpawned: buildTrend(current.helpers.spawned, previous.helpers.spawned),
      frictionTotal: buildTrend(current.friction.total, previous.friction.total),
      requestWaitP50Ms: buildTrend(current.requests.waitMs.p50Ms, previous.requests.waitMs.p50Ms),
      replyP50Ms: buildTrend(current.messaging.replyMs.p50Ms, previous.messaging.replyMs.p50Ms),
    },
  };
}

function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function formatPct(part: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.round((part / total) * 100)}%`;
}

function formatTrendLine(label: string, trend: TrendMetric, isMs = false): string {
  const curStr = isMs ? formatDurationMs(trend.current) : trend.current === null ? "—" : String(trend.current);
  const prevStr = isMs ? formatDurationMs(trend.previous) : trend.previous === null ? "—" : String(trend.previous);
  if (trend.delta === null) {
    return `  ${label.padEnd(22)} ${curStr} (prev: ${prevStr})`;
  }
  const sign = trend.delta > 0 ? "+" : "";
  const deltaStr = isMs
    ? `${trend.delta >= 0 ? "+" : "-"}${formatDurationMs(Math.abs(trend.delta))}`
    : `${sign}${trend.delta}`;
  const pctStr = trend.pctChange !== null ? ` (${trend.pctChange >= 0 ? "+" : ""}${trend.pctChange}%)` : "";
  return `  ${label.padEnd(22)} ${curStr} vs ${prevStr}  [${deltaStr}${pctStr}]`;
}

export function formatAnalyticsReport(report: AnalyticsReport): string {
  const c = report.current;
  const lines: string[] = [];

  lines.push(`hq2 Local Analytics Report (last ${report.days} day${report.days === 1 ? "" : "s"})`);
  lines.push(`Window: ${c.startIso.slice(0, 10)} → ${c.endIso.slice(0, 10)}`);
  lines.push("");

  if (c.totalEvents === 0 && report.previous.totalEvents === 0 && (report.totalStoredEvents ?? 0) === 0) {
    if (report.analyticsEnabled === false) {
      const reason =
        report.analyticsSource === "env"
          ? "disabled by HQ2_ANALYTICS"
          : "local analytics is currently off — run `hq2 analytics on` to enable";
      lines.push(`No events yet (${reason}).`);
    } else {
      lines.push("No events yet (is analytics off? Run `hq2 analytics status` to check).");
    }
    return lines.join("\n");
  }

  // 1. Overview
  lines.push("Overview");
  lines.push(`  Active days:           ${c.activeDays} / ${c.days}`);
  lines.push(`  Total events:          ${c.totalEvents}`);
  const totalUiStarts = c.uiSessions.redesign.starts + c.uiSessions.classic.starts;
  lines.push(
    `  UI sessions:           redesign ${c.uiSessions.redesign.starts} (${formatPct(c.uiSessions.redesign.starts, totalUiStarts)}, dwell ${formatDurationMs(c.uiSessions.redesign.totalDwellMs)}) · classic ${c.uiSessions.classic.starts} (${formatPct(c.uiSessions.classic.starts, totalUiStarts)}, dwell ${formatDurationMs(c.uiSessions.classic.totalDwellMs)})`,
  );
  lines.push("");

  // 2. Most Used & Unused Features
  lines.push("Most Used & Unused Features");
  if (c.features.views.length === 0) {
    lines.push("  Views:                 (no view events)");
  } else {
    lines.push("  Views:");
    for (const v of c.features.views.slice(0, 8)) {
      lines.push(
        `    ${v.view.padEnd(22)} ${String(v.opens).padStart(4)} opens · total ${formatDurationMs(v.totalDwellMs)} · p50 ${formatDurationMs(v.medianDwellMs)}`,
      );
    }
  }
  if (c.features.topCommands.length === 0) {
    lines.push("  Top commands:          (no command events)");
  } else {
    lines.push("  Top commands:");
    for (const cmd of c.features.topCommands.slice(0, 10)) {
      lines.push(`    ${`${cmd.kind}:${cmd.command}`.padEnd(28)} ${cmd.count}`);
    }
  }
  if (c.features.unusedKnownFeatures.length > 0) {
    lines.push(`  Unused known features: ${c.features.unusedKnownFeatures.join(", ")}`);
  } else {
    lines.push("  Unused known features: (none)");
  }
  lines.push("");

  // 3. Requests & Wait Times
  lines.push("Requests & Wait Times");
  lines.push(
    `  Totals:                appeared ${c.requests.appeared} · opened ${c.requests.opened} · answered ${c.requests.answered}${c.requests.withdrawn > 0 ? ` · withdrawn ${c.requests.withdrawn}` : ""}`,
  );
  lines.push(
    `  Wait time (all):       p50 ${formatDurationMs(c.requests.waitMs.p50Ms)} · p90 ${formatDurationMs(c.requests.waitMs.p90Ms)} (n=${c.requests.waitMs.count})`,
  );
  if (c.requests.openToAnswerMs.count > 0) {
    lines.push(
      `  Open → answer (all):   p50 ${formatDurationMs(c.requests.openToAnswerMs.p50Ms)} · p90 ${formatDurationMs(c.requests.openToAnswerMs.p90Ms)} (n=${c.requests.openToAnswerMs.count})`,
    );
  }
  for (const rk of c.requests.byKind) {
    lines.push(
      `    ${rk.requestKind.padEnd(18)} appeared ${rk.appeared} · opened ${rk.opened} · answered ${rk.answered} · wait p50 ${formatDurationMs(rk.waitMs.p50Ms)} / p90 ${formatDurationMs(rk.waitMs.p90Ms)}`,
    );
  }
  lines.push("");

  // 4. Messaging & Replies
  lines.push("Messaging & Replies");
  lines.push(
    `  Messages sent:         ${c.messaging.total} (direct ${c.messaging.direct} · thread ${c.messaging.thread})`,
  );
  lines.push(
    `  Delivery split:        immediate ${c.messaging.immediate} (${formatPct(c.messaging.immediate, c.messaging.total)}) · steered ${c.messaging.steered} (${formatPct(c.messaging.steered, c.messaging.total)}) · queued ${c.messaging.queued} (${formatPct(c.messaging.queued, c.messaging.total)})`,
  );
  lines.push(
    `  Reply time:            p50 ${formatDurationMs(c.messaging.replyMs.p50Ms)} · p90 ${formatDurationMs(c.messaging.replyMs.p90Ms)} (n=${c.messaging.replyMs.count})`,
  );
  lines.push("");

  // 5. Helpers & Restarts
  lines.push("Helpers & Restarts");
  lines.push(
    `  Helpers:               spawned ${c.helpers.spawned} · completed ${c.helpers.completed} · failed ${c.helpers.failed} · stopped ${c.helpers.stopped} · interrupted ${c.helpers.interrupted} · done ${c.helpers.done}`,
  );
  if (c.helpers.worktreesRemoved + c.helpers.worktreesKept > 0 || c.helpers.durationMs.count > 0) {
    lines.push(
      `  Helper details:        worktrees removed ${c.helpers.worktreesRemoved} · kept ${c.helpers.worktreesKept} · duration p50 ${formatDurationMs(c.helpers.durationMs.p50Ms)} / p90 ${formatDurationMs(c.helpers.durationMs.p90Ms)}`,
    );
  }
  lines.push(
    `  Daemon lifecycle:      starts ${c.daemon.starts} · restarts ${c.daemon.restarts} · shutdowns ${c.daemon.shutdowns} · startup p50 ${formatDurationMs(c.daemon.startupDurationMs.p50Ms)}${c.daemon.avgSessionCount !== null ? ` · avg sessions ${c.daemon.avgSessionCount}` : ""}`,
  );
  if (c.teleport.started + c.teleport.completed + c.teleport.failed > 0) {
    lines.push(
      `  Teleport:              started ${c.teleport.started} · completed ${c.teleport.completed} · failed ${c.teleport.failed} · p50 ${formatDurationMs(c.teleport.durationMs.p50Ms)}`,
    );
  }
  lines.push("");

  // 6. Friction Signals
  lines.push("Friction Signals");
  lines.push(`  Total signals:         ${c.friction.total}`);
  lines.push(
    `  Slow sends:            ${c.friction.slowSends.count} (failed ${c.friction.slowSends.failed}) · p50 ${formatDurationMs(c.friction.slowSends.waitMs.p50Ms)}`,
  );
  const topDialogs = c.friction.abandonedDialogs.byDialog
    .slice(0, 4)
    .map((d) => `${d.dialog}:${d.count}`)
    .join(", ");
  lines.push(
    `  Abandoned dialogs:     ${c.friction.abandonedDialogs.count} · p50 dwell ${formatDurationMs(c.friction.abandonedDialogs.medianDwellMs)}${topDialogs ? ` (${topDialogs})` : ""}`,
  );
  const topNoops = c.friction.noopKeys.top
    .slice(0, 4)
    .map((k) => `${k.key}@${k.view}:${k.count}`)
    .join(", ");
  lines.push(
    `  Repeated no-op keys:   ${c.friction.noopKeys.count} bursts (${c.friction.noopKeys.totalPresses} presses)${topNoops ? ` (${topNoops})` : ""}`,
  );
  const topToasts = c.friction.toasts.byCategory
    .slice(0, 5)
    .map((t) => `${t.category}:${t.count}`)
    .join(", ");
  lines.push(`  Warn/error toasts:     ${c.friction.toasts.count}${topToasts ? ` (${topToasts})` : ""}`);
  lines.push("");

  // 7. Trends vs Previous Period
  lines.push(`Trends vs Previous ${report.days}-Day Period`);
  lines.push(formatTrendLine("Active days", report.trends.activeDays));
  lines.push(formatTrendLine("Total events", report.trends.totalEvents));
  lines.push(formatTrendLine("Messages sent", report.trends.messagesSent));
  lines.push(formatTrendLine("Requests answered", report.trends.requestsAnswered));
  lines.push(formatTrendLine("Helpers spawned", report.trends.helpersSpawned));
  lines.push(formatTrendLine("Friction signals", report.trends.frictionTotal));
  lines.push(formatTrendLine("Request wait p50", report.trends.requestWaitP50Ms, true));
  lines.push(formatTrendLine("Reply time p50", report.trends.replyP50Ms, true));

  return lines.join("\n");
}
