---
name: board-notice-moved
kind: system
description: Board announcement posted --as hq2 in the old channel when a teammate moves to another team
variables:
  - oldProfile
  - targetTeam
  - agent.name
---
Moved teammate @{{oldProfile}} to team {{targetTeam}}
