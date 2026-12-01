---
name: resume-crash
kind: system
description: Nudge prompt sent when hq2 restarts an agent session after an unexpected exit
variables:
  - agent.name
  - agent.profile
  - agent.branch
  - agent.host
  - agent.cwd
  - agent.harness
  - team.name
---
Session restarted after unexpected exit. Check current state and continue.
