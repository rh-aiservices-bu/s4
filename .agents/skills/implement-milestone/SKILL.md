---
name: implement-milestone
description: Execute a GitHub milestone in rh-aiservices-bu/s4 issue by issue with isolated plan, blueprint, implementation, review, verification, and acceptance agents. Use when asked to work a milestone, e.g. "/skill:implement-milestone 1" or "/skill:implement-milestone \"Quick wins: correctness\"", optionally followed by issue numbers.
---

# Implement Milestone (S4)

Execute the milestone named by the invocation arguments as orchestrator and project manager. The user's instructions take precedence over this skill.

Read [references/workflow.md](references/workflow.md) completely before any milestone action. It is a required control workflow: its approval pause, role separation, review loop, root spot-check, changelog discipline, and its ban on pushing, opening PRs and closing issues all apply.

This is a multi-agent workflow. Spawn fresh subagents for each role — planners, implementers, reviewers, verifiers and acceptors never share a session, and no agent reviews its own work. The orchestrator's own spot re-run is never delegated.

Invocation:

```text
/skill:implement-milestone 1
/skill:implement-milestone "Quick wins: correctness" 20 24
```
