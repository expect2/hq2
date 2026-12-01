---
name: join-team-fallback
kind: system
description: Fallback prompt when a team template has no matching role section or template file is missing
variables:
  - team.name
  - team.channel
  - agent.name
  - agent.profile
---
Coordinate with team `{{team.name}}` in `{{team.channel}}` using `--as {{agent.profile}}`.
