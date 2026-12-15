# The run loop (every profile)

`fac` decides the next step; you carry it out. `start`, `agent-done`, `commit-round`, `checks-run`, `review-outcome`, `approve-check` and `status` return `next`:

| `next.step` | Do |
|---|---|
| `spawn` | For each entry of `next.agents` (or each role in `next.roles`: `fac dispatch <role>` gives its entry), spawn it, all in one message when there are several. |
| `commit-round` | `fac commit-round` |
| `checks-run` | `fac checks-run` |
| `review-start` | `fac review-start`, then spawn every entry of its `agents` in one message |
| `review-outcome` | `fac review-outcome` |
| `revise` | `fac revise`, then resume the builder (below) |
| `approve-check` | `fac approve-check` |
| `merge-back`, `ask-human` | Read `finish.md` in this folder |
| `wait` | wait for the completion notifications of `roles` |

Lost track? `fac status` prints `next`.

## Spawning an agent
An entry is `{ role, subagent_type, model, effort, context, resume }`. Call the Agent tool with that `subagent_type`, `model` and `effort` (leave `effort` out when it is null), `run_in_background: true`, and this prompt, nothing else: *"Your run context: `<context>`. Read it first, completely; it names your inputs, your outputs and your checks."* Right after the call returns the agent id: `fac agent-start <role> --agent-id <id> [--pass <N>] --task "<few words>"`.

On its completion notification: `fac agent-done <role>`, or `--blocked "<reason>"` if it replied `BLOCKED:`.
- A builder's `agent-done` → `fac commit-round`. Its output may report `escalated` (the diff needed a bigger profile: the run's policy, reviewers and checks widened). Say the new profile and reason in one line and carry on from `next`; if it is now `full`, Read `full.md`.
- A reviewer's `agent-done` with `valid: false` → its report is missing or malformed. Resume that reviewer once with SendMessage: *"Write your report with the Write tool to exactly `<report>`, line 1 `Review: <area>`, line 2 `Result: PASS|CHANGES`."*, then `fac agent-done <role>` again. Still invalid → it counts as CHANGES.
- `blocked` from a planner or builder → read its reason. Missing information the human must give → Ask human (`finish.md`). Work bigger than the profile → `fac profile --to <standard|full> --reason "<why>"`, then follow `next`.

## Revisions
`review-outcome` → `REVISE`: `fac revise` returns `agent` (with `resume`, the builder's id, and a context listing the reports to address). SendMessage the builder by that id: *"Revision. Your run context `<context>` lists the review reports to address. Fix or dispute every blocker and should-fix finding, re-run the checks, append `## Revision <n>` to build.md, reply BUILT."* Then `fac agent-start <role> --agent-id <same id> --task "revision <n>"`. If it cannot be resumed, spawn a new one from the same entry and record its new id with `fac agent-start <role> --agent-id <new id>`. On completion: `fac agent-done`, `fac commit-round`, and on from `next`.
`EXHAUSTED` → Ask human with "reviews still request changes after <revisions> revision rounds".

## When an agent fails
A notification that says failed or stopped (an API error, a limit, the session exiting) is not a result. Check its output file first: complete → `fac agent-done <role>` as usual. Missing or partial → resume that agent once with SendMessage (after the reset time if one is named; if that is more than a few minutes away, tell the human the run is paused and stop). Cannot resume → spawn it again with `fac agent-start <role> --agent-id <new id> --retry` (`BUDGET` means the run's retries are used up). Fails again → `fac agent-done <role> --blocked "<the error>"` and Ask human.

## What `fac` enforces (do not work around it)
- Sessions: the run's budget (`budget.initialSessions`) and one fresh session per role per step; `BUDGET` or `POLICY_ROLE` means you tried to start an agent the run's policy does not allow.
- Checks: `checks-run` runs the recorded commands on the committed round, never yours. `fac checks --add "<cmd>"` adds one (never removes).
- Risk: every committed round, review start and approval re-evaluates the diff. A raise is recorded and never drops a check or reviewer; `fac profile` never lowers.
- Approval: `approve-check` (fast, standard) approves only when every required review passed at the tip and every recorded check exited 0 at the tip. `MISSING_EVIDENCE` lists what is missing: carry on from `next` (re-run checks or reviews), or Ask human.
