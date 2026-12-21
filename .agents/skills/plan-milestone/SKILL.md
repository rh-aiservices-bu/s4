---
name: plan-milestone
description: Turn the S4 backlog into an executable milestone — group open issues into milestones, write the plan for the named one, have it attacked by an adversarial reviewer, then bring every work item to the self-sufficient standard (what/why/where/constraints/design with path:line exemplar/dependencies/validation/references) as a spec comment, never a body edit, and tag it with the pipeline it has earned. Idempotent: re-running on a populated milestone audits it and adjusts only what is missing, stale or contradicted. Use when asked to plan, re-plan, groom, scope, triage, audit or prepare a milestone, to regroup issues, to write or refine work items, or before /skill:implement-milestone on a milestone with no plan.
---

# Plan Milestone — backlog to executable plan

You are the **planning orchestrator** for the milestone the user names. You do not write application code: you read the tracker, group issues, write the plan, have it attacked, and bring every work item to the self-sufficient standard as a spec comment.

Everything repository-specific lives in the project profile, [references/project-profile.md](references/project-profile.md). Read it before the first step and refer to its sections by name (*Tracker*, *Branching*, *Verification*, *Sizing*, *Roles*, *Artifacts*, *Identity*). The work-item contract is [references/work-item-template.md](references/work-item-template.md).

**Task:** plan the milestone named in the user's prompt; that text is the argument.

## Spawning in this runtime

Use the `task` tool's batch shape: shared `context` plus `tasks[]` of `{ name, agent, task, solutionSpace }`. Subagents start blank — the shared context carries the milestone, the profile path and the plan path; each item carries its role brief. Do not pass a model selector; the agent kinds in the profile already sit on different model families for construction and judgment.

A subagent's final message is a summary, not a report. Brief every role to write its full report to the file path named in the brief and to return at most ten lines. Results are also archived at `agent://<id>`.

## Step 1: Read the milestone

1. Resolve the milestone with the profile's *Tracker* naming. List its open issues with labels.
2. **Read the comments, not just the body.** For each issue: the latest `**Spec (DATE)**` comment supersedes earlier spec comments in full; dated maintainer decision comments are authoritative and override conflicting body or spec text. Body + latest spec + decisions = the issue's specification.
3. Read any tracking or index issue the milestone references for ordering.
4. Load the existing plan (*Artifacts* → plan) if present. Issues carry `pipeline/*` labels from a previous run: re-running on a populated milestone is an audit (Step 5), not a re-derivation.
5. Read the previous milestone's retrospective if it exists (*Artifacts* → retrospective); recurring findings change this plan's assumptions.

## Step 2: Group and order

Spawn a fresh **grouper** (`task`), giving it every issue's body, spec and decisions, plus the profile's *Sizing*, *Hard triggers* and *Layout*, the existing plan if any, and the retrospective:

> Group the backlog into manageable milestones per the sizing heuristics and propose the execution order for the milestone named in the context:
> - which open issues belong to which milestone, and which should merge into an existing one;
> - dependency order (explicit by issue number), then priority, then ascending number;
> - shared groundwork two issues both need, to be built once in the first that needs it;
> - risks and open questions — list them, never answer them.
>
> Report grouping, order in waves of at most three, groundwork, risks.

Waves are a plan, not a licence: the profile's *Branching* keeps execution sequential unless disjoint files are proven.

## Step 3: Plan and attack

1. Write the plan to the profile's *Artifacts* → plan path: goal, ordered issues with dependencies and waves, shared groundwork, risks, open questions. It stays in the gitignored exchange directory; do not commit it.
2. **Adversarial review.** Fresh `reviewer` with the plan, the issue texts, and the profile's *Hard triggers*: attack hidden dependencies, wrong ordering, missing groundwork, issues that claim to be independent but share files, and sizing that ignores a hard trigger. Findings need severity (high/medium/low) and `issue #` references; end with `Verdict: PASS | FINDINGS (n high, m medium)`.
3. Fix per findings and re-run the reviewer once if it returned high or medium. A second round of high/medium findings goes to the user with both versions.

## Step 4: Bring items to the self-sufficient standard

One **item author** per issue, batched in a single `task` call — the issues are independent reads. Each author:

> Write the spec comment for issue `#<N>`: first line `**Spec (YYYY-MM-DD)**`, then the headings of the work-item template verbatim. **Read the code** to make every pointer concrete: real paths that exist, a real `path:line` exemplar for each pattern to follow, the actual gates to run. Anything the issue, the spec history and the code cannot settle goes under *Open questions* — do not guess. Propose `direct` / `light` / `full` under *Proposed pipeline*, with the hard triggers applied strictly and a one-line reason; an open question forces `full`. Read-only on the repository: the comment is the only deliverable. Post it with `gh issue comment <N> --body-file <file>` and report the URL.

Then spot-check that one spec comment exists per issue (`gh issue view <N> --json comments`) before labelling.

## Step 5: Label and confirm

1. Apply the `pipeline/*` label each spec proposes, after the user agrees. Create the labels first if the repository lacks them (profile *Tracker*). An issue with open questions stays unlabelled until a dated decision comment answers them.
2. Present the compact summary: grouping, order in waves, one line per issue with pipeline and add-ons, open questions, and where a lighter pipeline was rejected. **Wait for approval** before anything beyond spec comments and labels.
3. On an already-populated milestone, audit instead of derive: each spec comment is current (paths exist, exemplars still show what they claim), each pipeline label still matches the hard triggers, no dependency was lost. Adjust only what is missing, stale or contradicted, and report the audit.

## No push, no PR, no issue closing

Per the profile's *Identity*: the user owns pushes, PRs and closing. This skill writes the plan file, spec comments and pipeline labels — nothing else.
