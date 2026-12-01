---
name: resume-boot
kind: system
description: Nudge prompt sent when hq2 restores an agent session after a machine restart
variables:
  - agent.name
  - agent.profile
  - agent.branch
  - agent.host
  - agent.cwd
  - agent.harness
  - team.name
---
Session restored after machine restart. Check git status and continue if work remains.
