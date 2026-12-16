import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { getHq2Paths } from "../shared/paths.js";
import type { BoardThread } from "../shared/protocol.js";
import { pageCommentWakeAudience } from "./board-page-comment.js";
import {
  createEmptyWorkspaceState,
  DEFAULT_POINT_PERSON_RANKING,
  normalizeCriteriaOrder,
  type GroupChat,
  type LocalConversationMessage,
  type LocalConversationStore,
  type ModelFamily,
  type PointPersonRankingConfig,
  type SavedPaneLayout,
  type WorkspaceState,
} from "../shared/workspace.js";

/** Local delivery bookkeeping, persisted with the reply before the Page service is acknowledged. */
type StoredLocalMessage = LocalConversationMessage & { pageCommentWakePending?: true };

/**
 * Persists additive redesign workspace state in `<hq2Home>/workspace.json`.
 * Never touches `state.json`, so alternating between legacy `hq2` and new `hq2`
 * preserves 100% of groups, point-person choices, saved pane layouts, removed
 * thread guests, local standalone conversations, and Activity read states.
 */
export class WorkspaceStore {
  private readonly filePath: string;
  private state: WorkspaceState;
  /** Non-null if workspace.json failed to parse on load (backed up before fallback). */
  loadWarning: string | null = null;

  constructor(hq2Home?: string) {
    this.filePath = getHq2Paths(hq2Home).workspacePath;
    this.state = this.load();
  }

  getState(): WorkspaceState {
    return this.state;
  }

  /**
   * Snapshot-safe lean view of workspace state: omits bulk `localConversations`
   * message arrays so snapshots stay small even with thousands of local messages.
   * Clients fetch local messages on demand via `workspace.getLocalMessages`.
   */
  getSnapshotState(): WorkspaceState {
    return {
      ...this.state,
      localConversations: {},
    };
  }

  reload(): WorkspaceState {
    this.state = this.load();
    return this.state;
  }

  private load(): WorkspaceState {
    const base = createEmptyWorkspaceState();
    if (!existsSync(this.filePath)) return base;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<WorkspaceState>;
      if (!raw || typeof raw !== "object") return base;
      const rankingRaw = raw.pointPersonRanking;
      const familyOrder = Array.isArray(rankingRaw?.familyOrder)
        ? (rankingRaw.familyOrder.filter((f): f is ModelFamily =>
            f === "claude" || f === "gemini" || f === "astra" || f === "other",
          ) as ModelFamily[])
        : [...DEFAULT_POINT_PERSON_RANKING.familyOrder];
      const smallModelPatterns = Array.isArray(rankingRaw?.smallModelPatterns)
        ? rankingRaw.smallModelPatterns.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        : [...DEFAULT_POINT_PERSON_RANKING.smallModelPatterns];

      const criteriaOrder = normalizeCriteriaOrder(rankingRaw);
      const primaryOrder = criteriaOrder[0] === "size" ? "size-first" : "family-first";

      return {
        version: 1,
        groups: Array.isArray(raw.groups) ? raw.groups : [],
        removedGroupChannels: Array.isArray(raw.removedGroupChannels) ? raw.removedGroupChannels : [],
        pointPersonByConversation:
          raw.pointPersonByConversation && typeof raw.pointPersonByConversation === "object"
            ? { ...raw.pointPersonByConversation }
            : {},
        pointPersonRanking: {
          primaryOrder,
          criteriaOrder,
          familyOrder:
            familyOrder.length > 0 ? familyOrder : [...DEFAULT_POINT_PERSON_RANKING.familyOrder],
          smallModelPatterns:
            smallModelPatterns.length > 0
              ? smallModelPatterns
              : [...DEFAULT_POINT_PERSON_RANKING.smallModelPatterns],
        },
        paneLayouts:
          raw.paneLayouts && typeof raw.paneLayouts === "object" ? { ...raw.paneLayouts } : {},
        removedThreadGuests:
          raw.removedThreadGuests && typeof raw.removedThreadGuests === "object"
            ? { ...raw.removedThreadGuests }
            : {},
        localConversations:
          raw.localConversations && typeof raw.localConversations === "object"
            ? { ...raw.localConversations }
            : {},
        activityReadIds: Array.isArray(raw.activityReadIds) ? raw.activityReadIds : [],
        settledDecisionIds: Array.isArray(raw.settledDecisionIds) ? raw.settledDecisionIds : [],
        decisionThreadAuthors:
          raw.decisionThreadAuthors && typeof raw.decisionThreadAuthors === "object"
            ? { ...raw.decisionThreadAuthors }
            : {},
        standingThreadByConv:
          raw.standingThreadByConv && typeof raw.standingThreadByConv === "object"
            ? { ...raw.standingThreadByConv }
            : {},
        lastConversationId:
          typeof raw.lastConversationId === "string" ? raw.lastConversationId : undefined,
      };
    } catch (err) {
      // Never silently wipe a corrupt workspace.json — preserve a timestamped backup and record a loud warning!
      const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
      try {
        copyFileSync(this.filePath, backupPath);
        this.loadWarning = `workspace.json was unreadable (${err instanceof Error ? err.message : String(err)}); preserved backup at ${backupPath}`;
      } catch {
        this.loadWarning = `workspace.json was unreadable (${err instanceof Error ? err.message : String(err)})`;
      }
      return base;
    }
  }

  save(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    renameSync(tmp, this.filePath);
  }

  // --- Groups (spec §3.4) ---

  createGroup(params: {
    name: string;
    memberSessionIds?: string[];
    memberTeamIds?: string[];
    includesAssistant?: boolean;
    pointPersonId?: string;
  }): GroupChat {
    const cleanName = params.name.trim();
    if (!cleanName) throw new Error("Group name is required.");
    const id = `grp_${randomUUID().slice(0, 8)}`;
    const slug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "group";
    const group: GroupChat = {
      id,
      name: cleanName,
      // Unique per group instance so removing a group and creating a new one with the
      // same name starts completely clean (spec §8).
      boardChannel: `hq-group/${slug}-${id.slice(4)}`,
      memberSessionIds: [...new Set(params.memberSessionIds ?? [])],
      memberTeamIds: [...new Set(params.memberTeamIds ?? [])],
      ...(params.includesAssistant ? { includesAssistant: true } : {}),
      ...(params.pointPersonId ? { pointPersonId: params.pointPersonId } : {}),
      createdAt: new Date().toISOString(),
    };
    this.state.groups.push(group);
    if (params.pointPersonId) {
      this.state.pointPersonByConversation[`group:${group.id}`] = params.pointPersonId;
    }
    this.save();
    return group;
  }

  updateGroupMembers(
    groupId: string,
    patch: {
      memberSessionIds?: string[];
      memberTeamIds?: string[];
      includesAssistant?: boolean;
    },
  ): GroupChat {
    const group = this.state.groups.find((g) => g.id === groupId);
    if (!group) throw new Error(`Group "${groupId}" not found.`);
    if (patch.memberSessionIds) {
      group.memberSessionIds = [...new Set(patch.memberSessionIds)];
    }
    if (patch.memberTeamIds) {
      group.memberTeamIds = [...new Set(patch.memberTeamIds)];
    }
    if (patch.includesAssistant !== undefined) {
      group.includesAssistant = patch.includesAssistant;
    }
    this.save();
    return group;
  }

  removeGroup(groupId: string): GroupChat {
    const idx = this.state.groups.findIndex((g) => g.id === groupId);
    if (idx < 0) {
      throw new Error(`Group "${groupId}" not found. Regular team conversations cannot be removed.`);
    }
    const [removed] = this.state.groups.splice(idx, 1);
    const channelLower = removed!.boardChannel.toLowerCase();
    if (!this.state.removedGroupChannels.includes(channelLower)) {
      this.state.removedGroupChannels.push(channelLower);
    }
    delete this.state.pointPersonByConversation[`group:${groupId}`];
    delete this.state.paneLayouts[`group:${groupId}`];
    delete this.state.localConversations[`group:${groupId}`];
    if (this.state.lastConversationId === `group:${groupId}`) {
      this.state.lastConversationId = undefined;
    }
    this.save();
    return removed!;
  }

  // --- Point person (spec §3.5) ---

  setPointPerson(conversationId: string, sessionId: string | null): void {
    if (!sessionId) {
      delete this.state.pointPersonByConversation[conversationId];
    } else {
      this.state.pointPersonByConversation[conversationId] = sessionId;
    }
    if (conversationId.startsWith("group:")) {
      const gid = conversationId.slice(6);
      const group = this.state.groups.find((g) => g.id === gid);
      if (group) {
        group.pointPersonId = sessionId ?? undefined;
      }
    }
    this.save();
  }

  updatePointPersonRanking(patch: Partial<PointPersonRankingConfig>): PointPersonRankingConfig {
    const current = this.state.pointPersonRanking;
    const criteriaOrder =
      patch.criteriaOrder !== undefined
        ? normalizeCriteriaOrder({ criteriaOrder: patch.criteriaOrder })
        : patch.primaryOrder !== undefined
          ? normalizeCriteriaOrder({ primaryOrder: patch.primaryOrder })
          : normalizeCriteriaOrder(current);
    const primaryOrder = criteriaOrder[0] === "size" ? "size-first" : "family-first";
    const next: PointPersonRankingConfig = {
      primaryOrder,
      criteriaOrder,
      familyOrder: patch.familyOrder ? [...patch.familyOrder] : [...current.familyOrder],
      smallModelPatterns: patch.smallModelPatterns
        ? [...patch.smallModelPatterns]
        : [...current.smallModelPatterns],
    };
    this.state.pointPersonRanking = next;
    this.save();
    return next;
  }

  // --- Thread guests (spec §3.3) ---

  removeThreadGuest(threadId: string, profile: string): void {
    const key = threadId.trim();
    const prof = profile.trim().toLowerCase().replace(/^@?(?:hq2\/)?/, "");
    if (!key || !prof) return;
    const list = this.state.removedThreadGuests[key] ?? [];
    if (!list.includes(prof)) {
      this.state.removedThreadGuests[key] = [...list, prof];
      this.save();
    }
  }

  reinviteThreadGuest(threadId: string, profile: string): void {
    const key = threadId.trim();
    const prof = profile.trim().toLowerCase().replace(/^@?(?:hq2\/)?/, "");
    const list = this.state.removedThreadGuests[key];
    if (!list || !list.includes(prof)) return;
    const filtered = list.filter((p) => p !== prof);
    if (filtered.length === 0) {
      delete this.state.removedThreadGuests[key];
    } else {
      this.state.removedThreadGuests[key] = filtered;
    }
    this.save();
  }

  isThreadGuestRemoved(threadId: string, profile: string): boolean {
    const list = this.state.removedThreadGuests[threadId.trim()];
    if (!list) return false;
    const prof = profile.trim().toLowerCase().replace(/^@?(?:hq2\/)?/, "");
    return list.includes(prof);
  }

  // --- Pane layouts (spec §3.9) ---

  savePaneLayout(layout: SavedPaneLayout): void {
    this.state.paneLayouts[layout.conversationId] = {
      ...layout,
      updatedAt: layout.updatedAt || new Date().toISOString(),
    };
    this.save();
  }

  getPaneLayout(conversationId: string): SavedPaneLayout | undefined {
    return this.state.paneLayouts[conversationId];
  }

  // --- Local standalone / no-Board conversations (spec §3.1) ---

  appendLocalMessage(
    conversationId: string,
    msg: Omit<LocalConversationMessage, "id" | "createdAt" | "localOnly"> & {
      id?: string;
      createdAt?: string;
    },
    options?: { trackPageCommentWake?: boolean },
  ): LocalConversationMessage {
    const now = msg.createdAt ?? new Date().toISOString();
    const full: StoredLocalMessage = {
      id: msg.id ?? `local_${randomUUID().slice(0, 12)}`,
      channel: msg.channel,
      threadId: msg.threadId,
      parentId: msg.parentId,
      text: msg.text,
      createdAt: now,
      by: msg.by,
      labels: msg.labels,
      sessionId: msg.sessionId,
      ...(msg.idempotencyKey ? { idempotencyKey: msg.idempotencyKey } : {}),
      ...(msg.roleDelivery ? { roleDelivery: msg.roleDelivery } : {}),
      ...(options?.trackPageCommentWake ? { pageCommentWakePending: true } : {}),
      localOnly: true,
    };
    const store = this.state.localConversations[conversationId] ?? {
      conversationId,
      messages: [],
      updatedAt: now,
    };
    const existing = store.messages.find(
      (m) => m.id === full.id || (Boolean(full.idempotencyKey) && m.idempotencyKey === full.idempotencyKey),
    );
    if (existing) {
      return existing;
    }
    const oldUpdatedAt = store.updatedAt;
    const newConversation = !this.state.localConversations[conversationId];
    store.messages.push(full);
    store.updatedAt = now;
    this.state.localConversations[conversationId] = store;
    try {
      this.save();
    } catch (err) {
      store.messages.pop();
      store.updatedAt = oldUpdatedAt;
      if (newConversation) delete this.state.localConversations[conversationId];
      throw err;
    }
    return full;
  }

  /** Reserve the one local wake attempt before sending input to a harness. */
  claimLocalPageCommentWake(
    conversationId: string,
    messageId: string,
    currentRecipientIds: readonly string[],
  ): LocalConversationMessage | null {
    const store = this.state.localConversations[conversationId];
    const msg = store?.messages.find((m) => m.id === messageId) as StoredLocalMessage | undefined;
    if (!msg?.pageCommentWakePending) return null;
    const original = pageCommentWakeAudience(msg);
    const recipients = currentRecipientIds.filter((id) => original.has(id));
    const labels = { ...msg.labels, hq2_page_recipients: JSON.stringify(recipients) };
    const previousLabels = msg.labels;
    delete msg.pageCommentWakePending;
    msg.labels = labels;
    try {
      this.save();
    } catch (err) {
      msg.pageCommentWakePending = true;
      msg.labels = previousLabels;
      throw err;
    }
    return msg;
  }

  findLocalMessageByIdempotencyKey(
    conversationId: string,
    idempotencyKey: string,
  ): LocalConversationMessage | undefined {
    const cleanKey = idempotencyKey.trim();
    if (!cleanKey) return undefined;
    const store = this.state.localConversations[conversationId];
    return store?.messages.find((m) => m.idempotencyKey === cleanKey);
  }

  removeLocalMessage(conversationId: string, messageId: string): boolean {
    const store = this.state.localConversations[conversationId];
    if (!store) return false;
    const idx = store.messages.findIndex((m) => m.id === messageId);
    if (idx < 0) return false;
    store.messages.splice(idx, 1);
    if (store.messages.length === 0) {
      delete this.state.localConversations[conversationId];
    } else {
      store.updatedAt = new Date().toISOString();
    }
    this.save();
    return true;
  }

  /**
   * Clears the write-ahead `roleDelivery` flag on a local message once delivery has been
   * acknowledged/dispatched so old messages are never re-hydrated after `roleMessageAssignments`
   * prunes past its bounded cap.
   */
  clearLocalMessageRoleDelivery(conversationId: string, messageId: string): boolean {
    const store = this.state.localConversations[conversationId];
    if (!store) return false;
    const msg = store.messages.find((m) => m.id === messageId);
    if (!msg || !msg.roleDelivery) return false;
    delete msg.roleDelivery;
    this.save();
    return true;
  }

  /** Look up a local thread (`local_...`) across all local conversations. */
  findLocalThread(threadId: string): {
    conversationId: string;
    thread: BoardThread;
  } | null {
    for (const [convId, store] of Object.entries(this.state.localConversations)) {
      const root = store.messages.find((m) => m.id === threadId);
      if (!root) continue;
      const replies = store.messages.filter((m) => m.threadId === threadId || m.parentId === threadId);
      return { conversationId: convId, thread: { root, replies } };
    }
    return null;
  }

  /** True if the given group ID or channel belongs to a previously removed group. */
  isGroupRemoved(groupIdOrChannel: string): boolean {
    const raw = groupIdOrChannel.trim().toLowerCase().replace(/^#/, "");
    if (this.state.removedGroupChannels.includes(raw)) return true;
    const gid = raw.startsWith("group:") ? raw.slice(6) : raw;
    if (gid.startsWith("grp_")) {
      const suffix = gid.slice(4);
      if (
        !this.state.groups.some((g) => g.id.toLowerCase() === gid) &&
        this.state.removedGroupChannels.some((ch) => ch.endsWith(`-${suffix}`) || ch === gid)
      ) {
        return true;
      }
    }
    return false;
  }

  getLocalMessages(conversationId: string): LocalConversationMessage[] {
    return this.state.localConversations[conversationId]?.messages ?? [];
  }

  getAllLocalConversations(): Record<string, LocalConversationStore> {
    return this.state.localConversations;
  }

  /** Tombstones a removed group channel (used on remote hosts too) and clears any local mirror for it (review 484 #2). */
  addRemovedGroupChannel(channel: string): boolean {
    const clean = channel.trim().toLowerCase().replace(/^#/, "");
    if (!clean) return false;
    let changed = false;
    if (!this.state.removedGroupChannels.includes(clean)) {
      this.state.removedGroupChannels.push(clean);
      changed = true;
    }
    for (const [convId, store] of Object.entries(this.state.localConversations)) {
      if (
        this.isGroupRemoved(convId) ||
        store.messages.some((m) => m.channel.trim().toLowerCase().replace(/^#/, "") === clean)
      ) {
        delete this.state.localConversations[convId];
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  // --- Activity read state & last conversation ---

  markActivityRead(itemIds: string[]): void {
    const set = new Set(this.state.activityReadIds);
    let changed = false;
    for (const id of itemIds) {
      if (id && !set.has(id)) {
        set.add(id);
        changed = true;
      }
    }
    if (changed) {
      // Keep bounded to the most recent 2000 read IDs
      this.state.activityReadIds = [...set].slice(-2000);
      this.save();
    }
  }

  markDecisionSettled(threadId: string): void {
    const clean = threadId.trim();
    if (!clean) return;
    if (!this.state.settledDecisionIds.includes(clean)) {
      this.state.settledDecisionIds = [...this.state.settledDecisionIds, clean].slice(-2000);
      this.save();
    }
  }

  isDecisionSettled(threadId: string): boolean {
    return this.state.settledDecisionIds.includes(threadId.trim());
  }

  recordDecisionThreadAuthor(threadId: string, authorProfile: string): void {
    const tid = threadId.trim();
    const prof = authorProfile.trim().toLowerCase().replace(/^@?(?:hq2\/)?/, "");
    if (!tid || !prof) return;
    const map = this.state.decisionThreadAuthors ?? {};
    if (map[tid] === prof) return;
    map[tid] = prof;
    // Keep bounded to most recent 1000 decision threads
    const keys = Object.keys(map);
    if (keys.length > 1000) {
      for (const k of keys.slice(0, keys.length - 1000)) delete map[k];
    }
    this.state.decisionThreadAuthors = map;
    this.save();
  }

  getStandingThreadId(conversationId: string): string | undefined {
    const clean = conversationId.trim();
    if (!clean) return undefined;
    const id = this.state.standingThreadByConv?.[clean];
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  }

  setStandingThreadId(conversationId: string, threadId: string): void {
    const cleanConv = conversationId.trim();
    const cleanThread = threadId.trim();
    if (!cleanConv || !cleanThread) return;
    const map = this.state.standingThreadByConv ?? {};
    if (map[cleanConv] === cleanThread) return;
    map[cleanConv] = cleanThread;
    this.state.standingThreadByConv = map;
    this.save();
  }

  setLastConversationId(conversationId: string): void {
    if (this.state.lastConversationId === conversationId) return;
    this.state.lastConversationId = conversationId;
    this.save();
  }
}
