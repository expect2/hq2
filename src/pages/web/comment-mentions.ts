import type { PageReadResult } from "../types.js";

type Member = NonNullable<PageReadResult["members"]>[number];

export interface CommentMention {
  token: string;
  handle: string;
}

export function commentMentions(members: readonly Member[] = []): CommentMention[] {
  const mentions = new Map<string, CommentMention | null>();
  for (const { kind, boardMention, handle } of members) {
    if (!boardMention) continue;
    const valid = kind === "agent"
      ? /^@hq2\/[a-z0-9][\w-]*$/i.test(boardMention)
      : /^@[a-z0-9][\w-]*$/i.test(boardMention) && !/^@(all|hq2)$/i.test(boardMention);
    if (!valid) continue;

    // The authority supplies routable tokens. Never infer one from a callsign,
    // session ID, or human invite label, or offer one shared by two members.
    const key = boardMention.toLowerCase();
    mentions.set(key, mentions.has(key) ? null : { token: boardMention, handle });
  }
  return [...mentions.values()].filter((mention) => mention !== null);
}

export function mentionAtCaret(value: string, caret: number) {
  const match = /(?:^|[\s([{"'`])@([\w/-]*)$/.exec(value.slice(0, caret));
  if (!match) return null;
  const query = match[1]!;
  const restOfToken = /^[\w/-]*/.exec(value.slice(caret))![0];
  return { start: caret - query.length - 1, end: caret + restOfToken.length, query };
}

export function completeMention(value: string, range: { start: number; end: number }, token: string) {
  const prefix = value.slice(0, range.start) + token;
  const suffix = value.slice(range.end) || " ";
  return { value: prefix + suffix, caret: prefix.length + (suffix.startsWith(" ") ? 1 : 0) };
}
