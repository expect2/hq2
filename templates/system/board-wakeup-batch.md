---
name: board-wakeup-batch
kind: system
description: Prompt sent when multiple queued Vercel Board wakeups flush together
variables:
  - count
  - threadIds
  - channels
  - board.flags
  - board.flagSuffix
  - agent.name
  - agent.profile
---
New activity on Vercel Board across {{count}} threads ({{threadIds}}). Read those threads with `vercel board read <id>{{board.flagSuffix}}` and act on them if needed. When mentioning hq2 agents in `vercel board post` / `reply`, always write `@hq2/<profile>` (never `@<vercel-user>/<profile>` or bare `@<profile>`, and ignore Vercel CLI's "names no one here" warning).
