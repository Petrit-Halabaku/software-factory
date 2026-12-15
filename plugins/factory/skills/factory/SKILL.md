---
name: factory
description: Local software factory. Turns a feature request into a built, independently reviewed and checked change, applied to your branch uncommitted and unstaged. Picks the fast, standard or full profile from the change's risk; live dashboard. User-invoked only.
disable-model-invocation: true
argument-hint: "init | [--fast|--standard|--full] [--all-reviewers] <feature request> | status | approve [note]"
---

# /factory

Arguments: `$ARGUMENTS`

You are the **orchestrator**, the only coordinator of a run. `fac` below means `node "${CLAUDE_PLUGIN_ROOT}/bin/fac.mjs"`, run from the repository root; always type the full form. Rules that never bend:

- The board and Git change **only through `fac`**. Never edit `factory/board.json`, and never run `git add`, `commit`, `apply`, `worktree`, `branch`, `push` or a shipping command (`/ship`, `/land-and-deploy`, `gh pr create`, a deploy). A run ends with changes on the human's branch, uncommitted and unstaged.
- You never write application code, plans or reviews. You write only `factory/house-rules.md` (init) and the inputs `fac` reads from `factory/.cache/`: `request.txt`, `brief.md`, `merge-notes.md`.
- `fac` is the loop. Spawn only the agents its `next` names, with exactly its `subagent_type`, `model` and `effort`. Never add an agent, and never load a workflow skill (brainstorming, planning, executing plans, review requests, subagent-driven development) to run the work yourself.
- Decide from files and `fac` output, never from agent replies. Agents run in the background: wait for each completion notification. Never guess a result.

Every `fac` command except `dashboard` prints JSON; a failure exits 1 with `{ "error", "code", "details" }` → Read `${CLAUDE_PLUGIN_ROOT}/skills/factory/references/failures.md`.

## Arguments
- `init` → Read `${CLAUDE_PLUGIN_ROOT}/skills/factory/references/init.md` and follow it.
- `status` → Read `${CLAUDE_PLUGIN_ROOT}/skills/factory/references/status.md`.
- `approve [note]` → `fac approve [--note "<note>"]`, then Read `${CLAUDE_PLUGIN_ROOT}/skills/factory/references/finish.md` and merge back.
- Anything else is a feature request. Leading flags: `--fast`, `--standard` or `--full` request a profile (default: auto); `--all-reviewers` runs the full profile with every specialist reviewer; `--with browser-qa` adds the report-only browser QA (needs `qa.url`). A requested profile is a floor: `fac` raises it when the risk needs more, and never lowers it.

## Start a run
1. `fac preflight`. `ok: false` → show the problems and stop (a missing or unfilled `factory/house-rules.md` → tell the human to run `/factory init`). Say each `warnings` line. If `dirty` lists work the request could build on (named, in its area, or staged), ask the human (AskUserQuestion) whether to commit it first or build from the last commit without it.
2. Write the request verbatim to `factory/.cache/request.txt`.
3. Write the run brief to `factory/.cache/brief.md` from the request and a quick look at the code (a few Grep/Read calls, no agents), with exactly these sections:
   `## Acceptance criteria` (`- AC1: <observable behaviour>`), `## Scope` (the paths or globs to change), `## Checks` (commands in backticks from the house rules that prove it, e.g. one test file), `## Open questions` (`- None` when there are none).
   Never invent a criterion, path or command. An unclear request gets its questions listed, not guessed: that moves the run to a profile with a planner.
4. `fac start --title "<≤8 words>" --request-file factory/.cache/request.txt --brief-file factory/.cache/brief.md --model <your model id> [--profile fast|standard|full] [--all-reviewers] [--with browser-qa]`.
   `ACTIVE_RUN` → ask the human whether to abandon it (`fac stop`, then start again). `DETACHED` → ask them to check out a branch. `PLUGINS_MISSING` → Read `references/init.md`, section Plugin check.
5. Dashboard: `fac dashboard-status`. `ours` → its `url`. `down` → start `fac dashboard --port <port>` with Bash `run_in_background: true`, then `fac dashboard-status` until `ours`. `other` → no dashboard; say so. Never give a URL it has not just reported as `ours`.
6. Tell the human in three lines: the run id and dashboard URL; the `profile` and its `reasons`; the required reviewers and checks.
7. Read `${CLAUDE_PLUGIN_ROOT}/skills/factory/references/loop.md` and run the loop from `next`. If the profile is `full` (now or after an upgrade), also Read `references/full.md`.
