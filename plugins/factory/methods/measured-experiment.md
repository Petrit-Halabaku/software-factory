<!-- An interpretation of karpathy/autoresearch program.md (@228791fb499a), labelled as such: the factory keeps the fixed metric, the fixed budget and keep-or-discard. It never loops forever, never needs a GPU, training run or dataset, and you run no Git write. -->
# Measured experiment

Only in runs started with `--experiment-metric`. Your run context names the metric command, the direction (lower or higher is better) and the trial budget.

1. Baseline: run the metric command on the unchanged worktree; record it as trial 0.
2. Each trial: one idea, one change. Run the acceptance checks, then the metric command (it must finish within the trial timeout).
3. Keep the change only if the metric improves and the checks pass. Otherwise restore the files you changed (`git show HEAD:<path> > <path>`, or delete files you created) before the next trial.
4. Stop at the trial budget, or earlier when two trials in a row bring nothing.
5. Log every trial in `<run dir>/experiments.tsv`, tab-separated, header `trial	metric	status	description`, status `keep`, `discard` or `crash`.
6. Equal results: prefer the simpler code.

`fac checks-run` runs the metric command once more on the committed round; approval needs that run and a valid experiments.tsv within budget.
