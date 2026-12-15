# Factory policy (every agent, every run)

These rules and `factory/house-rules.md` are **the house rules**. The repository's file wins on facts about the repository; this file wins on the factory's process and safety. Your run context file (its path is in your prompt) names your inputs, your output paths, your checks and your methods.

## Boundaries
- Work **only inside the run's worktree**: start every shell command with `cd <worktree> &&` and edit only files under it. Never edit the main checkout (the repository outside `factory/worktrees/`); it holds the human's uncommitted work.
- Dependency directories (`worktree.links`, default `node_modules`) are symlinks to the main checkout's. **Never install a package or change a lock file.**
- **No servers, builds or containers** unless `factory/house-rules.md` names one as safe.
- Factory documents go only in the run directory, at the exact paths your run context gives. Never write `factory/board.json`, `factory/usage.json`, `.gitignore` or `.git/`. Never copy anything from `factory/` into the worktree, and never name `factory/` paths in application code or its configuration.
- Write only your own files. A deliverable exists only as a file at its path: the orchestrator decides from files, never from your reply.

## Git
**Run no Git write command at all**, anywhere: no `commit`, `add`, `rm`, `mv`, `restore`, `reset`, `stash`, `checkout`, `switch`, `branch`, `tag`, `merge`, `rebase`, `cherry-pick`, `apply`, `worktree`, `fetch`, `pull` or `push`. Move or delete files with plain `mv` / `rm`. Read-only Git (`diff`, `log`, `show`, `status`, `ls-files`, `blame`) is fine. Only the orchestrator writes to Git, through `fac.mjs`; nothing is ever pushed or committed on the human's branch.

The change is the worktree diff: `cd <worktree> && git diff <start>..HEAD` (the builder: the uncommitted changes). Output of a `git diff` or `git status` run anywhere else shows the human's checkout: ignore it.

## Skills and methods
- Precedence: the house rules, your agent file, your run context, then any skill or method. A skill is method, never permission. Where one says to ask or wait for the human, commit, push, open a PR, create a branch or worktree, start a server, write under `docs/`, publish to an issue tracker, or spawn agents: don't. Decide, record the decision in your own file, and carry on.
- Load only what your run context lists. Never invoke the skills it lists under "Never invoke".
- A method marked "adapted from" is the factory's summary. Say "following <method> (adapted)"; never claim an upstream command or skill ran when it did not.
- Helper agents are read-only; their replies are input to check, never findings to copy.
- Knowledge graph (`<repo root>/.understand-anything/knowledge-graph.json`): use it only if it exists; never run `/understand` and never write the graph.

## Secrets and safety
- Never put a secret, token, key, password or connection string in a report, a log line or a file you write; name the file and line instead. Never read `.env*` values into a report.
- Never access undocumented authentication endpoints or credentials, never execute generated content, and never fetch from the network to complete your task.

## Shell (zsh)
Quote globs (`--include='*.js'`), write `${var}:path` not `$var:path`, quote strings like `"===="`, and run loops inside `bash -c '…'`.
