import type { PageCommentDelivery } from "../pages/types.js";
import type { AgentSession, BoardMessage, BoardThread, Team } from "../shared/protocol.js";
import { resolveGroupMemberSessions, resolveHumanMessageRecipients } from "../shared/workspace.js";
import { BoardProfileDeniedError } from "./board-http.js";
import { chunkBoardMessage } from "./board-message-chunking.js";
import type { WorkspaceRoutingContext } from "./board-router.js";

export class PageCommentAuthorUnavailableError extends Error {}

type PageCommentRouting = Pick<WorkspaceRoutingContext, "groups" | "assistantSession">;

function channelName(channel: string): string {
  return channel.trim().replace(/^#/, "");
}

/** Page comments can address agents inside both the Page and its originating conversation. */
export function pageCommentMentionTargets(
  text: string,
  channel: string,
  sessions: AgentSession[],
  teams: Team[],
  workspace?: PageCommentRouting,
): AgentSession[] {
  const all = sessions.filter((session) => session.kind !== "work");
  const assistant = workspace?.assistantSession;
  if (assistant && !all.some((session) => session.id === assistant.id)) all.push(assistant);
  const group = workspace?.groups.find((g) => channelName(g.boardChannel) === channelName(channel));
  const team = teams.find((t) => channelName(t.boardChannel) === channelName(channel));
  const participants = group
    ? resolveGroupMemberSessions(group, all, assistant)
    : team ? all.filter((s) => s.teamId === team.id && s.kind !== "assistant") : [];
  const resolved = resolveHumanMessageRecipients({
    text,
    conversationKind: group ? "group" : team ? "team" : "other",
    isThreadReply: true,
    allSessions: all,
    teams,
    participants,
  });
  if (resolved.mode !== "mention" && resolved.mode !== "all") return [];
  // Board's ordinary team/group resolver can invite a new guest. Page comments never expand a group.
  return group ? resolved.recipients.filter((s) => participants.some((p) => p.id === s.id)) : resolved.recipients;
}

export function isPageAgentComment(msg: BoardMessage): boolean {
  return msg.labels?.hq2_page_notice === "comment" && msg.labels.hq2_page_author_kind === "agent";
}

export function pageCommentWakeAudience(msg: BoardMessage): Set<string> {
  try {
    const ids: unknown = JSON.parse(msg.labels?.hq2_page_recipients ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function commentText(delivery: PageCommentDelivery): string[] {
  // Keep metadata inert even on Board clients that auto-link mentions inside Markdown quotes.
  const author = (delivery.authorHandle || delivery.authorId).replace(/@/g, "＠").replace(/\s+/g, " ").trim();
  const kind = delivery.authorKind === "agent" ? "agent " : "";
  const heading = `Living Page ${delivery.isReply ? "reply" : "comment"} from ${kind}${author.slice(0, 180)}`;
  const quote = delivery.quotedText.trim();
  const excerpt = quote.length > 800 ? `${quote.slice(0, 799)}…` : quote;
  const context = excerpt
    ? excerpt.replace(/@/g, "＠").split(/\r\n?|\n|\u2028|\u2029/).map((line) => `> ${line}`).join("\n")
    : "";
  return chunkBoardMessage(context ? `${context}\n\n${delivery.text}` : delivery.text, {
    alwaysIncludeHeader: true,
    headerForPart: (part, total) =>
      `${heading}${total > 1 ? ` (${part}/${total})` : ""}\n\n`,
  });
}

/** Only a live, exact root and channel can authorize the destination. No channel-post fallback. */
export async function deliverPageCommentToBoard(
  delivery: PageCommentDelivery,
  deps: {
    sessions: AgentSession[];
    teams: Team[];
    workspace: PageCommentRouting;
    canReply(threadId: string, channel: string): boolean;
    readThread(threadId: string, options: { authoritative: true; verifyChannel: true }): Promise<BoardThread | null>;
    resumeLocalWake?(message: BoardMessage, currentRecipientIds: readonly string[]): Promise<void>;
    replyToThread(threadId: string, text: string, options: {
      asProfile?: string;
      idempotencyKey: string;
      labels: Record<string, string>;
    }): Promise<BoardMessage | null>;
  },
): Promise<string> {
  const { threadId, source } = delivery.threadBinding;
  if (!threadId || !source || !deps.canReply(threadId, source)) throw new Error("Page thread is unavailable.");
  const thread = await deps.readThread(threadId, { authoritative: true, verifyChannel: true });
  if (!thread?.authoritative || thread.root.id !== threadId || channelName(thread.root.channel) !== channelName(source)) {
    throw new Error("Cannot verify the originating Page thread and channel.");
  }
  let asProfile: string | undefined;
  if (delivery.authorKind === "agent") {
    const author = deps.sessions.find((s) => s.id === delivery.authorSessionId);
    if (!author || author.kind === "work" || !delivery.threadBinding.teamId ||
        author.teamId !== delivery.threadBinding.teamId || (author.boardProfile || author.id) !== delivery.authorId) {
      throw new PageCommentAuthorUnavailableError("Cannot verify the Page agent in its originating team.");
    }
    asProfile = author.boardProfile;
  }
  const allowed = new Set(delivery.agentActorIds);
  const recipients = pageCommentMentionTargets(delivery.text, source, deps.sessions, deps.teams, deps.workspace)
    .map((s) => s.boardProfile || s.id)
    .filter((id) => allowed.has(id));
  const parts = commentText(delivery);
  let messageId = "";
  for (const [index, text] of parts.entries()) {
    const key = `hq2-page-comment-${delivery.pageId}-${delivery.commentId}-${index + 1}`;
    const matchesPart = (m: BoardMessage) => m.labels?.hq2_page_delivery === key &&
      m.labels.hq2_page_author_kind === delivery.authorKind && m.labels.hq2_page_author_id === delivery.authorId &&
      (!m.by?.profile || m.by.profile === asProfile) && m.text.trim() === text.trim();
    const existing = thread.replies.find(matchesPart);
    if (existing) {
      if (threadId.startsWith("local_") && deps.resumeLocalWake) {
        if (!deps.canReply(threadId, source)) throw new Error("Page thread is unavailable.");
        await deps.resumeLocalWake(existing, recipients);
      }
      messageId = existing.id;
      continue;
    }
    if (asProfile && (thread.hasMore || thread.truncated)) {
      throw new Error("Cannot reconcile both Page agent publishers from a partial thread.");
    }
    if (!deps.canReply(threadId, source)) throw new Error("Page thread is unavailable.");
    const options = {
      idempotencyKey: key,
      labels: {
        hq2_no_sync: "true",
        hq2_page_notice: "comment",
        hq2_page_id: delivery.pageId,
        hq2_page_comment_id: delivery.commentId,
        hq2_page_delivery: key,
        hq2_page_author_kind: delivery.authorKind,
        ...(delivery.authorSessionId ? { hq2_page_author_session_id: delivery.authorSessionId } : {}),
        hq2_page_author_id: delivery.authorId,
        hq2_page_author_handle: delivery.authorHandle.replace(/\s+/g, " ").trim(),
        hq2_page_recipients: JSON.stringify(recipients),
      },
    };
    let msg: BoardMessage | null;
    try {
      msg = await deps.replyToThread(threadId, text, { ...options, asProfile });
    } catch (err) {
      if (!(err instanceof BoardProfileDeniedError) || !asProfile) throw err;
      // Switching publisher can change a server's idempotency namespace. Require a complete,
      // verified thread read and prove this part is absent before sending with the relay account.
      const fresh = await deps.readThread(threadId, { authoritative: true, verifyChannel: true });
      if (!fresh?.authoritative || fresh.root.id !== threadId || channelName(fresh.root.channel) !== channelName(source)
          || fresh.truncated || fresh.hasMore || !deps.canReply(threadId, source)) throw err;
      msg = fresh.replies.find(matchesPart) ?? await deps.replyToThread(threadId, text, options);
    }
    if (!msg?.id || (msg.threadId ?? msg.parentId) !== threadId) throw new Error("Missing Page comment reply receipt.");
    messageId = msg.id;
  }
  return messageId;
}
