# S4 Milestone Execution Workflow

## Purpose and control model

Run one GitHub milestone of `rh-aiservices-bu/s4` issue by issue. Preserve this chain:

- The root agent orchestrates, integrates, talks to the user, and personally runs one factual gate.
- Fresh agents plan and blueprint (read-only), implement, review, verify and accept.
- Every role gets a blank session: subagents do not see this conversation, so pass the full spec, the blueprint and absolute paths. Never spawn an "assistant" that only repeats the previous agent's summary.

Role assignment (agent kinds, not pinned models — the configured model for a kind may change):

| Role | Agent | Fresh per | Notes |
|---|---|---|---|
| Orchestrator | root | milestone | talks to the user, integrates, spot-checks |
| Plan | `scout` (read-only) | milestone | one plan for the whole milestone |
| Blueprint | `scout` (read-only) | issue | file-level change list, zero open questions |
| Implement | `task` | issue, and per fix round | writes only inside its worktree |
| Review | `reviewer` + `security-reviewer` | issue, per round | both read-only; neither is the implementer |
| Verify | `reviewer` (runs commands) | issue, after integration | judges output, quotes it |
| Accept | `reviewer` | issue, last | read-only, may disagree with everyone |
| Mechanical | `sonic` | as needed | changelog entries, commit subjects, PR draft |

`task` and `reviewer` are configured on different model families, which is the point: construction and judgment never come from the same model. If a kind is unavailable, fall back to `task` for construction and `reviewer` for judgment, and say so in the report.

Run at most three subagents at once. One wave holds at most three issues or three reviewers. Fan independent work out in a single `task` call with `tasks[]`; never spawn one, wait, spawn the next.

Subagents share the filesystem. Give each an absolute path and forbid writes outside it. Only the root agent changes the main checkout and integrates.

Report cockpit status with `.cockpit/report` at start, at each phase change, and before stopping; that is a standing user rule, not optional.

## Repository authority and invariants

Before the first action read: `CLAUDE.md`, `backend/CLAUDE.md`, `frontend/CLAUDE.md`, the milestone description, and the complete body plus **all comments** of every selected issue. Dated maintainer decisions in comments override earlier text in the same issue. Current code and docs override memory.

Invariants that a milestone must not break:

- **Branches**: `dev` is the integration branch, `main` is the release branch. Milestone work branches from updated `dev` and ends in a PR to `dev`. `build-push.yml` only runs on push to `main`, so nothing below is exercised by a milestone branch except PR CI.
- **Version**: root `package.json` is the source of truth; `npm run version:sync` writes `appVersion` into `charts/s4/Chart.yaml`. Never bump a version or touch `backend/package.json`/`frontend/package.json` versions unless the user asked.
- **Lockfiles**: three of them (root, `backend/`, `frontend/`); root `postinstall` installs both subdirectories. Never run `npm audit fix --force` (it proposes breaking downgrades).
- **Container**: no `docker`/`podman`/`buildah` and no root in the agent container. Image builds happen in PR CI for both `linux/amd64` and `linux/arm64`; local claims about the image are limited to what `validate-rgw-base-image-locally` proves. The final image has no init system: `docker/entrypoint.sh` supervises rgw and the Node server.
- **RGW storage**: bucket and object metadata live in `user.X-RGW-POSIX-*` extended attributes on the data volume, so the volume must support `user.*` xattrs. Do not design work that assumes otherwise.
- **Frontend**: PatternFly 6, React 18, user-facing strings through `frontend/src/i18n` (all locales). No invented styling conventions.
- **Backend**: Fastify plugins auto-load; routes live under `backend/src/routes/api/`; errors go through `backend/src/utils/errorHandler.ts`.
- **Docs**: `docs/` mirrors user-facing behaviour. A user-visible change needs its doc update in the same issue; implementation detail does not go there.
- **Changelog**: every issue adds a concise entry under `## [Unreleased]` in `CHANGELOG.md`, written in user terms.
- **Other sessions** may be editing this checkout. Re-read a file before editing it and never revert changes you did not make.
- **Scratch**: `/workspace/logs/` is the only exchange directory and is gitignored; `/tmp` does not survive and may not support xattrs. Never use tracked or real project files as scratch.

Authoritative gates (do not invent substitutes):

| Change touches | Gate |
|---|---|
| `backend/` | `npm run test:backend` (eslint `--max-warnings 0`, `tsc --noEmit`, jest+coverage) |
| `frontend/` | `cd frontend && npm run ci-checks` (type-check, eslint, jest+coverage) |
| `charts/` | `make helm-lint` and `make helm-template NAMESPACE=s4` |
| dependencies | `npm run audit` (production trees, all three) |
| `docker/` | PR CI container build is the only image proof; local RGW checks per the skill below |
| S3/RGW semantics | run the real rgw binaries (see "Local S3 proof") |

## 1. Resolve and inspect

Parse the arguments as a milestone (`1`, `#1`, `M1`, or a title fragment) and an optional list of issue numbers.

1. `gh api repos/rh-aiservices-bu/s4/milestones --jq '.[]'` to resolve the milestone; `gh issue list --milestone <title> --state open`.
2. No open issues in it: stop and say so. This skill executes issue specifications; it does not invent work from a milestone description.
3. Fetch each selected issue with `gh issue view <N> --json title,body,comments,labels,state,createdAt,updatedAt`. Do not triage from list output.
   The issue's specification is body + latest `**Spec (DATE)**` comment (from `/skill:plan-milestone`; it replaces older spec comments in full) + dated decision comments, which override both. If a `pipeline/*` label is present, the issue was already sized — do not re-litigate it.
   The milestone plan lives at `logs/milestone-<N>-plan.md`; read it for order, waves and shared groundwork before planning anything yourself.
4. Extract dependencies, cross-milestone prerequisites, affected components and files, and any referenced version or environment.
5. `git status`, current branch, `git log --oneline -5`, and whether an earlier milestone branch exists. Do not disturb unrelated changes; if overlapping paths are dirty, ask.
6. Update `dev` from origin over HTTPS (`git fetch origin dev`, fast-forward the local branch). Create `milestone-<N>-<kebab-title>` from it, or resume its committed state. Never reset or force an existing branch.

Retry a failed GitHub or network call once, then report the infrastructure block instead of guessing.

## 2. Plan and obtain approval

Spawn one fresh `scout` planner with the milestone description and every selected issue specification. Require:

- execution order, with explicit dependencies first, then priority, then ascending issue number;
- which issues share files or groundwork (shared groundwork is built once, in the earliest dependent issue);
- per-issue components touched, the gate commands that will prove it, and the verification that cannot run locally;
- open product or architectural questions;
- anything in the issue that contradicts current code.

The root checks the plan against the source material, presents a compact plan plus open questions, and **waits for explicit approval**. Resolve material questions now. Approval does not authorize pushing, opening a PR, closing issues, or widening scope.

**Parallelism default**: S4 milestones are two or three small issues that usually overlap `CHANGELOG.md` and the same routes. Unless the plan shows disjoint files *and* the user approves the cost of one `node_modules` install per worktree, execute sequentially in the milestone branch's checkout.

## 3. Execute each issue

### 3.1 Branch

Off the milestone branch: `fix/<N>-<kebab-title>` for `bug` (including bug+enhancement), `feat/<N>-<kebab-title>` for `enhancement`, `docs/<N>-<kebab-title>` for `documentation`.

If working in a worktree (approved parallelism only): absolute path under `/workspace/logs/worktrees/issue-<N>`, one per issue, never inside a component directory. Each worktree needs its own `npm install`.

### 3.2 Blueprint

Fresh read-only `scout`, given the issue, its comments, the plan entry, the relevant `CLAUDE.md` paths and the checkout path. Require:

1. File-by-file changes at symbol/route/schema level, including i18n keys, error mapping, config defaults and docs.
2. Existing exemplar anchors with `path:line` for every new pattern.
3. The exact gates to run and the acceptance criteria each one covers.
4. Which behaviour cannot be verified in this container and how the PR will say so.
5. Explicit non-goals.

Zero open questions allowed. If issue, code and docs cannot settle an ambiguity, stop and ask. An ambiguous blueprint must never reach implementation.

### 3.3 Implement

Fresh `task` implementer with the issue, blueprint, absolute checkout path, and the relevant `CLAUDE.md`. Permitted edits only in that checkout.

Require it to read the exemplars, follow the blueprint, add or update tests where the gate needs them, run the issue's gates, and report files changed, command output, deviations and omissions. It may resolve trivial drift if reported; it stops on a real contradiction instead of redesigning.

Commit subject: `<type>(<scope>): <summary> (#<N>)`. Stage explicit paths — never `git add -A`. In omp, prefer the `eval` `commit` namespace (`d = await commit.draft(); await d.commit(...)`), which captures only the lines this work wrote and leaves other sessions' edits alone. Do not edit `CHANGELOG.md` in the issue branch when work is parallel; the root writes it during integration.

### 3.4 Review loop

Spawn reviewers in parallel, distinct remits:

1. `reviewer` — conformance both ways: everything in the spec present, nothing unexplained, non-goals respected, acceptance criteria covered.
2. `reviewer` — correctness and fit: error handling, existing patterns, simplicity, speculative abstraction, tests that would actually catch the bug.
3. `security-reviewer` — trust boundaries, secrets in logs, auth path, S3 request handling, injection, dependency risk.

Findings need severity (high/medium/low), `file:line` and a failure scenario. No high or medium finding advances. Route fixes to a fresh `task`, commit `fix: address review findings for #<N> (round <R>)`, re-review with fresh agents. Three rounds maximum, then report what is unresolved.

### 3.5 Integrate sequentially

In plan order, in the milestone checkout:

1. Merge the issue branch (`--squash --no-commit`).
2. Add the `[Unreleased]` changelog entry in user terms.
3. Inspect the diff and stage only intended paths.
4. Commit `<type>(<scope>): <summary> (#<N>)`.
5. Remove the issue worktree if one was used; delete the branch only with the safe delete form. If squash history blocks it, leave the branch and say so — never force-delete.

Conflicts are resolved by re-reading both issue intents, and the resolution is recorded in the report.

### 3.6 Verify after integration

Fresh `reviewer` on the milestone branch, quoting real output, judging:

- the gates from the table above that the touched paths require;
- `npm run audit` when dependencies changed;
- targeted tests for each issue's acceptance criteria, plus the tests of callers whose asserted output changed;
- UI work: the dev server runs on the host — read `logs/` first, reach it at `host.containers.internal`, verify in a browser (Playwright when available). If no runtime can show the surface, say "not locally verifiable" instead of asserting it works;
- chart work: `make helm-lint`, `make helm-template NAMESPACE=s4`, and read the rendered output for the changed keys;
- docker work: state that only PR CI proves the image;
- every acceptance criterion marked met, unmet, or not locally verifiable.

A failure blocks the next integration. Route fixes to a fresh `task` on the milestone branch, commit `fix: resolve verification issues (#<N>)`, re-verify freshly.

### 3.7 Local S3 proof

S3 semantics cannot be judged by reading code. When an issue turns on what RGW answers, use the `validate-rgw-base-image-locally` skill: pull the base image layer anonymously from `icr.io`, extract it, run `rgw-standalone` against a scratch `ceph.conf` (writable `run-dir`, `dbstore_config_uri = file:...`, `rgw_posix_*` paths under `/workspace/logs`), then drive it with `curl --aws-sigv4` (curl 8.12 in the image), `s5cmd`, or a small SigV4 client. Clean up the extraction and the test data afterwards.

This is also how you test long keys, xattrs, bucket policy and multipart behaviour. Put the exact request/response pairs in the issue's status comment.

### 3.8 Independent acceptance

Fresh read-only `reviewer` gets the spec, blueprint, integrated and fix SHAs, the reviews and the verification report. Tell it that disagreement is the purpose. It returns `ACCEPTED` or `NOT ACCEPTED` with evidence on:

1. The diff contains everything asked and nothing unexplained.
2. The reviews and verification actually engaged this diff; sample their claims against the code.

The root then personally runs one cheap representative gate — the issue's targeted test, `tsc --noEmit`, or `make helm-lint` — and never delegates it. Failing acceptance routes code gaps to a fresh fixer; weak evidence routes to fresh reviewers. Accept only when every control holds.

### 3.9 Record without closing

Post one GitHub comment per issue containing: milestone branch and commit, gates run with results, deferred verification, acceptance outcome and rounds, scoped deferrals, and the linkage to the next issue if any. Leave the issue open.

File a separate issue for a genuine out-of-scope discovery, with labels and milestone. Do not widen the current issue.

## 4. Wrap up

1. Clean the tree, prune worktree metadata, and confirm the milestone branch is coherent. Report retained branches and why.
2. Confirm each issue has its `[Unreleased]` entry; consolidate wording only in a separate `docs:` commit.
3. Write `logs/milestone-<N>-pr-draft.md` (gitignored, not committed): title, per-issue summary in user terms, gates run and deferred, follow-ups, and a separate `Closes #<N>` line per issue. It is the body of the PR the user will open.
4. Do not push, open a PR, close issues, or close the milestone.
5. Report: per issue result, review rounds, verification, acceptance, commit; then totals, new issues, local verification gaps, user actions needed, and changelog/PR-draft state.

## Failure and interruption

- Code contradicts the issue: stop that issue, note the conflict in its comment, continue only with independent unblocked issues.
- Cross-milestone prerequisite missing (for example an upstream ceph fix for a `File name too long` issue): stop that issue; do not implement a workaround that the milestone did not ask for.
- Gate cannot run in this container: record "needs host/CI", never claim it passed.
- Interrupted: commit only coherent work, leave the milestone branch resumable, and report the exact resume point with the issue, branch and last green gate.
