# /factory init

Sets the factory up in the current repository; safe to run again.

1. `fac init`. It adds the factory block to `.git/info/exclude` (never `.gitignore`), creates `factory/`, `factory/config.json` and `factory/house-rules.md` from the template, and never overwrites a file. `ok: false` → show `problems` and stop.
2. Plugin check (below), with `--profile full` (the most any run needs).
3. If `fill` is not empty, inspect the repository and write each FILL section of `factory/house-rules.md` with the Edit tool, removing its marker: languages, frameworks and versions, architecture and main directories, package manager, test and lint commands (one file and the whole suite), formatter, UI kit, data layer and tenancy, auth helpers, conventions, `CLAUDE.md` or contributing rules, dev commands. Real paths, versions and commands only. Ask the human (AskUserQuestion) only what the repository cannot tell you: paths that must never change, commands that must never run. Without AskUserQuestion, write what the repository shows and add `<!-- UNCONFIRMED: <what> -->`; `fac preflight` warns until it is removed.
4. `links` lists the dependency directories a worktree symlinks (`worktree.links` in `factory/config.json`). Add others a worktree needs, then run `fac init` again.
5. `fac preflight` must return `ok: true`.
6. Report: the exclusion patterns added and files created (both empty → the setup was already in place; never guess when), the links, a three-line summary of the house rules, every UNCONFIRMED item as a question, every `warnings` line, the plugin check result, and "Run `/factory <feature request>` to start a run." After plugin installs, say `/reload-plugins` comes first.

## Plugin check
`fac plugins --profile <profile>` checks the plugins that profile's agents preload, in the Claude profile this session runs on. The fast profile needs none. Optional integrations (pstack, Matt Pocock's skills, gstack QA) are never required; `optional` lists them.
- `ok: true` → go on.
- `actions` not empty → run each `command` with Bash, in order. Never add `-y` or `--accept-command`; if one asks for confirmation, show it and stop; if one fails, show its output and stop. When all succeed, tell the human to run `/reload-plugins` (or restart) and the same `/factory` command again, and stop.
- `problems` not empty → show them and stop.
