# Planning (planner and spec writer)

No human is in this loop: never ask or wait. Choose the reading that fits the codebase and record it under Assumptions. Name only real files, functions, tables and routes you have read.

`plan.md` always carries these sections, which the factory parses (they extend the orchestrator's brief, never replace it):

- `## Acceptance criteria`: `- AC1: …`, `- AC2: …`, each one observable outcome.
- `## Scope`: one path or glob per line (`lib/billing/**`), every file the build may touch.
- `## Checks`: one command per line in backticks, run from the worktree root, that together prove the criteria. No Git writes, installs, servers, deploys or network.
- `## Approach`: the files and modules to change and why, the order of the work (tests first), data and API changes ("None" if none).
- `## Assumptions` and `## Risks`.

Keep it short and specific. Write only your own files; reply `PLAN <path>` (planner) or `SPEC <path>` (spec writer), or `BLOCKED: <reason>` when the request contradicts the house rules or names code that does not exist.
