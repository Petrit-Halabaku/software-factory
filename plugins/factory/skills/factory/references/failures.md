# When a `fac` command fails

| Code | Meaning | Do |
|---|---|---|
| `EXCLUSION` | `.git/info/exclude` protection failed | stop; show the problems; never work around it (a missing pattern: `/factory init`) |
| `PLUGINS`, `PLUGINS_MISSING`, `CAPABILITY` | the `claude` CLI failed, or a plugin or skill the run's roles need is missing | `references/init.md`, Plugin check; stop |
| `POLICY` | the round or patch has factory, dependency, secret or credential-looking content | Ask human, naming the files in `details` (never a value). `/factory approve` cannot override it: a human revision must remove those files or lines |
| `POLICY_ROLE`, `BUDGET` | an agent the run's policy does not allow, or its sessions or retries are used up | do not start it; `fac status` → `next`, or Ask human |
| `POLICY_DOWNGRADE` | a profile can only go up | keep the profile |
| `CHECK_REFUSED` | a check command is not allowed (network, Git writes, installs, deploys) | rewrite the brief's check, or Ask human |
| `MISSING_EVIDENCE`, `EVIDENCE`, `STALE_APPROVAL` | approval or merge-back found missing, failed or stale evidence | carry on from `fac status` `next` |
| `UPGRADED`, `ESCALATED` | the diff needs a bigger profile | carry on from `next` |
| `GUARD` | files of the round also changed in the main checkout | Ask human |
| `NO_CHANGES`, `WORKTREE`, `WORKTREE_DIRTY` | nothing to commit, or the worktree is missing, moved or dirty | Ask human |
| `CONFLICT`, `HEAD_MOVED`, `BRANCH`, `GIT_STATE`, `TIP`, `NO_BRANCH`, `EMPTY` | merge-back refused; nothing changed | Ask human |
| `APPLY` | `git apply` failed after its check passed | show the human `git status`; Ask human |
| `ACTIVE_RUN`, `DETACHED` | `start` refused | SKILL.md, Start a run, step 4 |
| `NO_BUILD` | nothing committed to approve | say so and stop |
| `STATE`, `USAGE`, `WAITING`, `LIMIT` | wrong step order | `fac status`, then do `next` |
| anything else (`GIT`, `ERROR`, …) | a Git command or the CLI failed | show the error and details; Ask human. Never retry with a Git command of your own |

Token monitoring never blocks a run: if usage is unavailable, carry on.
