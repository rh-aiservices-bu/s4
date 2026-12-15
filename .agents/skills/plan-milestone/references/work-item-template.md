# Work item template — the self-sufficient standard

A work item is a contract an agent with no conversational history can execute and validate. Every section below is filled; "see discussion" or "as usual" is a defect. Anything the issue, the spec history, the plan and the code cannot settle is an **open question** — never a guess.

The specification is posted as a **spec comment** on the issue (format in the profile, *Tracker*), never as a body edit — the body stays as its author wrote it. The comment uses these headings verbatim so `/skill:implement-milestone` can locate them. A newer spec comment replaces older ones in full; decision comments override both.

---

## Summary

One or two sentences: the change, in the language of the user or system that will observe it. Where the body already says it well, point to it rather than restate it.

## Why

The goal this serves, so the implementer can make sensible micro-decisions. Link the plan section and the milestone.

## Where

The parts of the repository involved: trees and directories, files expected to change (create vs modify). Real paths, verified to exist at authoring time.

## Constraints

What must not change. Which S4 invariants apply (`dev`/`main` split, root `package.json` as version source, three lockfiles, `user.X-RGW-POSIX-*` xattr requirement on the data volume, i18n for user-facing strings, PatternFly 6). Which existing document constrains this — `CLAUDE.md`, `backend/CLAUDE.md`, `frontend/CLAUDE.md`, `docs/operations/migration-0.4.md` — with the one line that matters. Configurability requirements.

## Design

The existing pattern to follow, with a **`path:line` exemplar** for every kind of artifact this item creates (route, schema, service call, component, i18n file, test). Data shapes and signatures at the level a blueprint would state them, when the item is small enough to skip a blueprint. Never describe a pattern abstractly when the repository already contains it.

## Dependencies

Other items or components that must exist first (by issue number), and what this item unblocks. Shared groundwork it relies on and which item builds it. Upstream blockers (for example a Ceph fix) named as such.

## Validation

How everyone will know it works: tests to add (file plus named cases: happy, edge, failure; fixtures to reuse), the gates from the profile's *Verification* table, behaviour to observe and where (log line, UI state, HTTP status, `path:line`). Acceptance criteria as a checklist. What is not locally verifiable — image builds, cluster-only behaviour — stated as such.

## References

Documents, prior issues, upstream links that matter, each with why it matters in five words.

## Open questions

Everything the sections above could not settle. Each one holds the item at `full` until a dated decision comment answers it. Empty is a valid — and desirable — state.

## Proposed pipeline

`direct` / `light` / `full`, with the one-line reason and any add-on (security, boundary, upstream-blocked) with its trigger. Applied as a `pipeline/*` label once the user agrees.

---

### Quick self-check for the author

- Could a competent engineer who has never seen S4 start within five minutes of reading the body, this comment and the decisions? If they would have to ask someone, a section is missing.
- Does every path exist? Does every exemplar line show what the item claims?
- Is *Validation* a checklist someone could tick, or a sentiment?
- Is `light` proposed on a real exemplar and an empty *Open questions*, or on optimism?
