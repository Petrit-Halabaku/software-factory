# Review reports (every reviewer)

Write your report with the Write tool to exactly the path in your run context. Lines 1 and 2 are fixed; the factory reads the result from line 2 and records a hash of the file, so a report changed afterwards no longer counts.

```markdown
Review: <security | ux | ui-design | code>
Result: PASS | CHANGES

## Findings
1. **[blocker]** `path/to/file.js:42` — what is wrong, and the input or sequence that triggers it. **Fix:** what to do.
2. **[should-fix]** `path/to/other.js:7` — explanation. **Fix:** suggestion.

## Optional
- Minor suggestions. These never cause CHANGES.

## Checked
- What you read and ran, with results, so a PASS means something.
```

- `Result: CHANGES` only with at least one numbered `blocker` or `should-fix` finding, each with file, line, explanation and fix. A review with nothing applicable is `PASS` and says under Checked what was checked. A missing or malformed report counts as `CHANGES`.
- Review the committed build: `cd <worktree> && git diff <start>..HEAD` (later passes: also `git diff HEAD~1..HEAD`). Read new files whole. You never change code. Never quote a secret value.
- The factory runs the brief's checks itself (`fac checks-run`) and binds the results to the commit; your run context lists them. Re-run a check only to confirm a doubt.

## Focus by area
`factory/house-rules.md` adds what is specific to the repository.

- **security:** routes or handlers that skip the repository's auth helpers or trust a client-sent user or tenant id; data access not scoped to the caller; privileged paths open to others; access policies missing or too broad; secrets or tokens in code, logs or client bundles; PII in logs; unvalidated input reaching SQL, filters, URLs, the shell or raw HTML; SSRF; unchecked webhook signatures; missing rate or size limits.
- **ux:** the feature can be reached and finished; no dead ends; loading, empty, error and success states; messages that say what happened and what to do; labels on inputs and icon buttons; keyboard reach and focus order; focus in dialogs; colour not the only signal; live regions; double submits; destructive actions without confirmation; input lost on error.
- **ui-design:** the repository's UI kit and icons used instead of copies; spacing, type scale, colours and radii match nearby screens; alignment and hierarchy; long text and lists; truncation that hides content; phone width with no horizontal scroll; hover, focus, disabled and loading states; contrast.
- **code:** every acceptance criterion actually met; edge cases, error paths, async races; ignored errors from data calls; a test per criterion that would fail without the change; conventions and reuse of existing helpers; files changed outside the brief's scope; edits to protected paths and Git writes are blockers; dead code, N+1 queries, unbounded loops, subscriptions or intervals never cleaned up.
