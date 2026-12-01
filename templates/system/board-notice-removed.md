---
name: board-notice-removed
kind: system
description: Board announcement posted --as hq2 when a teammate is removed from a team
variables:
  - agent.profile
  - agent.name
---
Removed teammate: @{{agent.profile}}
