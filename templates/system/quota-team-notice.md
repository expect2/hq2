---
name: quota-team-notice
kind: system
description: Message posted to a team's Board channel when a teammate hits usage quota so healthy teammates can decide how to route or defer the work
variables:
  - agent.name
  - agent.profile
  - agent.harness
  - agent.role
  - team.name
  - team.channel
  - quota.resetsIn
  - quota.resetsAtClock
  - quota.resetsAt
  - handoff.mentions
  - handoff.routingHint
  - handoff.originThreadId
  - handoff.originLine
  - handoff.taskSummary
  - board.flags
  - board.flagSuffix
---
[quota] {{handoff.mentions}}
`{{team.name}}/{{agent.name}}` (`@hq2/{{agent.profile}}`, {{agent.harness}}) hit its usage quota. Resets in {{quota.resetsIn}} ({{quota.resetsAtClock}}); hq2 will automatically ping it back after reset.
{{#if handoff.originLine}}
{{handoff.originLine}}
{{/if}}
{{handoff.taskSummary}}
{{handoff.routingHint}}
