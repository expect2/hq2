---
name: board-notice-joined
kind: system
description: Board announcement posted --as hq2 when an agent joins a team
variables:
  - agent.name
  - agent.profile
  - agent.harness
  - agent.host
  - agent.branch
  - team.name
---
Joined team: @{{agent.profile}} ({{agent.harness}} on {{agent.host}}, branch `{{agent.branch}}`)
