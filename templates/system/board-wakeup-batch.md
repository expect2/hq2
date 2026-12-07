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

Reply directly with `hq2 board reply <id> "..."` (fast) where the inline messages have everything you need, or read earlier context with `hq2 board read <id> --tail 10` (fallback: `vercel board read <id>{{board.flagSuffix}}`). Keep every reply and artifact (`hq2 artifact publish --thread <id> ...`) strictly scoped to its originating thread ID — never mix threads. Only teammates explicitly mentioned as `@hq2/<profile>` are woken (code-quoted mentions do not wake anyone; never write `@<vercel-user>/<profile>` or bare `@<profile>`, and ignore Vercel CLI's "names no one here" warning).
