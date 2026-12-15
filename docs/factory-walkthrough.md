# The software factory: a walkthrough

Dec 15, 2026

## What the factory is

The software factory is a Claude Code plugin that turns a feature request into a reviewed change. It builds away from your checkout and hands the result back to your branch uncommitted and unstaged.

How much process a change gets depends on its risk. A one-line fix runs two agents; a change to auth, billing or a migration runs the full workflow with specialist reviewers and an approver.

| Part | What it does | Where it lives |
| --- | --- | --- |
| `/factory` | The command you type. The Claude Code session running it is the orchestrator, the only coordinator of a run. | `plugins/factory/skills/factory/` |
| `fac` | A small Node CLI that owns the run's state and every Git step. The orchestrator asks it what to do next. | `plugins/factory/bin/fac.mjs` |
| Agents | Planner or spec writer, builder, reviewers, approver. Each runs in its own subagent session. | `plugins/factory/agents/` |
| Run worktree | A separate Git worktree and local branch per run, so your checkout is never built in. | `factory/worktrees/<run-id>/`, branch `factory/<run-id>` |
| Board | The run's state and its recorded policy: profile, roles, reviewers, checks, budget. | `factory/board.json` |
| Run files | Brief, plan, build report, reviews, check logs, approval, merge notes. | `factory/runs/<run-id>/` |
| Dashboard | A local, read-only page showing stages, agents, tokens and files. | `http://127.0.0.1:4100/` |

The orchestrator never decides from what an agent says in its reply. It decides from the files agents write and from what `fac` reports. Everything under `factory/` stays out of Git through `.git/info/exclude`.

## Installing and setting up a repository

One command installs the plugin, and `/factory init` prepares each repository you build in. You need Claude Code, Git with worktree support, Node.js 20 or later, and macOS or Linux.

1. From the repository you want to use, run the installer:

   ```sh
   bash <(curl -fsSL https://raw.githubusercontent.com/Petrit-Halabaku/software-factory/main/install.sh)
   ```

   It installs the factory and the four plugins the full profile preloads, then sets the repository up. Running it again is safe: it keeps what is there and never uninstalls or disables a plugin.
2. Or install by hand. The factory alone is enough for fast runs:

   ```sh
   claude plugin marketplace add Petrit-Halabaku/software-factory
   claude plugin install factory@software-factory
   ```

   Standard and full runs that need other plugins say so when they start, and print the install commands.
3. In Claude Code, run `/factory init` in the repository. It adds one block to `.git/info/exclude`, creates `factory/`, and writes `factory/house-rules.md` from what it finds: languages, test and lint commands, conventions, UI kit, auth helpers.
4. Read `factory/house-rules.md` and confirm anything marked `UNCONFIRMED`. Every agent reads it before working, so keep it current as the repository changes.

| Installer option | Effect |
| --- | --- |
| `--repo PATH` | Set up another repository instead of the current directory |
| `--headless` | Write the house rules without an interactive session; unconfirmed points are marked `UNCONFIRMED` |
| `--install-only` | Install the plugins and stop |
| `--minimal` | Install only the factory: enough for fast runs |
| `--with pstack,mattpocock,understand-anything` | Also install optional integrations |

## A run from start to finish

Every run follows the same steps; the profile decides which agents fill them. After each step `fac` names the next one, and `fac status` repeats it if the orchestrator loses track.

```mermaid
flowchart LR
    B["Write the brief<br/>what done looks like"] --> S["fac start<br/>records the policy"] --> P["Plan<br/>only when needed"] --> D["Build<br/>in its own worktree"]
    D --> C["Commit the round<br/>risk checked again"] --> K["Run checks<br/>on that commit"] --> R["Review<br/>by another agent"]
    R -->|changes requested: revise| D
    R --> A["Approve<br/>evidence or approver"]
    A -->|evidence complete| M["Merge back<br/>unstaged, uncommitted"]
    R -->|revisions used up| H["Ask you<br/>/factory approve"] --> M
```

A review that asks for changes sends the builder back to revise; when revisions run out, the run waits for you.

1. **Preflight.** `fac preflight` checks the exclusions, the house rules and that a branch is checked out. Uncommitted work is listed first, and you choose whether to commit it or build without it.
2. **Brief.** The orchestrator writes the request to `factory/.cache/request.txt` and a brief to `factory/.cache/brief.md`. It never invents a criterion, path or command; anything unclear becomes an open question, which moves the run to a profile with a planner.
3. **Start.** `fac start` picks the profile, records the run's policy, creates the worktree and branch, and names the first agents to spawn.
4. **Plan.** Standard runs a planner only when the brief is incomplete. Full runs the spec writer, which writes `spec.md` and `plan.md`. Fast skips this step.
5. **Build.** The builder works in the worktree and writes `build.md`, covering every acceptance criterion.
6. **Commit the round.** `fac commit-round` commits on the factory branch and assesses the diff's risk again. A riskier diff raises the profile and adds reviewers.
7. **Run checks.** `fac checks-run` runs the recorded commands on that commit and keeps each log.
8. **Review.** `fac review-start` names the reviewers, who run in parallel. A CHANGES result sends the builder a revision.
9. **Approve.** Fast and standard use `fac approve-check`; full uses the approver agent. Missing or stale evidence sends the run back to re-run checks or reviews, or to you.
10. **Merge back.** `fac merge-back` re-checks the approval, risk, evidence, branch, HEAD and patch, then applies the diff to your working tree only. You review and commit, then delete the `factory/<run-id>` branch.

A brief for a small change looks like this:

```markdown
## Acceptance criteria
- AC1: sub(5, 3) returns 2

## Scope
- lib/sub.mjs
- lib/sub.test.mjs

## Checks
- `node --test lib/sub.test.mjs`

## Open questions
- None
```

## Profiles

Every run uses one of three profiles: fast, standard or full. With `auto`, the default, the factory picks the profile from the change's risk.

|  | fast | standard | full |
| --- | --- | --- | --- |
| Meant for | A small change the brief fully describes | Ordinary features and fixes | High-risk areas, or when you ask |
| Plan | None: the brief is the contract | `planner` (Sonnet), only if the brief is incomplete or has open questions | `spec-writer` (Opus) writes `spec.md` and `plan.md`, with up to two read-only helpers |
| Build | `fast-builder` (Sonnet, medium effort) | `lean-builder` (Sonnet, high effort) | `builder` (Opus, with preloaded skills) |
| Reviews | Code | Code, plus security, UX or UI design when the change needs them | Code and security always; UX and UI design when needed |
| Approval | `fac approve-check`, from the evidence | `fac approve-check` | `approver` (Opus), gated by the same evidence |
| Automatic revisions | 1 | 2 | 2 (`revisionMax`) |
| Initial sessions | 2 | 1 to 6 | 5 to 7, plus up to 3 helpers |
| Plugins needed | The factory only | `superpowers` and `frontend-design` when those reviewers run | The four the installer adds |

You can ask for a profile with `/factory --fast`, `--standard` or `--full`. A requested profile is a floor: the factory raises it when the risk needs more, and never lowers it. `--all-reviewers` runs the full profile with every specialist reviewer.

## How risk is decided

Risk comes from what a change touches, never from how many files or lines it has. A one-line change to a login check runs as full.

The factory reads three things: what the request says, which paths the brief's scope names, and what the changed lines contain. The rules live in `plugins/factory/lib/policy.mjs`.

| What the change shows | Least profile it gets |
| --- | --- |
| Auth, tenancy, row-level security, payments, permissions, migrations, secrets, deployment configuration, or the factory's own safety code | full |
| A path matching your `policy.highRiskPaths` | full |
| UI, API, data, dependency or broad changes | standard |
| An open-ended request, a missing or incomplete brief, open questions, no scope or no checks | standard |
| A fast run that changes files outside the brief's scope | standard |
| None of the above, with a complete brief | fast |

**Checked again as it goes.** Risk is assessed again after every committed round, when reviews start, before approval and before merge-back. If the diff now needs more, the run is raised: fast to standard, or either to full.

**A raise never drops anything.** It is recorded in the run's policy with its trigger and reasons. It keeps every check and reviewer already required and adds the new ones. Nothing lowers a profile; `fac profile` refuses with `POLICY_DOWNGRADE`.

**The policy is frozen per run.** The board stores the profile definitions the run started with. A resumed run follows that record, not configuration changed since. Runs started by version 0.3 resume with the seven-role workflow they began with.

To raise a run yourself: `fac profile --to full --reason "touches tenancy checks"`.

## Agents and what they load

The factory has eleven agents; a run uses only the ones its profile names. The run's policy sets each agent's model and effort, and the orchestrator passes them on every spawn.

| Agent | Profiles | Model (effort) | Job | Preloaded skills |
| --- | --- | --- | --- | --- |
| `fast-builder` | fast | Sonnet (medium) | Builds a small change from the brief; no Skill or Agent tool | None |
| `lean-reviewer` | fast, standard | Sonnet (medium) | Independent code review; no Skill or Agent tool | None |
| `planner` | standard | Sonnet (high) | Writes `plan.md` when the brief is incomplete | None |
| `lean-builder` | standard | Sonnet (high) | Builds ordinary features and fixes | None |
| `security` | standard, full | Opus (high in standard) | Security review | superpowers verification |
| `ux` | standard, full | Sonnet | UX review of user-facing changes | None |
| `ui-design` | standard, full | Sonnet | Visual design review | frontend-design |
| `spec-writer` | full | Opus | Writes `spec.md` and `plan.md` | superpowers writing-plans, karpathy-guidelines |
| `builder` | full | Opus (high) | Builds high-risk changes | superpowers executing-plans and verification, karpathy-guidelines, simplify |
| `code` | full | Sonnet | Code review | code-review, superpowers verification, karpathy-guidelines |
| `approver` | full | Opus | Final approval, gated by the evidence | superpowers verification |

**The run context.** Each agent's prompt is one line pointing at its run context, `factory/runs/<id>/context/<role>.md`. `fac` writes that file for the role and step. It lists what to read first and holds the brief's criteria, scope and checks.

**What it reads first.** `policy/core.md` holds every safety rule in about 3.4 KB. One role reference follows (`plan.md`, `build.md` or `review.md`), then your house rules. Only the methods that apply to that role in that run are included; situational ones, such as debugging a failed check, appear as a path to read when needed.

**What the factory cannot shrink.** Claude Code loads the descriptions of every installed skill and agent, plus tool schemas, into each session. Fewer installed plugins means a smaller catalog, which is one reason fast needs none.

## Checks, reviews and approval

A run is approved only on evidence tied to the exact commit that will be merged. An empty set of required reviews, a missing report, a changed log or a review of an older commit never approves.

**Checks.** The commands come from the brief's `## Checks` section. `fac checks --add "<command>"` adds one later but never removes any. `fac checks-run` runs them on the committed round, inside the worktree, with a time limit (600 seconds by default).

- Commands that reach the network, write to Git, install packages or deploy are refused with `CHECK_REFUSED`.
- A check that changes the worktree fails, even if it exits 0.
- Logs go to `checks/round-N/` in the run folder, with credential-looking lines removed. Each result records its commit, exit code and log hash.

**Reviews.** `fac review-start` names the reviewers the policy requires. Each writes a report whose first two lines are `Review: <area>` and `Result: PASS` or `Result: CHANGES`. The review records the commit it looked at and its report's hash.

**Revisions.** Any CHANGES result sends the builder a revision with the reports to address. Fast allows one automatic revision, standard and full two. When they are used up, the run stops and asks you.

**Approval.** Fast and standard runs use `fac approve-check`; full runs use the `approver` agent, gated by the same evidence. Approval needs all of these:

- every required review is PASS at the tip commit;
- every recorded check exited 0 at the tip commit;
- the reports and logs are unchanged since they were written;
- `build.md` mentions every acceptance criterion.

**Skipped is not passed.** A review area that does not apply is recorded as Skipped with its reason, never as PASS or pending. In standard, a UX or UI PASS carries over to a new commit only when the new changes do not touch that area. A PASS never carries from one reviewer to another.

**Your approval.** When a run escalates, `/factory approve [note]` applies it. It stands in for the evidence check, but never overrides secret, guard or conflict refusals.

## Safety guarantees

The factory never commits to your branch, never pushes, and never builds in your checkout. Every profile keeps the same safety rules; profiles only change how much planning and review a run gets.

- **Your checkout is never built in.** Each run builds in `factory/worktrees/<run-id>/` on a local `factory/<run-id>` branch from your current commit. Your uncommitted changes are listed first, and the factory asks before building without work the request may depend on.
- **The guard on your files.** A round is refused if the builder touched files in your checkout (`GUARD`).
- **Nothing reaches your branch's history.** Rounds are committed only on the factory branch. Merge-back checks your branch, HEAD, the worktree, the exclusions and the patch, then runs `git apply --check` and `git apply` on the working tree only. Your index and HEAD are verified unchanged afterwards.
- **Nothing is pushed or deployed.** No step pushes, opens a pull request or deploys, and upstream shipping commands are never run. The `factory/<run-id>` branches are local; delete them after you commit, since `git push --all` would publish them.
- **Factory files stay out of Git.** `factory/` is excluded through `.git/info/exclude`, and every run checks that nothing there is tracked or staged. Other tools do not read that file: add `factory/` to `.dockerignore` or similar yourself.
- **Secrets stay out.** Rounds and patches with secret-bearing files (`.env*`, keys, certificates, `.npmrc`, Terraform state and others) or credential-looking lines are refused with `POLICY`. `/factory approve` cannot override that. The patterns catch known formats only, so read the diff before you commit.
- **The dashboard is local and read-only.** It binds to 127.0.0.1 and refuses path traversal, symlinks, secret files and oversized files. It has no login, so stop it on a shared machine.

## Upstream integrations

`/factory` stays the only loop: no upstream workflow runs its own loop inside a run, and each capability has one owner. `plugins/factory/capabilities.json` records each one's source, maintainer, revision, side effects, the roles that may use it and how it loads.

A capability runs **natively** when its plugin is installed and the role may use it. Otherwise the role gets the factory's **adaptation** from `plugins/factory/methods/`, a short summary naming its source and revision. Reports then say "adapted" and never claim the upstream ran. `fac capabilities --profile <profile>` shows how each one resolves on your machine.

| Source | Used for | How | Never run |
| --- | --- | --- | --- |
| [garrytan/gstack](https://github.com/garrytan/gstack) | Focused code review; browser QA | Reviewers follow an adaptation of `/review`. Browser QA runs gstack's report-only `/qa-only`, only with `--with browser-qa` and a local `qa.url` | `/review` and `/qa` (they edit code); `/ship`, `/land-and-deploy` and others that push or deploy |
| [cursor/plugins pstack](https://github.com/cursor/plugins/tree/main/pstack) | Architecture; root-cause debugging | Read from the installed `SKILL.md` (its skills cannot be invoked by the model), only when the condition holds | Its PR, shipping and long-running agent skills |
| [mattpocock/skills](https://github.com/mattpocock/skills) | Spec brief, domain language, test-first | The brief and plan formats adapt `to-spec`; the spec writer gets a domain-language adaptation; test-first runs natively for builders on logic changes | `to-spec` and `to-tickets` (they publish to an issue tracker) |
| [forrestchang/andrej-karpathy-skills](https://github.com/forrestchang/andrej-karpathy-skills) (community-maintained) | Minimal, explicit changes | Preloaded in full; the adaptation in fast and standard | None |
| [karpathy/autoresearch](https://github.com/karpathy/autoresearch) | Optional measured experiments | The factory's own bounded interpretation, standard or full: `--experiment-metric CMD` keeps or reverts each trial on one metric, logged in `experiments.tsv`, at most 5 trials by default | Its training loop |

**Overlapping plugins.** Superpowers owns plan writing and execution, verification and receiving review; its brainstorming, worktree and subagent-driven skills are never used. feature-dev supplies read-only explorer, architect and reviewer helpers in full only; its own `/feature-dev` loop is never run. frontend-design owns the UI design review. Understand-Anything is optional: an agent uses an existing knowledge graph but never builds one.

## Dashboard, token usage and payload

The dashboard shows a run as it happens, `fac usage` reports the tokens it used, and `fac payload` measures how much instruction text each profile loads.

**Dashboard.** It starts with the first run at `http://127.0.0.1:4100/`, or the next free port of the two after it. Its workflow diagram follows the run's own profile: skipped review areas appear greyed out with their reason, and fast and standard runs show an evidence check instead of an approver. Briefs, plans, reviews, check logs and every changed file open in a side drawer, with diffs against the start or any earlier round.

**Token usage.** The factory reads Claude Code's local session records, read-only, and counts each API message once.

- It counts input, output, cache write and cache read. Cache reads are cheaper but not free, and count toward usage limits.
- Per run it shows the profile, sessions planned against started, retries, rounds, review passes, and the names of skills and agents used, never their inputs.
- Helpers that the records cannot tie to a role are shown as "Helpers (unattributed)".
- Missing records make a run "partial"; no records at all make it "unavailable". Missing is never shown as zero.
- `policy.observedTokenWarning` flags a run above that many tokens. It arrives after the fact and is not a cap.

**Payload benchmark.** `fac payload` measures the factory-owned instructions each profile makes agents load, against version 0.3.0. Tokens are estimated as bytes ÷ 4, since no tokenizer for these models is available offline.

| Run | Sessions + helpers | Factory-owned instructions | ≈ tokens | Versus 0.3.0 |
| --- | --- | --- | --- | --- |
| 0.3.0: one workflow for every change | 7 + 3 | 136.8 KB | 35,018 | — |
| fast | 2 + 0 | 27.3 KB | 6,989 | −80% |
| standard, smallest run | 2 + 0 | 28.3 KB | 7,256 | −79% |
| standard, largest run | 6 + 0 | 62.1 KB | 15,888 | −55% |
| full, smallest run | 5 + 3 | 53.2 KB | 13,619 | −61% |
| full, largest run | 7 + 3 | 70.6 KB | 18,073 | −48% |

This measures instructions, not what a run actually spends. Upstream skill sizes, your house rules, the host catalog and the conversation are not included.

## Configuration

A repository tunes the factory through `factory/config.json`, within fixed bounds. Agent definitions, profiles and required plugins come from the plugin only, so a repository cannot swap in its own agent or weaken a profile.

| Key | Default | Meaning |
| --- | --- | --- |
| `policy.defaultProfile` | `auto` | Profile for runs that ask for none: `auto`, `fast`, `standard` or `full`. A floor; risk still raises it |
| `policy.highRiskPaths` | `[]` | Extra regular expressions for paths that make a run full; added to the plugin's own |
| `policy.observedTokenWarning` | `null` | Tokens per run after which status and the dashboard warn |
| `checks.timeoutSec` | `600` | Time limit per check command, 10 to 3600 |
| `experiment.maxTrials`, `experiment.trialTimeoutSec` | `5`, `300` | Bounds for measured experiments |
| `qa.url` | `null` | Local URL (localhost, 127.0.0.1 or [::1] only) for `--with browser-qa` |
| `revisionMax` | `2` | Automatic revision rounds in full |
| `worktree.links` | `["node_modules"]` | Dependency folders linked into each worktree |
| `dashboard.port` | `4100` | Dashboard port |
| `usage.sources` | Found automatically | Session-record folders to read |
| `usage.pricing` | `null` | US dollars per million tokens per model family, to show cost estimates |

## Commands and common errors

You type the `/factory` commands; the orchestrator runs the `fac` commands for you. Each `fac` command prints JSON, and most include `next`, the step to take.

| Command | What it does |
| --- | --- |
| `/factory init` | Sets the factory up in the current repository |
| `/factory <request>` | Starts a run; the profile follows the risk |
| `/factory --fast <request>` | Asks for fast (also `--standard`, `--full`); a floor, never lowered |
| `/factory --all-reviewers <request>` | Full profile with every specialist reviewer |
| `/factory --with browser-qa <request>` | Adds gstack's report-only `/qa-only` against `qa.url` |
| `/factory status` | Run, profile, stage, agents, reviews, checks, tokens and next step |
| `/factory approve [note]` | Approves an escalated run and applies it |
| `fac classify --request "…" --brief-file …` | Shows which profile a request would get, changing nothing |
| `fac start --title "…" --brief-file … [--profile …]` | Starts a run and records its policy |
| `fac profile --to full --reason "…"` | Raises the running profile |
| `fac checks --add "<command>"` | Adds a check to the run |
| `fac capabilities --profile <profile>` | Shows how each upstream capability resolves |
| `fac plugins --profile <profile>` | Checks the plugins a profile needs and prints install commands |
| `fac usage` | Token usage for the run and recent windows |
| `fac payload` | The instruction-size benchmark |

| Error | What it means | What to do |
| --- | --- | --- |
| `PLUGINS_MISSING` | A plugin this run's agents need is not installed | Run `fac plugins --profile <profile>` and install what it lists |
| `CHECK_REFUSED` | A check would reach the network, write Git, install or deploy | Rewrite the check in the brief |
| `POLICY` | The change contains secret-bearing files or credential-looking lines | A human revision must remove them; approval cannot override |
| `POLICY_ROLE`, `BUDGET` | An agent the policy does not allow, or no sessions or retries left | Follow `next` from `fac status` |
| `MISSING_EVIDENCE`, `STALE_APPROVAL` | A review or check is missing, failed or older than the tip | Re-run what `next` names, or approve it yourself |
| `UPGRADED`, `ESCALATED` | The diff needs a bigger profile | Carry on from `next`; new reviewers are added |
| `GUARD` | The round's files also changed in your checkout | Decide which version to keep |
| `HEAD_MOVED`, `CONFLICT`, `BRANCH` | Merge-back refused; nothing changed | Switch back to the branch the run started from, or resolve the conflict, then merge back again |
| `ACTIVE_RUN` | Another run is still open | Finish it, or `fac stop` and start again |

## Limits and open questions

The smaller instruction payload is measured; whether real runs spend fewer tokens is not yet measured. The test suite drives the real CLI with fake agents and makes no model calls.

**Limits set by Claude Code.**

- Plugin agents ignore hooks, MCP servers and permission modes, so `fac`'s state machine enforces the rules instead.
- Skills preloaded into an agent are fixed in its file. That is why lean runs use separate agents rather than switching preloads per run.
- A missing preloaded skill is skipped silently, so `fac` checks plugins before a run that needs them.
- Skills marked as not model-invocable cannot be preloaded or invoked; pstack's are read from their files instead.
- Plugin dependencies cannot be optional, so the manifest declares none and the installer adds plugins.
- The catalog of every installed skill and agent is loaded into each session, whatever the factory does.

**Open questions.**

- How much real runs save in tokens and cost, compared with 0.3.0. Compare runs with `fac usage`.
- Whether the Sonnet fast builder is good enough on real code.
- The installed sizes of upstream skills; `fac payload --skills-from ~/.claude` measures them on your machine.
- Whether the upstream revisions pinned in `capabilities.json` are still current.
