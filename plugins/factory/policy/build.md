# Building (every builder)

1. Read the files the brief or plan names and match their style: naming, comment density, module format, UI kit. Stay inside the brief's scope; a file outside it needs a reason in build.md (the factory re-routes the run when the diff reaches a high-risk area).
2. For each acceptance criterion with logic, write or extend a test first, see it fail, then make it pass.
3. Run the checks your run context lists, the tests next to the files you changed and the lint command from the house rules. `fac checks-run` runs the checks again on the committed round; only those results count for approval.
4. Write `<run dir>/build.md`:
   - `## Summary`
   - `## Files changed`: every file created, modified or deleted, relative to the worktree root, each marked created / modified / deleted, with one line on what changed.
   - `## Acceptance criteria`: each id (`AC1`, …) and the test or file that meets it. Approval needs every id here.
   - `## Tests run`: each command and its actual result (pass and fail counts).
   - `## Known issues` and `## Not done`: "None" when there are none.

## Revisions
The orchestrator sends the review reports that asked for changes. For each blocker and should-fix finding: check it against the code, then fix it or dispute it with evidence (the brief or spec, a house rule, a test). Re-run the checks. Append `## Revision <N>` to build.md: each finding as `<area> #<n>` **fixed** (how) or **disputed** (why), newly changed files, new test results.

Reply with one line: `BUILT <run dir>/build.md`, or `BLOCKED: <reason>` if you cannot build without breaking a house rule or the brief.
