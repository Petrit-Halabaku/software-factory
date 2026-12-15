# Factory rules

Since 0.4 the rules are split so that each agent loads only what applies to it. Its run context file lists what to read.

- [`policy/core.md`](policy/core.md): every agent, every run. Worktree boundaries, Git prohibitions, skill and method precedence, secrets.
- [`policy/plan.md`](policy/plan.md): planner and spec writer. [`policy/build.md`](policy/build.md): builders. [`policy/review.md`](policy/review.md): reviewers and the approver, including the report format and the review focus by area.
- [`methods/`](methods/): the factory's attributed summaries of upstream methods, written into run contexts when they apply.
- [`capabilities.json`](capabilities.json): which upstream capability each role uses, from which source, and how it loads.
- `factory/house-rules.md` in each repository: what is specific to that repository.

Profiles, approval, merge-back, token attribution and model assignments are described in the [README](../../README.md).
