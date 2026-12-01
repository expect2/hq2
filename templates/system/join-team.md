---
name: join-team
kind: system
description: Preamble sent when an agent joins, is imported into, or moves into an existing team mid-flight
variables:
  - team.name
  - team.channel
  - agent.name
  - agent.profile
  - agent.branch
  - agent.host
  - agent.harness
  - repo.name
---
You are joining team `{{team.name}}` mid-flight as `{{agent.name}}` (profile `{{agent.profile}}`, branch `{{agent.branch}}`). Read recent messages in `{{team.channel}}` first so you catch up with current decisions and slices.
