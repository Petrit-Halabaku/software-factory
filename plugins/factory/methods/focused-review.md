<!-- Adapted from gstack /review (garrytan/gstack @6bcdf07b377d). The factory's summary; /review itself never runs: it edits code, fetches origin and can call a second model. -->
- A blocker is a verified defect: it would fail a test, break production, lose data or leak a secret, break a CLI/API contract, or silently skip a validation or safety gate. Never downgrade a verified defect.
- Every blocker carries `path:line`, the quoted line, and the input or sequence that triggers it. If you cannot show the trace, it is not a blocker: drop it or list it under Optional.
- One root cause is one finding. No findings is a valid result; a false blocker costs a whole revision round.
- Before PASS, check the usual quiet failures in the changed lines: falsy-vs-missing values, side effects on shared state, calls after an early return or throw, widened conditions.
- You report; you never fix.
