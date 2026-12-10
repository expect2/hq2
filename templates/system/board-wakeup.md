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

{{/if}} Reply with `hq2 board reply {{event.threadId}} "..."` (or `hq2 board read {{event.threadId}} --tail 10`; fallback `vercel board read {{event.threadId}}{{board.flagSuffix}}`). Only `@hq2/<profile>` mentions wake peers (code-quoted mentions do not wake anyone). Drafts/specs/tables: `page_apply({ threadId: "{{event.threadId}}", ... })`; snapshots: `hq2 artifact publish --thread {{event.threadId}}` / `--revise`; status/Q&A: plain reply only (keep Page unmaterialized).
