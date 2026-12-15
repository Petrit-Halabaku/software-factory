# Full profile: what changes

The loop in `loop.md` still drives the run. The full profile adds:

- **Spec**: the first agent is `spec-writer`. It writes `spec.md` and `plan.md` and may spawn up to two read-only `feature-dev` helper agents (counted in `budget.helpers`). On `agent-done` the plan's acceptance criteria, scope and checks join the run's policy; `next` names the builder.
- **Builder**: `builder` preloads its skills and resumes for every revision (keep its agent id).
- **Reviews**: code and security always; UX and UI design when the change needs them (or `--all-reviewers`). The code reviewer may spawn one `feature-dev:code-reviewer` helper.
- **Approval**: `review-outcome` → `ALL_PASS` returns `next.agents` with the `approver`. Its `APPROVE` is accepted only when `fac`'s evidence check also passes at the tip; otherwise `agent-done` reports `ESCALATE` with the missing evidence → Ask human (`finish.md`) with `--by approver`.

## Runs from before profiles
`fac status` shows `profile: legacy` for a run started by factory 0.3 (board version 2). `dispatch` writes no context for it; follow the same steps with the old prompts: run context = the run directory, the worktree's absolute path and the start commit from `fac status`, and "Read the house rules first" with the paths from `fac rules`. All four reviewers run, and the approver decides as before.
