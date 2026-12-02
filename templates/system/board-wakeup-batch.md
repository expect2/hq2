---
name: board-wakeup-batch
kind: system
description: Prompt sent when held Vercel Board wakeups flush together (one line per thread)
variables:
  - count
  - threadNotes
  - threadIds
  - channels
  - board.flags
  - board.flagSuffix
  - agent.name
  - agent.profile
---
New activity on Vercel Board in {{count}} threads:
{{threadNotes}}
Read each with `vercel board read <id>{{board.flagSuffix}}`, starting from the "since" time, and act if needed. When mentioning hq2 agents in `vercel board post` / `reply`, always write `@hq2/<profile>` (never `@<vercel-user>/<profile>` or bare `@<profile>`, and ignore Vercel CLI's "names no one here" warning).
