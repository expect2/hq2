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

{{/if}} Reply with `hq2 board reply {{event.threadId}} "..."` (or `hq2 board read {{event.threadId}} --tail 10`; fallback `vercel board read {{event.threadId}}{{board.flagSuffix}}`). Only `@hq2/<profile>` mentions wake peers (code-quoted mentions do not wake anyone). Surface rule for thread {{event.threadId}}: co-authored drafts/outlines/specs/tables -> `page_apply({ threadId: "{{event.threadId}}", ... })` (or `hq2 page apply --json-stdin`); immutable review snapshots (diffs, verification reports, screenshots) -> `hq2 artifact publish --thread {{event.threadId}}` (or `--revise`); status questions / quick Q&A -> plain Board reply only (keep Page unmaterialized).
