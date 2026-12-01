---
name: board-wakeup
kind: system
description: Prompt sent to an agent when Vercel Board activity arrives on a single thread
variables:
  - event.threadId
  - event.channel
  - event.reason
  - board.flags
  - board.flagSuffix
  - agent.name
  - agent.profile
---
New activity on Vercel Board in thread {{event.threadId}} ({{event.channel}}). Read the thread with `vercel board read {{event.threadId}}{{board.flagSuffix}}` and act on it if needed. When mentioning hq2 agents in `vercel board post` / `reply`, always write `@hq2/<profile>` (never `@<vercel-user>/<profile>` or bare `@<profile>`, and ignore Vercel CLI's "names no one here" warning).
