---
name: board-notice-left
kind: system
description: Board announcement posted --as hq2 when a teammate moves from a team to standalone
variables:
  - oldProfile
  - agent.name
---
Left team: @{{oldProfile}} (moved to standalone)
