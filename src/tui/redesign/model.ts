import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  DaemonSnapshot,
  PendingInteraction,
  SessionTranscriptSnapshot,
  Team,
} from "../../shared/protocol.js";
import type { ArtifactSummary } from "../../shared/artifacts.js";
import {
  createEmptyWorkspaceState,
  groupConversationId,
  resolveConversationPointPerson,
  resolveGroupMemberSessions,
  standaloneConversationId,
  teamConversationId,
  type GroupChat,
  type WorkspaceState,
} from "../../shared/workspace.js";
import { extractMentions, normalizeChannel } from "../../daemon/board-router.js";

export type WorkspaceNavTarget =
  | { kind: "activity" }
  | { kind: "assistant" }
  | { kind: "team"; teamId: string }
  | { kind: "group"; groupId: string }
  | { kind: "standalone"; sessionId: string }
  | { kind: "session"; sessionId: string; returnTo: WorkspaceNavTarget };

export type SidePanelState =
  | null
  | { kind: "thread"; threadId: string }
  | { kind: "agents" }
  | { kind: "artifacts" };

export type FocusRegion = "sidebar" | "main" | "panel" | "composer" | "panel-composer";

export interface DraftEntry {
  text: string;
  scrollOffset: number;
}

export interface ResponsiveLayout {
  tooSmall: boolean;
  showSidebar: boolean;
  sidebarWidth: number;
  showMain: boolean;
  mainWidth: number;
  showPanel: boolean;
  panelWidth: number;
  narrowMode: boolean;
}

/**
 * Exact responsive width calculation per spec §3.14:
 * - < 80x24: clean resize notice (drafts & selection kept).
 * - 160+: Sidebar (24) + Main + optional single-column Panel (50).
 * - 120–159: Sidebar (22) + Main; when a Panel opens, Sidebar folds (unless explicitly revealed via Tab/Ctrl+K) -> Main (62) + Panel (rest).
 * - 80–119: 1 column — Sidebar (when revealed), OR Panel (when open, with back link), OR Main.
 */
export function computeResponsiveLayout(
  columns: number,
  rows: number,
  hasPanel: boolean,
  sidebarRevealed: boolean,
): ResponsiveLayout {
  if (columns < 80 || rows < 24) {
    return {
      tooSmall: true,
      showSidebar: false,
      sidebarWidth: 0,
      showMain: false,
      mainWidth: 0,
      showPanel: false,
      panelWidth: 0,
      narrowMode: true,
    };
  }

  if (columns >= 160) {
    const sidebarWidth = 24;
    if (hasPanel) {
      const panelWidth = Math.min(54, Math.max(46, Math.floor(columns * 0.31)));
      const mainWidth = Math.max(40, columns - sidebarWidth - panelWidth - 2);
      return {
        tooSmall: false,
        showSidebar: true,
        sidebarWidth,
        showMain: true,
        mainWidth,
        showPanel: true,
        panelWidth,
        narrowMode: false,
      };
    }
    return {
      tooSmall: false,
      showSidebar: true,
      sidebarWidth,
      showMain: true,
      mainWidth: columns - sidebarWidth - 1,
      showPanel: false,
      panelWidth: 0,
      narrowMode: false,
    };
  }

  if (columns >= 120) {
    if (hasPanel && !sidebarRevealed) {
      const panelWidth = Math.min(58, Math.max(48, Math.floor(columns * 0.47)));
      const mainWidth = Math.max(44, columns - panelWidth - 1);
      return {
        tooSmall: false,
        showSidebar: false,
        sidebarWidth: 0,
        showMain: true,
        mainWidth,
        showPanel: true,
        panelWidth,
        narrowMode: false,
      };
    }
    const sidebarWidth = 22;
    if (hasPanel && sidebarRevealed) {
      // User tabbed to reveal the folded sidebar at 120: show Sidebar + Main (panel temporarily tucked)
      return {
        tooSmall: false,
        showSidebar: true,
        sidebarWidth,
        showMain: true,
        mainWidth: columns - sidebarWidth - 1,
        showPanel: false,
        panelWidth: 0,
        narrowMode: false,
      };
    }
    return {
      tooSmall: false,
      showSidebar: true,
      sidebarWidth,
      showMain: true,
      mainWidth: columns - sidebarWidth - 1,
      showPanel: false,
      panelWidth: 0,
      narrowMode: false,
    };
  }

  // 80–119 columns: 1 column drill-down
  if (sidebarRevealed) {
    return {
      tooSmall: false,
      showSidebar: true,
      sidebarWidth: columns,
      showMain: false,
      mainWidth: 0,
      showPanel: false,
      panelWidth: 0,
      narrowMode: true,
    };
  }
  if (hasPanel) {
    return {
      tooSmall: false,
      showSidebar: false,
      sidebarWidth: 0,
      showMain: false,
      mainWidth: 0,
      showPanel: true,
      panelWidth: columns,
      narrowMode: true,
    };
  }
  return {
    tooSmall: false,
    showSidebar: false,
    sidebarWidth: 0,
    showMain: true,
    mainWidth: columns,
    showPanel: false,
    panelWidth: 0,
    narrowMode: true,
  };
}

export function navTargetToConversationId(target: WorkspaceNavTarget): string | undefined {
  switch (target.kind) {
    case "team":
      return teamConversationId(target.teamId);
    case "group":
      return groupConversationId(target.groupId);
    case "standalone":
      return standaloneConversationId(target.sessionId);
    case "assistant":
      return "assistant";
    case "activity":
      return "activity";
    case "session":
      return navTargetToConversationId(target.returnTo);
  }
}

export function parseConversationIdToNavTarget(
  convId: string | undefined,
  snapshot: DaemonSnapshot,
  workspace: WorkspaceState,
): WorkspaceNavTarget | null {
  if (!convId) return null;
  if (convId === "activity") return { kind: "activity" };
  if (convId === "assistant") return { kind: "assistant" };
  if (convId.startsWith("team:")) {
    const id = convId.slice(5);
    if (snapshot.teams.some((t) => t.id === id)) return { kind: "team", teamId: id };
  }
  if (convId.startsWith("group:")) {
    const id = convId.slice(6);
    if (workspace.groups.some((g) => g.id === id)) return { kind: "group", groupId: id };
  }
  if (convId.startsWith("standalone:")) {
    const id = convId.slice(11);
    if (snapshot.sessions.some((s) => s.id === id && !s.teamId && s.kind !== "assistant")) {
      return { kind: "standalone", sessionId: id };
    }
  }
  return null;
}

/**
 * Spec §3.1 First screen:
 * Last accessible conversation -> else Activity if requests await -> else first team -> else first standalone -> else assistant/empty.
 */
export function resolveInitialNavTarget(
  snapshot: DaemonSnapshot,
  workspace: WorkspaceState,
  awaitingCount: number,
): WorkspaceNavTarget {
  const restored = parseConversationIdToNavTarget(workspace.lastConversationId, snapshot, workspace);
  if (restored) return restored;
  if (awaitingCount > 0) return { kind: "activity" };
  if (snapshot.teams.length > 0) return { kind: "team", teamId: snapshot.teams[0]!.id };
  const firstSolo = snapshot.sessions.find((s) => !s.teamId && s.kind !== "assistant");
  if (firstSolo) return { kind: "standalone", sessionId: firstSolo.id };
  return { kind: "assistant" };
}

export type ActivityItemKind =
  | "permission"
  | "question"
  | "decision"
  | "assistant_request"
  | "notify_auth"
  | "review"
  | "mention";

export interface ActivityItem {
  id: string;
  group: "awaiting" | "for_you";
  kind: ActivityItemKind;
  title: string;
  detail: string;
  authorLabel: string;
  placeLabel: string;
  createdAt: string;
  unread: boolean;
  /** Target to jump to when selected. */
  target: WorkspaceNavTarget;
  threadId?: string;
  sessionId?: string;
  interaction?: PendingInteraction;
  artifactRef?: string;
}

export function buildActivityItems(options: {
  snapshot: DaemonSnapshot;
  workspace?: WorkspaceState;
  threads: readonly BoardThreadSummary[];
  transcriptsBySession: ReadonlyMap<string, SessionTranscriptSnapshot>;
}): { awaiting: ActivityItem[]; forYou: ActivityItem[] } {
  const { snapshot, threads, transcriptsBySession } = options;
  const ws = options.workspace ?? createEmptyWorkspaceState();
  const readSet = new Set(ws.activityReadIds);
  const removedChannels = new Set(ws.removedGroupChannels.map((c) => normalizeChannel(c)));
  const teamsById = new Map(snapshot.teams.map((t) => [t.id, t]));
  const teamsByChannel = new Map(
    snapshot.teams.map((t) => [normalizeChannel(t.boardChannel), t]),
  );
  const groupsByChannel = new Map(
    ws.groups.map((g) => [normalizeChannel(g.boardChannel), g]),
  );

  const awaiting: ActivityItem[] = [];
  const forYou: ActivityItem[] = [];

  // 1. Live harness permission & question interactions across all sessions
  for (const session of snapshot.sessions) {
    const tr = transcriptsBySession.get(session.id);
    const pending = tr?.pendingInteraction;
    if (!pending) continue;
    const team = session.teamId ? teamsById.get(session.teamId) : undefined;
    const target: WorkspaceNavTarget =
      session.kind === "assistant"
        ? { kind: "assistant" }
        : team
          ? { kind: "team", teamId: team.id }
          : { kind: "standalone", sessionId: session.id };
    awaiting.push({
      id: `interaction:${session.id}:${pending.id}`,
      group: "awaiting",
      kind: pending.kind === "question" ? "question" : "permission",
      title: pending.title,
      detail: pending.detail ?? pending.toolName ?? "",
      authorLabel: session.name,
      placeLabel: team ? `#${team.name}` : session.kind === "assistant" ? "hq2" : session.name,
      createdAt: pending.requestedAt,
      unread: true,
      target,
      sessionId: session.id,
      interaction: pending,
    });
  }

  // 2. Assistant code-edit / bug-report requests
  const asst = snapshot.assistant;
  if (asst?.pendingCodeEditRequest) {
    const req = asst.pendingCodeEditRequest;
    awaiting.push({
      id: `asst-edit:${req.id}`,
      group: "awaiting",
      kind: "assistant_request",
      title: "Code edit request",
      detail: req.reason,
      authorLabel: "hq2",
      placeLabel: "hq2",
      createdAt: req.requestedAt,
      unread: true,
      target: { kind: "assistant" },
    });
  }
  if (asst?.pendingBugReportRequest) {
    const req = asst.pendingBugReportRequest;
    awaiting.push({
      id: `asst-bug:${req.id}`,
      group: "awaiting",
      kind: "assistant_request",
      title: `Bug report: ${req.title}`,
      detail: req.repo,
      authorLabel: "hq2",
      placeLabel: "hq2",
      createdAt: req.requestedAt,
      unread: true,
      target: { kind: "assistant" },
    });
  }

  // 3. Pending notification authorization requests
  for (const req of snapshot.pendingNotificationAuthRequests ?? []) {
    const session = snapshot.sessions.find((s) => s.id === req.sessionId);
    const team = session?.teamId ? teamsById.get(session.teamId) : undefined;
    awaiting.push({
      id: `notify-auth:${req.id}`,
      group: "awaiting",
      kind: "notify_auth",
      title: "Notification permission",
      detail: req.message,
      authorLabel: req.agentName,
      placeLabel: team ? `#${team.name}` : req.agentLabel,
      createdAt: req.requestedAt,
      unread: true,
      target: team
        ? { kind: "team", teamId: team.id }
        : { kind: "standalone", sessionId: req.sessionId },
      sessionId: req.sessionId,
    });
  }

  // 4. Open Board decisions/questions and mentions/review requests
  const vercelUser = snapshot.boardAuth?.vercelUser?.toLowerCase();
  for (const th of threads) {
    const chan = normalizeChannel(th.channel);
    if (removedChannels.has(chan)) continue;
    const team = teamsByChannel.get(chan);
    const group = groupsByChannel.get(chan);
    const target: WorkspaceNavTarget = team
      ? { kind: "team", teamId: team.id }
      : group
        ? { kind: "group", groupId: group.id }
        : snapshot.teams[0]
          ? { kind: "team", teamId: snapshot.teams[0]!.id }
          : { kind: "activity" };
    const placeLabel = team ? `#${team.name}` : group ? group.name : `#${chan}`;

    const isOpenDecision =
      th.labels?.status === "open" &&
      (th.labels?.request === "decision" || chan === "decisions");
    if (isOpenDecision) {
      awaiting.push({
        id: `decision:${th.id}`,
        group: "awaiting",
        kind: "decision",
        title: th.title,
        detail: th.preview,
        authorLabel: th.authorLabel,
        placeLabel,
        createdAt: th.updatedAt,
        unread: true,
        target,
        threadId: th.id,
      });
      continue;
    }

    if (!th.isHuman) {
      const lowerPreview = `${th.title} ${th.preview}`.toLowerCase();
      const mentionsUser =
        lowerPreview.includes("@you") ||
        (vercelUser !== undefined && lowerPreview.includes(`@${vercelUser}`));
      const isArtifactReview = Boolean(th.labels?.artifact) && mentionsUser;
      if (mentionsUser || th.unread) {
        const itemId = `board:${th.id}:${th.updatedAt}`;
        forYou.push({
          id: itemId,
          group: "for_you",
          kind: isArtifactReview ? "review" : "mention",
          title: th.title,
          detail: th.preview,
          authorLabel: th.authorLabel,
          placeLabel,
          createdAt: th.updatedAt,
          unread: !readSet.has(itemId),
          target,
          threadId: th.id,
          artifactRef: th.labels?.artifact,
        });
      }
    }
  }

  awaiting.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  forYou.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { awaiting, forYou };
}

export interface ComposerAudiencePreview {
  /** Destination label shown cleanly above/inside the composer (never faint). */
  label: string;
  /** Compact version for narrow terminals (< 66 cols). */
  compactLabel: string;
  /** Outside agents that will be invited as thread guests if sent. */
  guestInvites: Array<{ session: AgentSession; homeLabel: string }>;
  /** Highlight colour token name. */
  tone: "default" | "focus" | "warn";
}

export function resolveComposerAudience(options: {
  target: WorkspaceNavTarget;
  draft: string;
  isThread: boolean;
  snapshot: DaemonSnapshot;
  workspace: WorkspaceState;
  answeringLabel?: string;
}): ComposerAudiencePreview {
  const { target, draft, isThread, snapshot, workspace, answeringLabel } = options;

  if (answeringLabel) {
    return {
      label: answeringLabel,
      compactLabel: answeringLabel,
      guestInvites: [],
      tone: "warn",
    };
  }

  if (target.kind === "assistant") {
    return {
      label: "Message hq2",
      compactLabel: "Message hq2",
      guestInvites: [],
      tone: "default",
    };
  }

  if (target.kind === "session") {
    const s = snapshot.sessions.find((x) => x.id === target.sessionId);
    const name = s?.name ?? target.sessionId;
    const busy = s?.status === "working";
    const label = busy
      ? `Message ${name} (queues until turn ends · session only)`
      : `Message ${name} (session only)`;
    return {
      label,
      compactLabel: busy ? `Queue → ${name}` : `Message ${name}`,
      guestInvites: [],
      tone: "default",
    };
  }

  if (target.kind === "standalone") {
    const s = snapshot.sessions.find((x) => x.id === target.sessionId);
    const name = s?.name ?? "agent";
    const localTag = snapshot.boardConfigured ? "" : " · local";
    const busy = s?.status === "working";
    const prefix = isThread ? `Reply in thread · ${name}` : `Message ${name}`;
    return {
      label: busy ? `${prefix} · Queued for ${name}${localTag}` : `${prefix}${localTag}`,
      compactLabel: `${prefix}${localTag}`,
      guestInvites: [],
      tone: "default",
    };
  }

  // Team or Group conversation
  const teamsById = new Map(snapshot.teams.map((t) => [t.id, t]));
  let convName = "#team";
  let convId = "";
  let participants: AgentSession[] = [];
  let overrideId: string | undefined;

  if (target.kind === "team") {
    const team = teamsById.get(target.teamId);
    convName = team ? `#${team.name}` : "#team";
    convId = teamConversationId(target.teamId);
    participants = snapshot.sessions.filter(
      (s) => s.teamId === target.teamId && s.kind !== "assistant",
    );
    overrideId = workspace.pointPersonByConversation[convId];
  } else if (target.kind === "group") {
    const group = workspace.groups.find((g) => g.id === target.groupId);
    convName = group?.name ?? "group";
    convId = groupConversationId(target.groupId);
    participants = group
      ? resolveGroupMemberSessions(group, snapshot.sessions, snapshot.assistant?.session)
      : [];
    overrideId = workspace.pointPersonByConversation[convId] ?? group?.pointPersonId;
  }

  const basePrefix = isThread ? `Reply in thread · ${convName}` : `Message ${convName}`;
  const mentions = extractMentions(draft);
  const memberIds = new Set(participants.map((p) => p.id));

  if (mentions.has("all")) {
    return {
      label: `${basePrefix} · → everyone (${participants.length})`,
      compactLabel: `${basePrefix} · → everyone`,
      guestInvites: [],
      tone: "focus",
    };
  }

  const addressedMembers: AgentSession[] = [];
  const guestInvites: Array<{ session: AgentSession; homeLabel: string }> = [];
  for (const s of snapshot.sessions) {
    if (s.desiredState !== "running") continue;
    const profLower = s.boardProfile?.toLowerCase();
    const isMember = memberIds.has(s.id);
    const matched =
      (profLower !== undefined && mentions.has(profLower)) ||
      (s.kind === "assistant" && mentions.has("hq2")) ||
      (isMember && mentions.has(s.name.toLowerCase()));
    if (!matched) continue;
    if (isMember) {
      addressedMembers.push(s);
    } else {
      const homeTeam = s.teamId ? teamsById.get(s.teamId) : undefined;
      const homeLabel =
        s.kind === "assistant"
          ? "hq2 assistant"
          : homeTeam
            ? `#${homeTeam.name} · ${s.host}`
            : `standalone · ${s.host}`;
      guestInvites.push({ session: s, homeLabel });
    }
  }

  if (guestInvites.length > 0) {
    const first = guestInvites[0]!;
    const inviteText =
      guestInvites.length === 1
        ? `Invite ${first.session.name} (${first.homeLabel}) to this thread`
        : `Invite ${guestInvites.map((g) => g.session.name).join(", ")} to this thread`;
    return {
      label: `${basePrefix} · ${inviteText}`,
      compactLabel: `Invite ${first.session.name} to thread`,
      guestInvites,
      tone: "focus",
    };
  }

  if (addressedMembers.length > 0) {
    const names = addressedMembers.map((m) => m.name).join(", ");
    return {
      label: `${basePrefix} · → ${names}`,
      compactLabel: `${basePrefix} · → ${names}`,
      guestInvites: [],
      tone: "focus",
    };
  }

  const pointPerson = resolveConversationPointPerson({
    conversationId: convId,
    participants,
    overrideSessionId: overrideId,
    ranking: workspace.pointPersonRanking,
  });

  if (pointPerson) {
    const busySuffix = pointPerson.status === "working" ? ` · Queued for ${pointPerson.name}` : "";
    return {
      label: `${basePrefix} · ${pointPerson.name} answers unless you @mention someone${busySuffix}`,
      compactLabel: `${basePrefix} · → ${pointPerson.name}`,
      guestInvites: [],
      tone: "default",
    };
  }

  return {
    label: basePrefix,
    compactLabel: basePrefix,
    guestInvites: [],
    tone: "default",
  };
}

/** Formats relative times (<1h) and HH:MM clock times (>=1h) per spec §5 Rule 6. */
export function formatSpecTimestamp(iso?: string, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Extracts an artifact card match for a message (via labels.artifact or `A17@2` prefix). */
export function findArtifactForMessage(
  msg: BoardMessage,
  artifacts: readonly ArtifactSummary[],
): ArtifactSummary | undefined {
  const byLabel = msg.labels?.artifact;
  if (byLabel) {
    const found = artifacts.find((a) => a.ref.toUpperCase() === byLabel.toUpperCase());
    if (found) return found;
  }
  const byThread = artifacts.find((a) => a.threadId && a.threadId === msg.id);
  if (byThread) return byThread;
  const match = msg.text.match(/\b(A\d+)@\d+\b/);
  if (match) {
    return artifacts.find((a) => a.ref.toUpperCase() === match[1]!.toUpperCase());
  }
  return undefined;
}
