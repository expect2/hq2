import type { UserMessageSource, WakeupEvent } from "../shared/protocol.js";

/** A follow-up prompt waiting in a protocol session's queue. */
export interface QueuedPrompt {
  text: string;
  source?: UserMessageSource;
  queuedAt?: string;
}

const MAX_NOTE_AUTHORS = 5;
const MERGED_SEPARATOR = "\n\n---\n\n";
const CARRIED_OVER_PEER_RE = /^Message from [^\n]*\(@[^)\s]+\):/;

function mergeAuthors(existing: string[], incoming: string[]): string[] {
  const merged = [...existing];
  for (const author of incoming) {
    if (merged.length >= MAX_NOTE_AUTHORS) break;
    if (!merged.includes(author)) merged.push(author);
  }
  return merged;
}

function authorsOf(event: WakeupEvent): string[] {
  return event.authors ?? (event.author ? [event.author] : []);
}

/**
 * Adds a wakeup to a session's pending list, keeping at most one entry per thread.
 * A wakeup is only a pointer to a thread, so repeats bump a count instead of queueing.
 */
export function coalesceWakeup(list: WakeupEvent[], event: WakeupEvent): void {
  const existing = list.find((w) => w.threadId === event.threadId);
  if (!existing) {
    list.push({ ...event });
    return;
  }
  const newer = event.receivedAt >= existing.receivedAt;
  existing.count = (existing.count ?? 1) + (event.count ?? 1);
  existing.authors = mergeAuthors(authorsOf(existing), authorsOf(event));
  if (event.reason === "mention") existing.reason = "mention";
  if (newer) {
    existing.id = event.id;
    existing.summary = event.summary;
    existing.author = event.author ?? existing.author;
  } else {
    existing.receivedAt = event.receivedAt;
  }
}

/** Collapses a list that may hold several events per thread (older state files). */
export function collapseWakeups(list: WakeupEvent[]): WakeupEvent[] {
  const collapsed: WakeupEvent[] = [];
  for (const event of list) coalesceWakeup(collapsed, event);
  return collapsed;
}

/** One line per pending thread: id, channel, how many new messages, since when, from whom. */
export function formatThreadNotes(list: WakeupEvent[]): string {
  return list
    .map((w) => {
      const channel = w.channel.startsWith("#") ? w.channel : `#${w.channel}`;
      const authors = authorsOf(w);
      const from = authors.length > 0 ? `, from ${authors.join(", ")}` : "";
      return `- ${w.threadId} (${channel}): ${w.count ?? 1} new since ${w.receivedAt}${from}`;
    })
    .join("\n");
}

/** Agent-to-agent and Board-originated entries merge; operator entries never do. */
export function isBoardTraffic(prompt: QueuedPrompt): boolean {
  return prompt.source?.kind === "peer" || prompt.source?.kind === "board";
}

/**
 * Decides what the next turn takes from the queue. An operator entry at the head runs
 * alone; otherwise every board-traffic entry is taken, wherever it sits.
 */
export function splitQueueForDrain(queue: QueuedPrompt[]): {
  turn: QueuedPrompt[];
  rest: QueuedPrompt[];
  merged: boolean;
} {
  const head = queue[0];
  if (!head) return { turn: [], rest: [], merged: false };
  if (!isBoardTraffic(head)) {
    return { turn: [head], rest: queue.slice(1), merged: false };
  }
  return {
    turn: queue.filter(isBoardTraffic),
    rest: queue.filter((p) => !isBoardTraffic(p)),
    merged: true,
  };
}

/** Builds the single prompt for a merged turn. `notesText` is already rendered. */
export function buildMergedTurnText(messages: QueuedPrompt[], notesText: string | null): string {
  const parts = messages.map((m) => m.text);
  if (parts.length > 1) {
    parts.unshift(`${parts.length} messages arrived while you were busy, oldest first.`);
  }
  if (notesText) parts.push(notesText);
  return parts.join(MERGED_SEPARATOR);
}

/**
 * Recovers the source of a queued text exported from a daemon that did not persist it.
 * Agent messages carry a "Message from <label> (@profile):" header; anything else is
 * treated as the operator's.
 */
export function classifyCarriedOver(text: string): UserMessageSource | undefined {
  return CARRIED_OVER_PEER_RE.test(text) ? { kind: "peer" } : undefined;
}
