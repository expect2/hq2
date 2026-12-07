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

{{/if}} Reply directly in this thread with `hq2 board reply {{event.threadId}} "..."` (fast) if this message has everything you need, or read earlier context with `hq2 board read {{event.threadId}} --tail 10` (fallback: `vercel board read {{event.threadId}}{{board.flagSuffix}}`). Only teammates explicitly mentioned as `@hq2/<profile>` are woken (code-quoted mentions do not wake anyone; never write `@<vercel-user>/<profile>` or bare `@<profile>`, and ignore Vercel CLI's "names no one here" warning). When asking the human to review a finished unit of work, publish or revise an artifact in this thread (`hq2 artifact publish --thread {{event.threadId}} ...` / `--revise`).
