# Finishing a run

## Merge back
1. Write `factory/.cache/merge-notes.md` from the agents' files: `## Summary` (from build.md), `## Tests` (the recorded checks and their results from `fac status`, and the approver's checks in full), `## Before you commit` (manual actions and remaining risks from the reviews or approval), and `## Suggested commit message` in a code block. The message describes the feature only: no factory, run ids or agents.
2. `fac merge-back --notes-file factory/.cache/merge-notes.md`. It re-checks the approval commit, the risk, the evidence, the branch, HEAD, exclusions and the patch before changing anything, then applies the diff to the working tree only and verifies the index and HEAD are untouched.
   - `UPGRADED` or `ESCALATED` → the final diff needs more than the profile that approved it: carry on from `fac status` `next`.
   - `STALE_APPROVAL`, `EVIDENCE` → carry on from `next`, or Ask human.
   - Any other error → Ask human with the error and its details. Nothing changed in the checkout, except after `APPLY`: show the human `git status`.
3. Tell the human: the changes are on `<branch>`, **uncommitted and unstaged**; where `merge.md` is; its follow-ups; and that `git branch -D <factoryBranch>` removes the factory branch once they have committed.

## Ask human
`fac escalate --by <orchestrator|approver|builder|planner|spec-writer> --reason "<one line>"`. Then stop and say:

> Escalated: <reason>. Details: `<escalation.md>`. Run `/factory approve [note]` to apply it as unstaged changes, or tell me what to change.

If the human replies with changes: `fac revise --human`, send the builder their request (as in a revision), `fac agent-start`, `fac agent-done`, `fac commit-round`, and carry on from `next`. Human revisions do not count against the automatic limit.

## Human approval
`/factory approve [note]` → `fac approve [--note "<note>"]` (`STATE`: nothing is waiting; `NO_BUILD`: nothing committed; say so and stop), then Merge back above. A human approval stands in for the evidence check, never for `POLICY`, `GUARD` or `CONFLICT`.
