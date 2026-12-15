# S4 project profile

Repository facts the `plan-milestone` skill refers to by name. Current code and
docs win over this file; when they disagree, fix this file in the same PR.

## Tracker

- Repo: `rh-aiservices-bu/s4`, GitHub milestones only. Milestone titles carry their execution order: `M<N> - <theme>` (`M1 - Quick wins: correctness`). A new milestone gets the next free `M` number.
- Two kinds of comment on an issue:
  - **Spec comment**: starts with `**Spec (YYYY-MM-DD)**` and then the headings of `references/work-item-template.md`, verbatim. The newest one replaces older ones in full.
  - **Decision comment**: dated, signed by the maintainer, starts with `Decision (YYYY-MM-DD)`. It is authoritative and overrides body and spec text.
- Issue bodies are never edited by this workflow.
- Labels in use: `bug`, `enhancement`, `question`, `documentation`, `duplicate`, `wontfix`, `good first issue`, `help wanted`, `dependencies`, `docker`, `github_actions`, `javascript`.
- Pipeline labels, created on first use if missing:

  ```sh
  gh label create pipeline/direct --color 0e8a16 --description "Small, obvious change; no blueprint"
  gh label create pipeline/light  --color fbca04 --description "Blueprint + one review"
  gh label create pipeline/full   --color b60205 --description "Blueprint, 3 reviewers, acceptance"
  ```

## Branching

- `dev` is the integration branch, `main` is the release branch. Every change reaches `dev` through a **pull request**; the dev ruleset requires it and allows force-push but no required checks, so green is a habit, not a gate.
- Milestone branch: `milestone-<N>-<kebab-theme>` from updated `dev`. Issue branch: `fix/<N>-<slug>` (bug, including bug+enhancement), `feat/<N>-<slug>` (enhancement), `docs/<N>-<slug>`, `chore/<N>-<slug>`.
- Commit subject: `<type>(<scope>): <summary> (#<N>)`. Stage explicit paths, never `git add -A`; in omp prefer `eval`'s `commit.draft()`.
- Execution is sequential on one milestone checkout. Separate per-issue worktrees only when the plan proves the files are disjoint and the user accepts one `npm install` per worktree.

## Verification

Authoritative gates — do not invent substitutes:

| Change touches | Gate |
|---|---|
| `backend/` | `npm run test:backend` (eslint `--max-warnings 0`, `tsc --noEmit`, jest + coverage) |
| `frontend/` | `cd frontend && npm run ci-checks` |
| `charts/` | `make helm-lint` and `make helm-template NAMESPACE=s4` |
| dependencies | `npm run audit` (production trees, all three) |
| `docker/` | PR CI container build is the only image proof; local RGW proof per below |
| S3/RGW semantics | run the shipped `rgw-standalone` binaries (skill `validate-rgw-base-image-locally`) |

- No `docker`/`podman`/`buildah`, no root, no image build in the agent container. Say "needs CI" and mean it.
- UI work runs against the dev server on the host: read `logs/` first, reach it at `host.containers.internal`, verify in a browser (Playwright when available).
- The E2E/RGW technique for S3 behaviour: pull the base-image layer anonymously from `icr.io`, extract under `/workspace/logs`, run `rgw-standalone` with a scratch `ceph.conf` (writable `run-dir`, `dbstore_config_uri = file:...`, `rgw_posix_*` paths on real storage), drive it with `curl --aws-sigv4` or `s5cmd`.

## Sizing

S4 is a small codebase: one issue is one work item, and a milestone is two to
four work items. Weight by what the item can break, not by line count.

**Hard triggers** — any one of them forces `full`:

- auth, JWT, the SSE ticket flow, or CORS behaviour;
- `docker/entrypoint.sh`, RGW config, or anything that can lose or corrupt the data volume;
- a change in S3-observable behaviour (status codes, error codes, policy, xattrs, multipart);
- the settings round-trip (anything that reads `***REDACTED***` or writes a secret);
- a chart value that changes what an existing release does on upgrade;
- more than three files across two or more trees (`backend/`, `frontend/`, `docker/`, `charts/`).

`light` needs a real exemplar in the repository and an empty *Open questions*
section. `direct` is for docs, labels, wording, and one-file mechanical fixes.
Anything with an open question is `full`.

## Layout

- `backend/` — Fastify 5 API: `src/routes/api/`, `src/plugins/` (auto-loaded), `src/utils/`, `src/schemas/`, tests in `src/__tests__/`.
- `frontend/` — React 18 + PatternFly 6: `src/app/components/`, `src/app/services/`, `src/app/utils/`, i18n in `src/i18n/locales/*`.
- `docker/` — `Dockerfile` (multi-arch, `TARGETARCH`), `entrypoint.sh` (supervises rgw on 7480 and the Node server on 5000), `config` (RGW config).
- `charts/s4/` — Helm chart; `values.yaml` is the contract users read.
- `docs/` — user-facing docs; a user-visible behaviour change updates them in the same issue.

## Roles

| Role | Agent | Notes |
|---|---|---|
| Orchestrator | root | plan file, summaries, user dialogue |
| Grouper | `task` | fresh per run |
| Plan reviewer | `reviewer` | adversarial, read-only |
| Item author | `task` | read-only except `gh issue comment`; batched one per issue |
| Audit | `reviewer` | re-run on a populated milestone |

`task` and `reviewer` are configured on different model families: construction
and judgment never come from the same model. Never pass a model selector on a
task item; change the role's agent if a different tier is needed.

Reports: the full text goes to the path named in the brief; the final message is
at most ten lines. Results are archived at `agent://<id>`.

## Artifacts

All transient artifacts live in `/workspace/logs/` (gitignored) — the plan is a
working document, not repository content:

- plan: `logs/milestone-<N>-plan.md`;
- plan review: `logs/milestone-<N>-plan-review-<round>.md`;
- retrospective: `logs/milestone-<N>-retro.md`, written after the milestone merges;
- PR draft: `logs/milestone-<N>-pr-draft.md` (see `/skill:implement-milestone`).

## Identity

The user owns git pushes, pull requests and closing issues or milestones. The
planning and implementation skills do not push, do not open PRs and do not
close tracker items; they stop and report.
