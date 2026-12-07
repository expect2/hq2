import { memo, useEffect, useState } from "react";
import type { AgentSession, BoardThread, BoardThreadSummary, Team } from "../../shared/protocol.js";
import { formatTypingIndicator, type BoardTypingResolution } from "../BoardView.js";
import { truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";

function normalizeCh(raw?: string): string {
  return raw ? raw.trim().replace(/^#/, "") : "";
}

function getExplicitThreadId(session: AgentSession): string | undefined {
  if (session.activeBoardThreadId?.trim()) return session.activeBoardThreadId.trim();
  if (session.statusDetail?.startsWith("Wakeup: ")) {
    const id = session.statusDetail.slice("Wakeup: ".length).trim();
    if (id) return id;
  }
  return undefined;
}

/**
 * Resolves live workspace typing indicators strictly from explicit Board destinations
 * (`activeBoardThreadId` / `activeBoardChannel`), including `snapshot.assistant?.session`:
 * - Unscoped private turns (no activeBoardThreadId / activeBoardChannel) NEVER claim
 *   "X is typing…" on a team channel or thread (astra 872/875).
 * - When the `hq2` assistant session is working on a matching Board thread/channel (e.g. as a
 *   group member / point person), it shows `hq2 is typing…` and clears on completion (astra 872/875).
 */
export function resolveWorkspaceTypingIndicators(params: {
  sessions: readonly AgentSession[];
  assistantSession?: AgentSession | null;
  teams: readonly Team[];
  activeChannelKey: string;
  visibleThreads: readonly BoardThreadSummary[];
  activeThread: BoardThread | null;
}): BoardTypingResolution {
  const allSessions: AgentSession[] = [...params.sessions];
  if (
    params.assistantSession &&
    !allSessions.some((s) => s.id === params.assistantSession!.id)
  ) {
    allSessions.push(params.assistantSession);
  }
  const working = allSessions.filter((s) => s.status === "working");
  const teamsById = new Map(params.teams.map((t) => [t.id, t]));
  const typingThreadIds = new Set<string>();
  const typingChannels = new Set<string>();
  const threadTypersSet = new Set<string>();
  const channelTypersSet = new Set<string>();
  const activeCh = normalizeCh(params.activeChannelKey);
  const visibleThreadById = new Map(params.visibleThreads.map((t) => [t.id, t]));

  const formatLabel = (s: AgentSession, contextChannel?: string): string => {
    if (s.kind === "assistant") return "hq2";
    const team = s.teamId ? teamsById.get(s.teamId) : undefined;
    const teamCh = team ? normalizeCh(team.boardChannel) : "";
    const ctxCh = normalizeCh(contextChannel);
    if (team && ctxCh && teamCh === ctxCh) return s.name;
    if (team) return `${team.name}/${s.name}`;
    return s.boardProfile?.trim() || s.name;
  };

  const openThreadId = params.activeThread?.root.id;
  const openThreadCh = params.activeThread ? normalizeCh(params.activeThread.root.channel) : "";

  for (const s of working) {
    const explicitTid = getExplicitThreadId(s);
    const explicitCh = normalizeCh(s.activeBoardChannel);
    const linkedThread = explicitTid ? visibleThreadById.get(explicitTid) : undefined;

    if (explicitTid) typingThreadIds.add(explicitTid);
    if (explicitCh) {
      typingChannels.add(explicitCh);
    } else if (linkedThread) {
      const linkedCh = normalizeCh(linkedThread.channel);
      if (linkedCh) typingChannels.add(linkedCh);
    }

    // 1. Thread-scoped typers: strictly linked to this thread's ID
    if (openThreadId && explicitTid === openThreadId) {
      threadTypersSet.add(formatLabel(s, openThreadCh));
    }

    // 2. Channel-scoped typers: strictly linked to this channel or one of its visible threads
    if (activeCh) {
      const matchesChannel =
        explicitCh === activeCh ||
        Boolean(linkedThread) ||
        Boolean(openThreadId && explicitTid === openThreadId && openThreadCh === activeCh);
      if (matchesChannel) {
        channelTypersSet.add(formatLabel(s, activeCh));
      }
    }
  }

  return {
    threadTypers: [...threadTypersSet].sort((a, b) => a.localeCompare(b)),
    channelTypers: [...channelTypersSet].sort((a, b) => a.localeCompare(b)),
    typingThreadIds,
    typingChannels,
  };
}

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
