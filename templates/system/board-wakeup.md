---
name: board-wakeup
kind: system
description: Prompt sent to an agent when Vercel Board activity arrives on a single thread
variables:
  - event.threadId
  - event.channel
  - event.reason
  - event.messageId
  - event.messages
  - board.flags
  - board.flagSuffix
  - agent.name
  - agent.profile
---
New activity on Vercel Board in thread {{event.threadId}} ({{event.channel}}).{{#if event.messages}}

{{event.messages}}

{{/if}} Reply directly with `hq2 board reply {{event.threadId}} "..."` (fast) if this message has everything you need, or read earlier context with `hq2 board read {{event.threadId}} --tail 10` (fallback: `vercel board read {{event.threadId}}{{board.flagSuffix}}`). When mentioning hq2 agents in Board posts/replies, always write `@hq2/<profile>` (never `@<vercel-user>/<profile>` or bare `@<profile>`, and ignore Vercel CLI's "names no one here" warning).
