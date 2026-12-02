---
name: quota-reset-resume
kind: system
description: Prompt sent to an agent when its harness usage quota resets so it can catch up on the team handoff thread and resume deferred work
variables:
  - agent.name
  - agent.profile
  - agent.harness
  - team.name
  - team.channel
  - handoff.threadId
  - handoff.originThreadId
  - handoff.instruction
  - handoff.interruptedSection
  - handoff.notesSection
  - board.flags
  - board.flagSuffix
---
Your {{agent.harness}} usage quota has reset and you are back online.

{{handoff.instruction}}
{{#if handoff.interruptedSection}}

{{handoff.interruptedSection}}
{{/if}}
{{#if handoff.notesSection}}

{{handoff.notesSection}}
{{/if}}
