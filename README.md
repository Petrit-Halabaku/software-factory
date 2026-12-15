# Software Factory for Claude Code

A local, visual software factory as a Claude Code plugin. `/factory <feature request>` builds the change in an isolated Git worktree and has it reviewed by an agent that did not write it. It runs the checks the run recorded, against the exact commit that was reviewed, and applies the approved result to your branch **uncommitted and unstaged**, ready for you to review and commit.

How much process a change gets depends on its risk. A one-line fix runs two agents; a change to auth, billing or a migration runs the full workflow. A localhost dashboard shows every stage, every agent's token usage and every file the run produced.

```mermaid
flowchart TD
    A["/factory &lt;request&gt;"] --> R{"Profile from the request, brief and diff"}
    R -->|fast| F1["Fast builder — Sonnet"] --> F2["Code review — Sonnet"]
    R -->|standard| S0["Planner (only if the brief is open)"] --> S1["Builder — Sonnet"] --> S2["Code review + only the specialists the change needs"]
    R -->|full| L0["Spec Writer — Opus"] --> L1["Builder — Opus"] --> L2["Code + Security (+ UX, UI Design)"]
    F2 & S2 --> C["Recorded checks + reviews at the same commit"]
    L2 --> P["Approver — Opus, gated by the same evidence"]
    C -->|"evidence complete"| M["Changes applied, unstaged"]
    P -->|APPROVE| M
    C & P -->|"missing evidence / ESCALATE"| H["You decide: /factory approve"]
    H --> M
```

Not an official Anthropic project.

## Install

### One command

From the repository you want to use it in:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/Petrit-Halabaku/software-factory/main/install.sh)
```

The script installs the factory and the four plugins its full profile preloads, then runs the factory's plugin check. It then sets the repository up: exclusions, `factory/`, and a Claude Code session that writes `factory/house-rules.md` with you. It is safe to run again: whatever is already there is kept, and it never uninstalls or disables a plugin.

| Option | Effect |
|---|---|
| `--repo PATH` | set up another repository instead of the current directory |
| `--headless` | write the house rules without an interactive session; anything it could not confirm with you is marked `UNCONFIRMED` |
| `--install-only` | install the plugins and stop |
| `--minimal` | install only the factory: enough for fast runs, and for standard runs that need no specialist reviewer or planner (a run that does names the plugin to add) |
| `--with pstack,mattpocock,understand-anything` | also install optional integrations ([Integrations](#integrations)) |

It installs at user scope into the Claude Code profile in use (`CLAUDE_CONFIG_DIR`, or `~/.claude`), and needs `claude`, `git` and Node.js 20 or later.

### By hand

```sh
claude plugin marketplace add Petrit-Halabaku/software-factory
claude plugin install factory@software-factory
```

That is enough for the fast profile. The standard and full profiles preload skills from other plugins; `/factory` checks for them when a run needs them and prints the install commands:

```sh
claude plugin marketplace add anthropics/claude-plugins-official   # usually already added
claude plugin marketplace add forrestchang/andrej-karpathy-skills
claude plugin install superpowers@claude-plugins-official feature-dev@claude-plugins-official frontend-design@claude-plugins-official andrej-karpathy-skills@karpathy-skills
```

Then run `/reload-plugins`, or start a new Claude Code session, and continue with [Set up a repository](#set-up-a-repository).

Since 0.4.0 the plugin manifest declares no `dependencies`. A dependency cannot be optional, and a single missing marketplace would block installing the factory at all, fast runs included. Plugins that 0.3 installed as dependencies (`claude-code-setup`, `understand-anything`) are not removed.

**Requirements:** Claude Code with agent skill preloading (tested with 2.1.306), Git with worktree support, Node.js 20 or later, macOS or Linux.

## Set up a repository

In the repository you want to build in:

```text
/factory init
```

It adds one block to `.git/info/exclude` (never `.gitignore`), creates `factory/` for the factory's state, and writes `factory/house-rules.md` by inspecting your repository: languages and versions, test and lint commands, conventions, UI kit, auth helpers. It asks you only for what the code cannot say, such as paths that must never change. Edit `factory/house-rules.md` whenever the repository changes; every agent reads it before working.

## Use

| Command | What it does |
|---|---|
| `/factory init` | sets the factory up in the current repository |
| `/factory <feature request>` | starts a run; the profile is chosen from the risk |
| `/factory --fast <request>` | asks for the fast profile (also `--standard`, `--full`); the factory raises it when the risk needs more, never lowers it |
| `/factory --all-reviewers <request>` | the full profile with every specialist reviewer, whether or not the change needs them |
| `/factory --with browser-qa <request>` | adds gstack's report-only `/qa-only` against your local `qa.url` |
| `/factory status` | run, profile, stage, agents, sessions against the plan, reviews, checks, approval, files, tokens, next step |
| `/factory approve [note]` | approves an escalated run and applies it after the Git safety checks |

If another skill in your setup is also called `factory`, use the plugin's full name: `/factory:factory init`.

The dashboard runs at `http://127.0.0.1:4100/` (or the `dashboard.port` you set) and starts with the first run. Before it gives you the address, the factory checks that the dashboard on that port serves this repository; if another program or another repository's dashboard holds the port, it uses the next free one of the two after it. Briefs, plans, build reports, reviews, check logs, approvals and every changed file open in a side drawer: Markdown preview, source with line numbers, diffs against the start or any earlier round.

## How it works

The session that runs `/factory` is the orchestrator, and the only coordinator. Before a run it writes a short **run brief**: acceptance criteria, scope, checks and open questions. `fac start` then decides the run's **policy**: profile, roles, reviewers, checks, models, session budget and capabilities. The policy is stored in the board and followed by every later step, the dashboard and any resume. The orchestrator spawns only the agents `fac` names, with the model and effort it gives, and decides from the files they write, never from their replies. Every Git step goes through one small, tested CLI (`bin/fac.mjs`).

### Profiles

| | fast | standard | full |
|---|---|---|---|
| For | a small change the brief fully describes | ordinary features and fixes | high-risk areas, or on request |
| Plan | none: the brief is the contract | `planner` (Sonnet) only if the brief is incomplete or has open questions | `spec-writer` (Opus) writes `spec.md` and `plan.md`, with up to two read-only `feature-dev` helpers |
| Build | `fast-builder` (Sonnet, medium effort; no Agent or Skill tool) | `lean-builder` (Sonnet, high effort) | `builder` (Opus, preloaded skills) |
| Reviews | code (`lean-reviewer`, Sonnet) | code, plus security, UX or UI design when the request, scope or diff needs them | code and security always; UX and UI design when needed, or all with `--all-reviewers` |
| Approval | deterministic: `fac approve-check` | deterministic | `approver` (Opus), gated by the same evidence |
| Automatic revisions | 1 | 2 | `revisionMax` (2) |
| Initial sessions | 2 | 1–6 | 5–7, plus up to 3 helpers |

**Choosing a profile.** Risk comes from what the request says, which areas the brief's scope touches and what the changed lines contain, never from file or line counts. A change that touches auth, tenancy, row-level security, payments, permissions, migrations, secrets, deployment configuration or the factory's own safety code runs as **full**, however small it is. UI, API, data, dependency or broad changes need at least **standard**. So do an open-ended request, a missing or incomplete brief, open questions, or no scope. Your own `policy.highRiskPaths` patterns count as high risk. Ambiguous work never silently gets the cheapest profile.

**Re-evaluated as it goes.** Risk is assessed again after every committed round, at review start, before approval and before merge-back. If the diff reaches a high-risk area, or a fast run changes files outside the brief's scope, the run is raised (fast → standard → full). The raise is recorded with its trigger, keeps every check and reviewer already required, and adds the new ones. Nothing ever lowers a profile.

**Evidence.** `fac checks-run` runs the recorded check commands on the committed round, in the worktree, with a timeout. Commands that reach the network, write Git, install packages or deploy are refused. Logs go to `checks/round-N/`, with credential-looking lines redacted. A review records the commit it reviewed and its report's hash; a check records its commit, exit code and log hash. Approval needs every required review to PASS at the tip commit, every recorded check to exit 0 at the tip, intact reports and logs, and `build.md` to mention every acceptance criterion. A required set that is empty, a missing report, a changed log or a review of an older commit never approves. A skipped stage or review carries its reason and is shown as *Skipped*, never as PASS or pending. A new commit re-runs only what it invalidates. In standard, a UX or UI PASS carries over to a new commit only when the delta does not touch that area; a PASS never carries across reviewer roles.

**Budget.** `fac agent-start` refuses a session the run's plan does not include, a second fresh session for the same step, and more than one retry per role after a failure. Token use is observed afterwards from local session records and reported; it is not capped (see [Token monitoring](#token-monitoring)).

**Older runs.** A run started by 0.3 (board version 2) keeps its history and resumes with the seven-role workflow it started with. The board never rebuilds a run's reviewers from today's configuration.

### Agents and models

| Agent | Profiles | Model (effort) | Preloaded skills | On demand, when installed (else the adaptation) | Helpers |
|---|---|---|---|---|---|
| `factory:fast-builder` | fast | Sonnet (medium) | none | none: no Skill or Agent tool | no |
| `factory:planner` | standard | Sonnet (high) | none | pstack architecture (read) | no |
| `factory:lean-builder` | standard | Sonnet (high) | none | Matt Pocock test-first; pstack root-cause debugging (read); frontend-design; superpowers receiving-code-review | no |
| `factory:lean-reviewer` | fast, standard | Sonnet (medium) | none | none: no Skill or Agent tool | no |
| `factory:spec-writer` | full | Opus | superpowers writing-plans, karpathy-guidelines | pstack architecture (read) | `feature-dev` code-explorer, code-architect |
| `factory:builder` | full | Opus (high) | superpowers executing-plans and verification, karpathy-guidelines, simplify | test-first, root-cause debugging, frontend-design, receiving-code-review | no |
| `factory:code` | full | Sonnet | code-review, superpowers verification, karpathy-guidelines | understand-anything diff analysis | `feature-dev` code-reviewer |
| `factory:security` | standard, full | Opus (high in standard) | superpowers verification | none | no |
| `factory:ux` | standard, full | Sonnet | none | gstack `/qa-only`, only with `--with browser-qa` | no |
| `factory:ui-design` | standard, full | Sonnet | frontend-design | none | no |
| `factory:approver` | full | Opus | superpowers verification | understand-anything diff analysis | no |

Models and efforts come from the run's policy and are passed on each spawn; each agent file's `model:` is the fallback. The dashboard shows the configured model next to the model actually observed in the session records, and never assumes one from the other.

### What an agent loads

Each agent reads its **run context** (`factory/runs/<id>/context/<role>.md`), which `fac` writes for that role and step. It lists the files to read first: [`policy/core.md`](plugins/factory/policy/core.md) (every safety invariant, about 3.4 KB), one role reference (`plan.md`, `build.md` or `review.md`) and your house rules. It also holds the brief's acceptance criteria, scope and checks, any recorded check results, and only the methods that apply to that role in that run. Methods it needs only in some situations (a failing check, a revision) appear as a path to read when that happens. The orchestrator's `/factory` skill is a short entry point; it reads `references/loop.md` and `references/finish.md` as a run reaches them.

Claude Code also puts its own catalog into every session: the descriptions of every installed skill and agent, and the tool schemas. The factory cannot shrink that. Fewer installed plugins means a smaller catalog, which is one more reason the fast profile needs none.

## Integrations

`/factory` stays the only loop: no upstream workflow runs its own loop inside a run. Each capability has one owner. [`capabilities.json`](plugins/factory/capabilities.json) records it: the source, maintainer, revision, install identity, host, restrictions, side effects, which roles may use it and how it loads. `fac capabilities --profile <p>` shows how each one resolves in your profile.

A capability runs **natively** when its plugin is installed and the role may use it: preloaded, invoked on demand with the Skill tool, read from its installed `SKILL.md`, or run as a read-only helper agent. Otherwise the role gets the factory's **attributed adaptation** from [`methods/`](plugins/factory/methods/), a short summary that names its source and revision. Reports then say "adapted", and must never claim the upstream ran.

| Source | Used for | How | Never run |
|---|---|---|---|
| [garrytan/gstack](https://github.com/garrytan/gstack) | focused code review; browser QA | review: the factory's adaptation of `/review` (the reviewers' method). QA: gstack's report-only `/qa-only`, on request (`--with browser-qa`), against a local `qa.url` only, when installed | `/review` and `/qa` edit code; `/ship`, `/land-and-deploy` and the rest push, open PRs or deploy. Install gstack yourself with its own `./setup`; the factory never runs it |
| [cursor/plugins pstack](https://github.com/cursor/plugins/tree/main/pstack) | architecture (planner, spec writer, broad changes); root-cause debugging (builders, after a failing check) | read from the installed `SKILL.md`, as pstack's Claude Code adapter says (its skills cannot be invoked by the model), only when the condition holds; otherwise the adaptation | its PR, shipping and long-running agent skills |
| [mattpocock/skills](https://github.com/mattpocock/skills) | spec brief, domain language, test-first | the run brief and plan formats adapt `to-spec`; the spec writer gets the domain-language adaptation; test-first runs natively when installed, for builders on logic changes | `to-spec` and `to-tickets` publish to an issue tracker; its `code-review` fans out to several agents |
| [forrestchang/andrej-karpathy-skills](https://github.com/forrestchang/andrej-karpathy-skills) (community-maintained, not written by Andrej Karpathy) | minimal, explicit changes | preloaded in full; the attributed adaptation in fast and standard | — |
| [karpathy/autoresearch](https://github.com/karpathy/autoresearch) | optional measured experiments | the factory's interpretation only, at least standard: with `--experiment-metric CMD` the builder keeps or reverts each trial on that one metric and logs it in `experiments.tsv`. Approval checks the log (a baseline, at most `experiment.maxTrials` trials), and `fac` runs the metric itself as a recorded check, under `checks.timeoutSec`. The per-trial limit is an instruction to the builder, not enforced. No GPU | its training loop |

**Overlaps.** Superpowers owns plan writing and execution, verification and receiving review (full; standard on demand); its brainstorming, worktree and subagent-driven-development skills are never used, because `/factory` is the loop. feature-dev owns read-only exploration and second-opinion review helpers (full only); its own `/feature-dev` loop is never run. frontend-design owns the UI design review. Understand-Anything is optional: an agent uses the knowledge graph if one exists, and never runs `/understand` or writes the graph.

## Safety

- **Your checkout is never built in.** Every run builds in `factory/worktrees/<run-id>/` on a local `factory/<run-id>` branch from your current commit. Your uncommitted changes are not part of the build: the factory lists them first, and asks before building without any that the request looks like it depends on. It refuses to commit a round if the builder touched files in your checkout.
- **Nothing reaches Git history on your branch.** Rounds are committed only on the factory branch. Merge-back checks your branch, HEAD, the worktree, the exclusions and the patch, then runs `git apply --check` and `git apply`, working tree only. Your index and HEAD are verified unchanged afterwards. Nothing is ever pushed. The `factory/<run-id>` branches are local, and their commit messages name the run; delete them once you have committed (a `git push --all` would publish them).
- **Factory files stay out of Git.** Everything lives in `factory/`, ignored through `.git/info/exclude`, and every run checks that nothing there is tracked or staged.
- **Git is the only tool that reads that exclusion.** Anything that packages or uploads the working directory by its own rules (`docker build`, `npm publish`, `vercel deploy`, `rsync`) would take `factory/` with it: your requests, the specs and reviews, patches, worktree copies of the code and token records. Each run warns when the repository has a container file without `factory/` in `.dockerignore`, or a publishable `package.json` (not private, no `files` list). For any other such tool, add `factory/` to its ignore file yourself. Do not add it to `.gitignore`: the factory's own check then fails, because it requires the exclusion to come from `.git/info/exclude`.
- **Secrets stay out.** Rounds and patches with secret-bearing files (`.env*` in any spelling, `.envrc`, `.dev.vars`, keys and certificates, `.npmrc`, `.git-credentials`, `.ssh/`, Terraform state and variables, …) or credential-looking lines (private keys, cloud, Git host, package registry, chat and AI API tokens, passwords in database URLs to remote hosts) are refused, and `/factory approve` does not override that. Reports name files and lines, never values. The patterns catch known formats, not every secret: review the diff before you commit it.
- **The dashboard is local and read-only.** It binds to 127.0.0.1, serves registered artifacts by id only, and refuses path traversal, symlinks, secret files and oversized files. It has no login: anyone or anything on the same machine can open it while it runs, so stop it (Ctrl-C) on a shared host.

## Token monitoring

The dashboard and `fac usage` read Claude Code's local session records for the repository, read-only, from every profile that has them (`~/.claude/projects/…`, `~/.claude-<name>/projects/…`). Usage is shown per model, per agent (orchestrator separate), per stage and per round, for the current run, a local 5-hour window, 24 hours, 7 days or all history. Each API message counts once (deduplicated by message and request id, largest snapshot kept).

- **What is counted.** Input, output, cache write and cache read, and their sum as *total processed*. Cache reads are billed at a reduced rate and count toward usage limits: cached input is not free. With `usage.pricing` set, a cost estimate is shown and labelled as an estimate.
- **Per run.** The profile and policy version, sessions planned against started, resumed and retried, helpers, rounds, review passes, capabilities and how each loaded, skills invoked, and agents spawned. Only names are kept, never their inputs.
- **Attribution.** A subagent's usage belongs to the role whose recorded session has that agent id. Helpers spawned by an agent, and any other subagent that ran under the orchestrator's session during the run, are counted in the run as *Helpers (unattributed)*, because the records do not say which agent spawned them. A resumed agent keeps its id; its messages go to the round that was current. Orchestrator messages count toward the run while it runs, except while it waits for you.
- **Missing is not zero.** A recorded session with no records yet, or records without usage, marks the run *partial*. With no records at all, usage is *unavailable*.
- **Warnings, not caps.** `policy.observedTokenWarning` flags a run that has used more than that many tokens. The records are written as a session goes, so the warning arrives late and the run may already be past it. Nothing stops an agent mid-call.

Only message, session and agent ids, model names, timestamps, token counters, skill and agent-type names and the paths of the record files are stored (in `factory/`), never prompt, message or tool-input text. Plan quotas are shown as *Unavailable*, because no local source reports them.

### Instruction payload

`fac payload` measures what each profile makes agents load, from the files themselves, against 0.3.0 (sizes recorded from commit `657c15a` in [`bench/legacy-0.3.0.json`](plugins/factory/bench/legacy-0.3.0.json)). It counts the orchestrator skill and the references a run reads, each agent's body, the policy files and the sample run context. Tokens are estimated as UTF-8 bytes ÷ 4, because no tokenizer for these models is available offline. Upstream skills are listed by name; `--skills-from ~/.claude` measures their installed size. Your house rules, CLAUDE.md, the host catalog and the conversation are not measured.

| Run | Sessions + helpers | Factory-owned | ≈ tokens | vs 0.3.0 | Preloaded upstream skills (named; sizes need `--skills-from`) |
|---|---|---|---|---|---|
| 0.3.0 (657c15a): one workflow for every change | 7 + 3 | 136.8 KB | 35,018 | — | 22 |
| fast (least the profile runs) | 2 + 0 | 27.3 KB | 6,989 | −80% | 0 |
| standard (least the profile runs) | 2 + 0 | 28.3 KB | 7,256 | −79% | 0 |
| standard (most the profile runs) | 6 + 0 | 62.1 KB | 15,888 | −55% | 2 |
| full (least the profile runs) | 5 + 3 | 53.2 KB | 13,619 | −61% | 11 |
| full (most the profile runs) | 7 + 3 | 70.6 KB | 18,073 | −48% | 12 |

The table measures instructions, not runtime token savings, which depend on the code, the conversation and the cache. Compare real runs with `fac usage`.

## Configuration

`factory/config.json` in your repository overrides the plugin's defaults. Agent definitions, profiles and required plugins come from the plugin only; a repository cannot replace an agent or weaken a profile.

| Key | Default | Meaning |
|---|---|---|
| `worktree.links` | `["node_modules"]` | dependency directories symlinked into each worktree; `/factory init` writes the defaults that exist and are untracked (add others, for example `"apps/web/node_modules"`, then run `/factory init` again) |
| `revisionMax` | `2` | automatic revision rounds before escalation (full; fast allows 1) |
| `policy.defaultProfile` | `auto` | profile for runs that do not ask for one: `auto`, `fast`, `standard` or `full` (a floor; risk still raises it) |
| `policy.highRiskPaths` | `[]` | extra regular expressions for paths that make a run full; added to the plugin's |
| `policy.observedTokenWarning` | `null` | tokens per run after which status and the dashboard warn (observed after the fact) |
| `checks.timeoutSec` | `600` | time limit per check command (10–3600) |
| `experiment.maxTrials`, `experiment.trialTimeoutSec` | `5`, `300` | bounds for measured experiments |
| `qa.url` | `null` | local URL (localhost, 127.0.0.1 or [::1] only) for `--with browser-qa` |
| `dashboard.port` | `4100` | dashboard port |
| `usage.sources` | found automatically | session-record directories to read |
| `usage.pricing` | `null` | USD per million tokens per model family, to show cost estimates |

## Skill finder

The marketplace also has `skill-finder`, a separate plugin with no dependencies:

```sh
claude plugin install skill-finder@software-factory
```

Ask "how do I do X", "find a skill for X" or "which skill should I use for this". It matches the task, by domain and by task, against the skills installed in your profile, your enabled plugins and the repository. It checks that each one can run here: plugin enabled, MCP server connected, binaries and credentials present (it checks that a variable is set, never its value). Skills that would work against what you asked for are listed as not loaded, with the reason. It shows a short table, asks you to choose, then runs the skill you picked. The public skills registry is searched only for parts nothing installed covers, and nothing is installed, enabled or signed in without your yes.

Its inventory also runs on its own, read-only: `node plugins/skill-finder/skills/skill-finder/scripts/inventory.mjs --query "<task>"`.

## Uninstall

```sh
claude plugin uninstall factory@software-factory
claude plugin uninstall skill-finder@software-factory   # if you installed it
```

In each repository you used it in: delete `factory/`, run `git worktree prune` (Git refuses to delete a branch that a removed worktree still claims), remove any `factory/*` branches with `git branch -D`, and drop the "CLAUDE CODE SOFTWARE FACTORY" block from `.git/info/exclude`.

## Development

```sh
npm test        # node --test plugins/*/test/*.test.mjs
claude plugin validate .
node plugins/factory/bin/fac.mjs payload
```

Tests run against scratch repositories and scratch profiles in the system temp directory, never your checkout or your Claude Code profile. They make no model calls: the end-to-end tests drive the real CLI with fake agents and a fake `claude` on `PATH`. To try local changes, run `claude --plugin-dir plugins/factory` (or `plugins/skill-finder`) in a scratch repository.

## License

MIT
