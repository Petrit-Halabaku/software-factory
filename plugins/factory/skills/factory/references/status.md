# /factory status

`fac status`, then report briefly: the run and its status, the profile (and any upgrades with their reasons), the current stage, active agents with models, sessions started against the plan, required and skipped reviews (with reasons), recorded checks and their latest results, requested changes of the last pass, revisions used, approval, the run's files, this run's tokens (total and per model, or "unavailable"; never 0 for missing records), the `next` step, and the `dashboard` URL (`null` → the dashboard is not running). Change nothing.

`fac capabilities --profile <p>` shows which upstream capability each role uses and how (preloaded, on demand, adapted, unavailable). `fac payload` shows each profile's instruction payload against 0.3.0.
