// Run lifecycle: every state change the orchestrator makes goes through one
// of these functions (called by factory/bin/fac.mjs). Each takes a context
// { repoDir, factoryDir, config } so tests can drive it against a scratch
// repository.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { PLUGIN_DIR, factoryPaths } from './config.mjs';
import { emptyBoard, logEvent, parseApproval, parseReviewReport, readBoard, runPolicy, setStage, updateBoard } from './board.mjs';
import { expectRunFile, markFailed, registerRound, runFileId, syncRunFiles } from './artifacts.mjs';
import { checkExclusions, ensureExclusions, packagingWarnings } from './exclude.mjs';
import { nowIso, readJson, sha256, writeFileAtomic, writeJsonAtomic } from './fsutil.mjs';
import {
  FactoryError, currentBranch, diffFiles, git, gitOut, hashFiles, headCommit, indexFingerprint,
  isSecretPath, pendingOperations, policyViolations, refExists, SECRET_CONTENT, secretLines, showBlob, stagedFiles, statusMap,
} from './git.mjs';
import {
  PROFILE_RANK, PROFILES, REQUESTABLE, REVIEW_AREAS, assess, buildPolicy, checkCommandProblem, classify, minimumProfile, parseBrief,
  parseExperiments, signalsFor, upgradePolicy,
} from './policy.mjs';
import { installSnapshot, loadRegistry, requiredPlugins, resolveCapabilities } from './capabilities.mjs';
import { renderContext } from './context.mjs';
import { claudeJson } from './plugins.mjs';

const ACTIVE = ['RUNNING', 'WAITING_FOR_HUMAN', 'APPROVED'];

const runDir = (ctx, board) => path.join(factoryPaths(ctx.factoryDir).runs, board.runId);
const worktreeAbs = (ctx, board) => path.resolve(ctx.repoDir, board.worktree);

function requireStatus(board, allowed, what) {
  if (!allowed.includes(board.status)) throw new FactoryError('STATE', `${what} needs status ${allowed.join(' or ')}, the board says ${board.status}`);
}

function sync(ctx, board) {
  if (board.runId) syncRunFiles(board, runDir(ctx, board), ctx.config);
}

// Uncommitted work in the human's checkout. A run builds from the last
// commit, so none of this reaches the builder; the orchestrator lists it and
// asks before building without work the request may depend on.
const DIRTY_LIST_MAX = 50;
function dirtySummary(repoDir) {
  const status = statusMap(repoDir);
  const paths = Object.keys(status);
  const staged = paths.filter((p) => !' ?!'.includes(status[p][0]));
  return {
    count: paths.length,
    staged: staged.length,
    paths: paths.slice(0, DIRTY_LIST_MAX).map((p) => `${status[p]} ${p}`),
    truncated: paths.length > DIRTY_LIST_MAX,
  };
}

export function preflight(ctx, { worktree, dirty = false } = {}) {
  const links = ctx.config.worktree.links;
  const main = checkExclusions(ctx.repoDir, { links });
  const problems = [...main.problems];
  if (worktree && existsSync(worktree)) problems.push(...checkExclusions(worktree, { links }).problems.map((p) => `worktree: ${p}`));
  // Warnings never block a run; the orchestrator passes them on.
  const warnings = links.filter((l) => !existsSync(path.join(ctx.repoDir, l))).map((l) => `worktree link ${l} does not exist in the repository`);
  warnings.push(...packagingWarnings(ctx.repoDir));
  const rules = factoryPaths(ctx.factoryDir).houseRules;
  if (!existsSync(rules)) problems.push(`${rules} is missing; run /factory init`);
  else {
    const text = readFileSync(rules, 'utf8');
    if (/<!-- FILL\b/.test(text)) problems.push(`${rules} still has FILL sections; finish /factory init`);
    for (const m of text.matchAll(/<!-- UNCONFIRMED: ([^>]*?) -->/g)) warnings.push(`house rules, not confirmed by the human: ${m[1].trim()}`);
  }
  return { ok: problems.length === 0, problems, warnings, excludeFile: main.excludeFile, checked: main.checks.length, ...(dirty ? { dirty: dirtySummary(ctx.repoDir) } : {}) };
}

// Set the factory up in a repository: exclusions first, then the state
// directory, a config.json for overrides and the house-rules template. Never
// overwrites a file that exists. A new config.json links only the default
// dependency directories that exist and are not tracked.
export function initRepo(ctx, { templateFile }) {
  const paths = factoryPaths(ctx.factoryDir);
  const fresh = !existsSync(paths.config);
  const links = fresh
    ? ctx.config.worktree.links.filter((l) => existsSync(path.join(ctx.repoDir, l)) && !git(ctx.repoDir, ['ls-files', '--', l]).stdout.trim())
    : ctx.config.worktree.links;
  const exclusions = ensureExclusions(ctx.repoDir, { links });
  mkdirSync(paths.factoryDir, { recursive: true });
  const created = [];
  if (fresh) {
    writeJsonAtomic(paths.config, { worktree: { links } });
    created.push(paths.config);
  }
  if (!existsSync(paths.houseRules)) {
    writeFileAtomic(paths.houseRules, readFileSync(templateFile, 'utf8'));
    created.push(paths.houseRules);
  }
  const rulesText = readFileSync(paths.houseRules, 'utf8');
  const fill = [...rulesText.matchAll(/<!-- FILL: ([^>]*?) -->/g)].map((m) => m[1].trim());
  const check = checkExclusions(ctx.repoDir, { links });
  return { ok: check.ok, excludeFile: check.excludeFile, addedPatterns: exclusions.added, created, links, houseRules: paths.houseRules, fill, problems: check.problems };
}

function requirePreflight(ctx, worktree) {
  const pf = preflight(ctx, { worktree });
  if (!pf.ok) throw new FactoryError('EXCLUSION', 'factory exclusion check failed; no Git operation was run', pf.problems);
  return pf;
}

function slug(text, words = 5) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).slice(0, words).join('-') || 'feature';
}

function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Policy plumbing

const pluginDirOf = (ctx) => ctx.pluginDir ?? PLUGIN_DIR;
const fileSha = (dir, rel) => {
  const f = rel ? path.join(dir, rel) : null;
  return f && existsSync(f) ? sha256(readFileSync(f)) : null;
};

function requirePolicy(b) {
  const p = runPolicy(b);
  if (!p) throw new FactoryError('POLICY', 'this run has no valid policy in its board, so no step can be checked against it; `fac status` shows the board errors');
  return p;
}

// Every agent role a policy runs, in workflow order.
export const policyRoles = (p) =>
  [...new Set([p.roles.spec, p.roles.build, ...Object.values(p.reviewers.roleByArea), p.roles.approve === 'checks' ? null : p.roles.approve].filter(Boolean))];

// The whole change of a run so far (start..tip), as files and as a diff.
function changeFacts(ctx, b, tip) {
  const files = diffFiles(ctx.repoDir, b.startCommit, tip);
  const paths = [...new Set(files.flatMap((f) => [f.path, f.oldPath]).filter(Boolean))];
  const diffText = git(ctx.repoDir, ['diff', '-U0', '--no-color', '--no-ext-diff', b.startCommit, tip]).stdout;
  return { files, paths, diffText };
}

function assessChange(ctx, b, tip) {
  const { paths, diffText } = changeFacts(ctx, b, tip);
  return { ...assess(ctx.config, b.policy, { request: b.feature?.request ?? '', paths, diffText }), paths };
}

// Installed-plugin facts, only when some capability of these roles could be
// used natively. Never blocks: without them every role uses adaptations.
function capabilityFacts(ctx, policy) {
  const { registry, sha } = loadRegistry(pluginDirOf(ctx));
  const roles = [...policyRoles(policy), 'orchestrator'];
  const needs = registry.capabilities.some((c) => c.native !== 'never' && (c.roles?.[policy.profile] ?? []).some((r) => roles.includes(r) && (!c.nativeRoles || c.nativeRoles.includes(r))));
  if (!needs) return { registry, snapshot: null, note: `the ${policy.profile} profile uses no installed plugin`, checked: false };
  try {
    const { snapshot, cached } = installSnapshot(ctx, { list: ctx.list ?? claudeJson, registry, registrySha: sha, profileDir: ctx.claudeProfileDir });
    return { registry, snapshot, note: cached ? 'installed plugins from the cache' : 'installed plugins listed', checked: true };
  } catch (e) {
    return { registry, snapshot: null, note: `installed plugins could not be listed (${e.message}); adaptations are used where they exist`, checked: false };
  }
}

function resolveInto(ctx, policy, facts) {
  const graph = existsSync(path.join(ctx.repoDir, '.understand-anything', 'knowledge-graph.json'));
  const signals = signalsFor(policy.classification, { paths: policy.scope, graph, experiment: Boolean(policy.experiment) });
  const roles = [...policyRoles(policy), 'orchestrator'];
  policy.capabilities = resolveCapabilities(facts.registry, { profile: policy.profile, roles, signals, optIns: policy.optIns, snapshot: facts.snapshot });
  const req = requiredPlugins(facts.registry, policy.profile, roles);
  policy.plugins = {
    required: req.map((r) => r.id),
    missing: facts.snapshot ? req.filter((r) => !facts.snapshot.plugins[r.id]?.enabled).map((r) => r.id) : [],
    checked: facts.checked,
    note: facts.note,
  };
}

function writeContexts(ctx, b, roles, extra = {}) {
  const p = b.policy;
  if (!p) return {};
  const { registry } = loadRegistry(pluginDirOf(ctx));
  const dir = runDir(ctx, b);
  mkdirSync(path.join(dir, 'context'), { recursive: true });
  const out = {};
  for (const role of roles) {
    const text = renderContext({
      board: b, policy: p, role, config: ctx.config, runDir: dir, worktreeAbs: worktreeAbs(ctx, b),
      houseRules: factoryPaths(ctx.factoryDir).houseRules, registry, pluginDir: pluginDirOf(ctx), ...(extra[role] ?? {}),
    });
    writeFileAtomic(path.join(dir, 'context', `${role}.md`), text);
    out[role] = path.join(dir, 'context', `${role}.md`);
  }
  return out;
}

// What the orchestrator passes to the Agent tool for a role.
function spawnInfo(ctx, b, role, context) {
  const m = b.policy?.models?.[role] ?? { model: ctx.config.agents[role]?.model ?? null, effort: null };
  const last = [...(b.agents[role]?.sessions ?? [])].reverse().find((s) => s.agentId);
  return { role, subagent_type: ctx.config.agents[role].agent, model: m.model, effort: m.effort ?? null, context: context ?? null, resume: last?.agentId ?? null };
}

const latestChecks = (b, tip) => {
  const out = [];
  for (const c of b.policy?.checks.commands ?? []) {
    const r = [...b.checks].reverse().find((x) => x.id === c.id && x.command === c.command && x.commit === tip);
    if (r) out.push(r);
  }
  return out;
};

// Widen the run's policy when the facts need it: a higher profile, or more
// reviewers in the same profile. Work is kept; reasons are recorded.
function widen(ctx, b, { c, minimum = b.policy.profile, reasons, trigger, facts }) {
  const p = b.policy;
  const to = PROFILE_RANK[minimum] > PROFILE_RANK[p.profile] ? minimum : p.profile;
  const why = reasons?.length ? reasons : ['the change needs more reviews'];
  const r = upgradePolicy(ctx.config, p, { to, c, trigger, reasons: why, afterBuild: b.rounds.length > 0, now: nowIso() });
  if (!r.changed) return null;
  if (facts) resolveInto(ctx, r.policy, facts);
  else r.policy.capabilities = p.capabilities;
  // Sessions already spent stay spent: the widened plan is what ran plus
  // what the new profile still needs.
  const used = Object.values(b.agents).flatMap((x) => x.sessions).filter((s) => !s.resumed && !s.retry).length;
  r.policy.budget = { ...r.policy.budget, initialSessions: used + remainingSessions(b, r.policy), widenedAfter: used };
  b.policy = r.policy;
  for (const [role, m] of Object.entries(r.policy.models)) if (b.agents[role]) b.agents[role].model = m.model;
  b.revision.max = r.policy.revisionMax;
  if (!b.rounds.length && r.policy.roles.spec && b.stages.spec === 'SKIPPED') {
    b.stages.spec = 'PENDING';
    delete b.stageReasons.spec;
  }
  if (b.status === 'APPROVED' || b.approval.decision === 'APPROVE') {
    b.status = 'RUNNING';
    b.approval = { decision: null, by: null, reason: null, artifactId: null, at: null, commit: null };
    b.stages.approve = 'PENDING';
  }
  logEvent(b, `Policy ${p.profile} → ${to} (${trigger}): ${why.join('; ')}${r.added.length ? `; adds the ${r.added.join(', ')} review${r.added.length === 1 ? '' : 's'}` : ''}`);
  return { from: p.profile, to, reasons: why, added: r.added };
}

function remainingSessions(b, p) {
  const tip = b.rounds.at(-1)?.commit;
  const pass = b.reviews.at(-1);
  let n = 0;
  if (!b.rounds.length) n += (p.roles.spec && b.stages.spec !== 'DONE' ? 1 : 0) + 1;
  for (const a of p.reviewers.required) {
    const r = tip && pass?.commit === tip ? pass.results[a] : null;
    if (!(r?.status === 'PASS' && (!r.role || r.role === p.reviewers.roleByArea[a]))) n += 1;
  }
  return n + (p.roles.approve === 'checks' ? 0 : 1);
}

// Pure check of the candidate, so the CLI is only asked when roles change.
function prepareWiden(ctx, b, args) {
  const p = b.policy;
  const to = PROFILE_RANK[args.minimum ?? p.profile] > PROFILE_RANK[p.profile] ? args.minimum : p.profile;
  const r = upgradePolicy(ctx.config, p, { to, c: args.c, trigger: args.trigger, reasons: args.reasons ?? [], afterBuild: b.rounds.length > 0 });
  return r.changed ? capabilityFacts(ctx, r.policy) : null;
}

// What the board waits for next, for the orchestrator and `fac status`.
export function nextStep(ctx, b) {
  if (!b.runId || b.status === 'IDLE') return { step: 'start' };
  if (b.status === 'WAITING_FOR_HUMAN') return { step: 'ask-human' };
  if (b.status === 'APPROVED') return { step: 'merge-back' };
  if (b.status !== 'RUNNING') return { step: 'done' };
  const p = runPolicy(b);
  if (!p) return { step: 'blocked', detail: 'the run has no valid policy' };
  const running = Object.entries(b.agents).filter(([, a]) => a.status === 'RUNNING').map(([r]) => r);
  if (running.length) return { step: 'wait', roles: running };
  if (p.roles.spec && !['DONE', 'SKIPPED'].includes(b.stages.spec)) return { step: 'spawn', roles: [p.roles.spec] };
  const tip = b.rounds.at(-1)?.commit;
  const built = b.agents[p.roles.build]?.sessions.some((s) => s.result === 'DONE' && s.round === b.rounds.length);
  if (!tip || b.stages.build === 'ACTIVE') return built ? { step: 'commit-round' } : { step: 'spawn', roles: [p.roles.build] };
  if (!p.legacy && p.checks.commands.length && latestChecks(b, tip).length < p.checks.commands.length) return { step: 'checks-run' };
  const pass = b.reviews.at(-1);
  if (!pass || pass.commit !== tip || p.reviewers.required.some((a) => !pass.results[a] || pass.results[a].status === 'SKIPPED')) return { step: 'review-start' };
  const waiting = Object.entries(pass.results).filter(([, r]) => ['RUNNING', 'PENDING'].includes(r.status)).map(([a]) => p.reviewers.roleByArea[a] ?? a);
  if (waiting.length) return { step: 'spawn', roles: waiting };
  if (b.stages.review === 'ACTIVE') return { step: 'review-outcome' };
  if (b.stages.review === 'CHANGES') return { step: 'revise' };
  if (b.stages.review === 'BLOCKED') return { step: 'ask-human' };
  if (p.roles.approve === 'checks') return { step: 'approve-check' };
  return { step: 'spawn', roles: [p.roles.approve] };
}

// The evidence a deterministic approval (and a merge-back) needs, all bound
// to the tip commit. Anything missing, stale or failed is listed; nothing
// listed means the evidence holds.
export function evidenceGate(ctx, b, { tip }) {
  const p = b.policy;
  const missing = [];
  if (!p) return { ok: false, missing: ['the run has no valid policy'] };
  const dir = runDir(ctx, b);
  const last = b.rounds.at(-1);
  if (!last) missing.push('no committed round');
  else if (last.commit !== tip) missing.push(`the factory branch tip ${tip.slice(0, 7)} is not the last committed round ${last.commit.slice(0, 7)}`);
  if (!p.reviewers.required.length) missing.push('the run requires no review, and an empty review set never approves');
  const pass = b.reviews.at(-1);
  if (!pass) missing.push('no review pass');
  else {
    if (pass.commit !== tip) missing.push(`the last review pass reviewed ${String(pass.commit).slice(0, 7)}, not the tip ${tip.slice(0, 7)}`);
    for (const a of p.reviewers.required) {
      const r = pass.results[a];
      if (!r) {
        missing.push(`${a} review: not in the last pass`);
        continue;
      }
      if (r.status !== 'PASS') {
        missing.push(`${a} review: ${r.status}`);
        continue;
      }
      const rel = `reviews/pass-${r.carried?.pass ?? pass.pass}/${a}.md`;
      const sha = fileSha(dir, rel);
      if (!sha) missing.push(`${a} review: ${rel} is missing`);
      else if (sha !== r.reportSha) missing.push(`${a} review: ${rel} changed after it was recorded`);
      else if (!parseReviewReport(readFileSync(path.join(dir, rel), 'utf8'), a).valid) missing.push(`${a} review: ${rel} is malformed`);
    }
  }
  if (p.roles.approve === 'checks' && !p.checks.commands.length) missing.push('no checks are recorded; deterministic approval needs at least one');
  for (const c of p.checks.commands) {
    const r = [...b.checks].reverse().find((x) => x.id === c.id && x.command === c.command);
    if (!r || r.commit !== tip) missing.push(`check ${c.id} \`${c.command}\`: no result for ${tip.slice(0, 7)} (run fac checks-run)`);
    else if (r.refused) missing.push(`check ${c.id}: refused (${r.refused})`);
    else if (r.timedOut) missing.push(`check ${c.id}: timed out`);
    else if (r.dirtied.length) missing.push(`check ${c.id}: changed the worktree (${r.dirtied.slice(0, 3).join(', ')})`);
    else if (r.exitCode !== 0) missing.push(`check ${c.id}: exit ${r.exitCode}`);
    else if (!r.logSha || fileSha(dir, r.log) !== r.logSha) missing.push(`check ${c.id}: its log is missing or changed`);
  }
  if (p.acceptance.length) {
    const build = existsSync(path.join(dir, 'build.md')) ? readFileSync(path.join(dir, 'build.md'), 'utf8') : '';
    const absent = p.acceptance.filter((a) => !new RegExp(`\\b${a.id}\\b`).test(build)).map((a) => a.id);
    if (!build) missing.push('build.md is missing');
    else if (absent.length) missing.push(`build.md does not account for ${absent.join(', ')}`);
  }
  if (p.experiment) {
    const f = path.join(dir, 'experiments.tsv');
    const e = parseExperiments(existsSync(f) ? readFileSync(f, 'utf8') : '', p.experiment.maxTrials);
    if (!existsSync(f)) missing.push('experiments.tsv is missing');
    else if (!e.valid) missing.push(`experiments.tsv: ${e.errors.join('; ')}`);
  }
  return { ok: missing.length === 0, missing };
}

const ROLE_OUTPUTS = { planner: ['plan.md'], 'spec-writer': ['spec.md', 'plan.md'], approver: ['approval.md'] };
const outputsOf = (ctx, role) => ROLE_OUTPUTS[role] ?? (ctx.config.agents[role]?.stage === 'build' ? ['build.md'] : []);

// ---------------------------------------------------------------------------

function parseExperimentArg(ctx, experiment) {
  if (!experiment) return null;
  const problem = checkCommandProblem(experiment.metric ?? '');
  if (!experiment.metric || problem) throw new FactoryError('CHECK_REFUSED', problem ?? 'an experiment needs a metric command');
  const direction = experiment.direction ?? 'lower';
  if (!['lower', 'higher'].includes(direction)) throw new FactoryError('USAGE', '--experiment-direction must be lower or higher');
  return { metric: experiment.metric, direction, maxTrials: ctx.config.experiment.maxTrials, trialTimeoutSec: ctx.config.experiment.trialTimeoutSec };
}

function policyFor(ctx, { request, profile, brief, experiment, optIns = [], allReviewers = false, now }) {
  const requested = profile ?? ctx.config.policy?.defaultProfile ?? 'auto';
  if (!REQUESTABLE.includes(requested)) throw new FactoryError('USAGE', `--profile must be one of ${REQUESTABLE.join(', ')}`);
  for (const o of optIns) if (o !== 'browser-qa') throw new FactoryError('USAGE', `unknown --with ${o} (supported: browser-qa)`);
  const parsed = brief == null ? null : parseBrief(brief);
  const exp = parseExperimentArg(ctx, experiment);
  if (optIns.includes('browser-qa') && !ctx.config.qa.url) throw new FactoryError('CAPABILITY', 'browser QA needs qa.url in factory/config.json: the local URL (http://localhost:…) of a server the human runs');
  const policy = buildPolicy(ctx.config, { requested, request, brief: parsed, paths: parsed?.scope ?? [], experiment: exp, optIns, allReviewers, now });
  return { policy, brief: parsed };
}

// `fac classify`: the route a request would take, with no side effects.
export function classifyRun(ctx, args) {
  const { policy, brief } = policyFor(ctx, { ...args, now: nowIso() });
  return {
    profile: policy.profile, requested: policy.requested, escalated: policy.escalated, reasons: policy.reasons,
    roles: { ...policy.roles }, reviewers: { required: policy.reviewers.required, skipped: policy.reviewers.skipped },
    checks: policy.checks.commands, budget: { initialSessions: policy.budget.initialSessions, helpers: policy.budget.helpers },
    brief: brief ? { valid: brief.valid, errors: brief.errors, openQuestions: brief.openQuestions, acceptance: brief.acceptance.length, scope: brief.scope } : null,
    classification: policy.classification,
  };
}

export function startRun(ctx, { title, request, sessionId = null, model = null, now = new Date(), profile, brief = null, experiment = null, optIns = [], allReviewers = false }) {
  if (!title || !request) throw new FactoryError('USAGE', 'start needs a title and the request text');
  const paths = factoryPaths(ctx.factoryDir);
  const { board: current } = readBoard(paths.board, ctx.config);
  if (ACTIVE.includes(current.status)) {
    throw new FactoryError('ACTIVE_RUN', `run ${current.runId} is ${current.status}; ask the human whether to abandon it (fac.mjs stop) first`);
  }
  requirePreflight(ctx);
  const branch = currentBranch(ctx.repoDir);
  if (!branch) throw new FactoryError('DETACHED', 'HEAD is detached; ask the human to check out a branch');
  const { policy } = policyFor(ctx, { request, profile, brief, experiment, optIns, allReviewers, now: nowIso(now) });
  const refused = policy.checks.commands.map((c) => checkCommandProblem(c.command)).filter(Boolean);
  if (refused.length) throw new FactoryError('CHECK_REFUSED', 'the brief names checks the factory will not run; nothing was started', refused);
  const facts = capabilityFacts(ctx, policy);
  resolveInto(ctx, policy, facts);
  if (policy.plugins.missing.length) {
    throw new FactoryError('PLUGINS_MISSING', `this ${policy.profile} run's agents preload from plugins that are not installed or enabled (${policy.plugins.missing.map((m) => m.id ?? m).join(', ')}); nothing was started. \`fac plugins --profile ${policy.profile}\` prints the commands`, policy.plugins.missing);
  }
  if (policy.optIns.includes('browser-qa') && !facts.snapshot?.skills?.['qa-only']) {
    throw new FactoryError('CAPABILITY', "browser QA needs gstack's qa-only skill in this Claude profile (gstack's ./setup links it into ~/.claude/skills); the factory never installs gstack. Start without --with browser-qa, or install gstack first");
  }
  const start = headCommit(ctx.repoDir);

  let runId = `${localStamp(now)}-${slug(title)}`;
  for (let i = 2; existsSync(path.join(paths.runs, runId)) || refExists(ctx.repoDir, `factory/${runId}`); i++) runId = `${localStamp(now)}-${slug(title)}-${i}`;
  const dir = path.join(paths.runs, runId);
  mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  mkdirSync(path.join(dir, 'artifacts'), { recursive: true });

  // Starting state of the human's checkout, for the guard after each round.
  const status = statusMap(ctx.repoDir);
  const dirty = Object.keys(status);
  writeJsonAtomic(path.join(dir, 'artifacts', 'main-status.json'), { branch, start, status, hashes: hashFiles(ctx.repoDir, dirty), index: indexFingerprint(ctx.repoDir) });
  writeFileAtomic(path.join(dir, 'main-status.txt'), dirty.length ? `${dirty.map((p) => `${status[p]} ${p}`).join('\n')}\n` : '(clean)\n');
  writeFileAtomic(path.join(dir, 'request.md'), `# ${title}\n\n${request.trim()}\n`);
  if (brief != null) writeFileAtomic(path.join(dir, 'brief.md'), `${String(brief).trim()}\n`);

  const factoryBranch = `factory/${runId}`;
  const worktree = path.relative(ctx.repoDir, path.join(paths.worktrees, runId)).split(path.sep).join('/');
  git(ctx.repoDir, ['worktree', 'add', '-q', '-b', factoryBranch, worktree, start]);
  const wt = path.resolve(ctx.repoDir, worktree);
  const linked = [];
  for (const d of ctx.config.worktree.links) {
    const src = path.join(ctx.repoDir, d);
    const dst = path.join(wt, d);
    if (existsSync(src) && !existsSync(dst) && existsSync(path.dirname(dst))) {
      symlinkSync(src, dst, 'dir');
      linked.push(d);
    }
  }
  const pf = preflight(ctx, { worktree: wt });

  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    Object.assign(b, emptyBoard(ctx.config));
    const at = nowIso(now);
    Object.assign(b, {
      runId, feature: { title, request }, branch, startCommit: start, factoryBranch, worktree,
      orchestrator: { sessionId, model }, status: 'RUNNING', createdAt: at, policy,
    });
    b.revision.max = policy.revisionMax;
    for (const [role, m] of Object.entries(policy.models)) if (b.agents[role]) b.agents[role].model = m.model;
    setStage(b, 'request', 'DONE');
    setStage(b, 'worktree', 'DONE');
    if (!policy.roles.spec) {
      setStage(b, 'spec', 'SKIPPED');
      b.stageReasons.spec = policy.roles.specReason;
    }
    logEvent(b, `Run ${runId} started from ${branch} @ ${start.slice(0, 7)}; worktree ${worktree}${linked.length ? ` (linked ${linked.join(', ')})` : ''}`);
    logEvent(b, `Profile ${policy.profile}${policy.requested !== policy.profile ? ` (requested ${policy.requested})` : ''}: ${policy.reasons.join('; ') || 'no risk signals'}. Reviews: ${policy.reviewers.required.join(', ')}`);
    if (!pf.ok) logEvent(b, `Worktree exclusion warnings: ${pf.problems.join('; ')}`);
    const first = policy.roles.spec ?? policy.roles.build;
    const contexts = writeContexts(ctx, b, [first]);
    sync(ctx, b);
    return {
      runId, branch, start, factoryBranch, worktree, worktreeAbs: wt, runDir: dir, linked, dirtyFiles: dirty.length,
      profile: policy.profile, requested: policy.requested, escalated: policy.escalated, reasons: policy.reasons,
      reviewers: { required: policy.reviewers.required, skipped: policy.reviewers.skipped },
      checks: policy.checks.commands, budget: { initialSessions: policy.budget.initialSessions, helpers: policy.budget.helpers },
      capabilities: policy.capabilities.map((c) => `${c.id}→${c.role}: ${c.mode}`),
      next: { step: 'spawn', agents: [spawnInfo(ctx, b, first, contexts[first])] },
    };
  });
}

// An agent was spawned (or resumed). Record its session so its token usage
// can be attributed to this role, stage and round, and hold the run to its
// planned sessions.
export function agentStart(ctx, role, { agentId = null, pass = null, task = null, retry = false } = {}) {
  const roleCfg = ctx.config.agents[role];
  if (!roleCfg) throw new FactoryError('USAGE', `unknown role ${role}`);
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    requireStatus(b, ['RUNNING'], `starting ${role}`);
    const p = requirePolicy(b);
    const allowed = policyRoles(p);
    if (!allowed.includes(role)) throw new FactoryError('POLICY_ROLE', `the run's ${p.profile} policy has no ${role} step (its roles: ${allowed.join(', ')})`);
    const a = (b.agents[role] ??= { status: 'IDLE', model: roleCfg.model, observedModel: null, sessions: [] });
    const stage = roleCfg.stage;
    const round = stage === 'build' ? b.rounds.length : Math.max(0, b.rounds.length - 1);
    const thisPass = stage === 'review' ? (pass ?? b.reviews.at(-1)?.pass ?? null) : null;
    const resumed = Boolean(agentId && a.sessions.some((s) => s.agentId === agentId));
    if (!p.legacy && !resumed) {
      const last = a.sessions.at(-1);
      if (retry) {
        const used = a.sessions.filter((s) => s.retry).length;
        if (used >= p.budget.maxRetries) throw new FactoryError('BUDGET', `${role} already used its ${p.budget.maxRetries} retr${p.budget.maxRetries === 1 ? 'y' : 'ies'}; ask the human`);
        if (!last || (last.endedAt && !['FAILED', 'BLOCKED'].includes(last.result))) {
          throw new FactoryError('BUDGET', `a retry replaces a failed or unfinished session, and the last ${role} session ${last ? `finished with ${last.result}` : 'does not exist'}`);
        }
        if (!last.endedAt) Object.assign(last, { endedAt: nowIso(), result: 'REPLACED' });
      } else if (b.revision.round === 0 && b.revision.human === 0) {
        const fresh = Object.values(b.agents).flatMap((x) => x.sessions).filter((s) => !s.resumed && !s.retry).length;
        const dup = a.sessions.some((s) => !s.resumed && !s.retry && (stage !== 'review' || s.pass === thisPass));
        if (dup) throw new FactoryError('BUDGET', `${role} already has a session in this run's initial pass; resume it with the same --agent-id, or pass --retry after a failure`);
        if (fresh + 1 > p.budget.initialSessions) throw new FactoryError('BUDGET', `the ${p.profile} plan allows ${p.budget.initialSessions} agent sessions in the initial pass and ${fresh} already ran`);
      }
    }
    const m = p.models?.[role];
    a.sessions.push({ agentId, stage, round, pass: thisPass, resumed, retry: Boolean(retry && !resumed), startedAt: nowIso(), endedAt: null, result: null });
    a.status = 'RUNNING';
    if (m) a.model = m.model;
    if (stage !== 'review') setStage(b, stage, 'ACTIVE');
    for (const f of outputsOf(ctx, role)) expectRunFile(b, f, ctx.config, stage === 'build' ? { round } : {});
    logEvent(b, `${roleCfg.label} ${resumed ? 'resumed' : retry ? 'restarted (retry)' : 'started'}${task ? `: ${task}` : ''}${agentId ? ` (agent ${agentId})` : ''}`);
    sync(ctx, b);
    return { role, round, resumed, retry: Boolean(retry && !resumed), model: m?.model ?? a.model, effort: m?.effort ?? null };
  });
}

function closeSession(a, result) {
  const s = [...a.sessions].reverse().find((x) => !x.endedAt);
  if (s) {
    s.endedAt = nowIso();
    s.result = result;
  }
  return s;
}

// The planner's (or spec writer's) plan.md widens the brief: more criteria,
// more scope, more checks, never fewer. Its scope is checked for risk.
function absorbPlan(ctx, b, plan, { required }) {
  const pb = parseBrief(plan);
  const problems = [];
  if (required && (!pb.valid || !pb.scope.length)) problems.push(...pb.errors, ...(pb.scope.length ? [] : ['no scope (## Scope)']));
  const refused = pb.checks.map(checkCommandProblem).filter(Boolean);
  problems.push(...refused);
  if (problems.length) return { ok: false, problems };
  const p = b.policy;
  const ids = new Set(p.acceptance.map((a) => a.id));
  p.acceptance = [...p.acceptance, ...pb.acceptance.filter((a) => !ids.has(a.id))];
  p.scope = [...new Set([...p.scope, ...pb.scope])];
  for (const cmd of pb.checks) if (!p.checks.commands.some((x) => x.command === cmd)) p.checks.commands.push({ id: `C${p.checks.commands.length + 1}`, command: cmd, from: 'plan' });
  const c = classify({ request: b.feature?.request ?? '', paths: p.scope, extraHighRisk: ctx.config.policy?.highRiskPaths ?? [] });
  const min = minimumProfile({ ...c, ambiguous: false }, { brief: { ...pb, valid: true, errors: [], openQuestions: [] } });
  return { ok: true, c, minimum: min.profile, reasons: min.reasons.filter((r) => PROFILE_RANK[r.to] > PROFILE_RANK[p.profile]).map((r) => r.why), added: pb };
}

// An agent finished. The decision comes from the files it wrote, never from
// its reply: missing or malformed outputs fail the step.
export function agentDone(ctx, role, { blocked = null } = {}) {
  const roleCfg = ctx.config.agents[role];
  if (!roleCfg) throw new FactoryError('USAGE', `unknown role ${role}`);
  // The plan may widen the policy; list installs before taking the lock.
  let facts = null;
  {
    const { board } = readBoard(factoryPaths(ctx.factoryDir).board, ctx.config);
    if (board.policy && role === board.policy.roles.spec && !blocked) {
      const f = path.join(runDir(ctx, board), 'plan.md');
      if (existsSync(f)) {
        const probe = structuredClone(board);
        const r = absorbPlan(ctx, probe, readFileSync(f, 'utf8'), { required: role === 'planner' });
        if (r.ok) facts = prepareWiden(ctx, probe, { c: r.c, minimum: r.minimum, reasons: r.reasons, trigger: 'plan' });
      }
    }
  }
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    requireStatus(b, ['RUNNING'], `finishing ${role}`);
    const p = requirePolicy(b);
    const a = b.agents[role];
    if (!a) throw new FactoryError('STATE', `${role} never started`);
    const dir = runDir(ctx, b);
    const has = (rel) => existsSync(path.join(dir, rel)) && readFileSync(path.join(dir, rel), 'utf8').trim().length > 0;

    if (blocked) {
      closeSession(a, 'BLOCKED');
      a.status = 'BLOCKED';
      setStage(b, roleCfg.stage, 'BLOCKED');
      logEvent(b, `${roleCfg.label} is blocked: ${blocked}`);
      sync(ctx, b);
      return { ok: false, blocked };
    }

    let out = { ok: true };
    let widened = null;
    const isSpec = roleCfg.stage === 'spec';
    if (isSpec) {
      const missing = outputsOf(ctx, role).filter((f) => !has(f));
      out = { ok: missing.length === 0, missing };
      if (out.ok && b.policy) {
        const r = absorbPlan(ctx, b, readFileSync(path.join(dir, 'plan.md'), 'utf8'), { required: role === 'planner' });
        if (!r.ok) out = { ok: false, missing: ['plan.md'], problems: r.problems };
        else widened = widen(ctx, b, { c: r.c, minimum: r.minimum, reasons: r.reasons, trigger: 'plan', facts });
      }
    } else if (roleCfg.stage === 'build') {
      out = { ok: has('build.md'), missing: has('build.md') ? [] : ['build.md'] };
    } else if (role === 'approver') {
      const text = has('approval.md') ? readFileSync(path.join(dir, 'approval.md'), 'utf8') : '';
      const parsed = parseApproval(text);
      out = { ok: parsed.valid, decision: parsed.decision, reason: parsed.reason, missing: parsed.valid ? [] : ['approval.md'] };
      if (out.decision === 'APPROVE' && b.policy) {
        const tip = b.rounds.at(-1)?.commit;
        const gate = tip ? evidenceGate(ctx, b, { tip }) : { ok: false, missing: ['no committed round'] };
        if (!gate.ok) out = { ...out, decision: 'ESCALATE', reason: `the approver approved, but the evidence check failed: ${gate.missing.join('; ')}`, gate: gate.missing };
        else out.commit = tip;
      }
    } else if (roleCfg.stage === 'review') {
      const pass = b.reviews.at(-1);
      if (!pass) throw new FactoryError('STATE', 'no review pass is open; run review-start first');
      const area = roleCfg.area;
      const cur = pass.results[area];
      if (!cur || cur.status !== 'RUNNING' || (cur.role && cur.role !== role)) throw new FactoryError('STATE', `the ${area} review is not running for ${role} in pass ${pass.pass}`);
      const rel = `reviews/pass-${pass.pass}/${area}.md`;
      const text = has(rel) ? readFileSync(path.join(dir, rel), 'utf8') : '';
      const parsed = parseReviewReport(text, area);
      pass.results[area] = {
        ...cur,
        status: parsed.result,
        artifactId: runFileId(b, rel),
        findings: parsed.valid ? parsed.findings.length : null,
        note: parsed.valid ? null : text ? parsed.reason : 'report missing or malformed',
        role,
        commit: pass.commit,
        reportSha: text ? fileSha(dir, rel) : null,
      };
      out = { ok: true, area, result: parsed.result, valid: parsed.valid, findings: parsed.findings?.length ?? 0, report: path.join(dir, rel) };
    }

    const s = closeSession(a, out.decision ?? out.result ?? (out.ok ? 'DONE' : 'FAILED'));
    a.status = out.ok ? 'DONE' : 'FAILED';
    sync(ctx, b);

    if (isSpec) {
      for (const f of out.missing) markFailed(b, f);
      setStage(b, 'spec', out.ok ? 'DONE' : 'BLOCKED');
    }
    if (roleCfg.stage === 'build' && !out.ok) markFailed(b, 'build.md');
    if (role === 'approver') {
      if (!out.ok) markFailed(b, 'approval.md');
      b.approval = { decision: out.decision, by: 'approver', reason: out.reason, artifactId: runFileId(b, 'approval.md'), at: nowIso(), commit: out.commit ?? null };
      if (out.decision === 'APPROVE') {
        setStage(b, 'approve', 'DONE');
        b.status = 'APPROVED';
      } else setStage(b, 'approve', 'BLOCKED');
    }
    const label = roleCfg.label;
    logEvent(b, out.result ? `${label} review: ${out.result}${out.valid === false ? ' (report missing or malformed)' : ''}` : out.decision ? `Approver decided ${out.decision}${out.gate ? ' (evidence check failed)' : ''}` : `${label} finished${out.ok ? '' : `, missing ${out.missing.join(', ')}`}`);
    let next = null;
    if (isSpec && out.ok && b.policy) {
      const build = b.policy.roles.build;
      next = { step: 'spawn', agents: [spawnInfo(ctx, b, build, writeContexts(ctx, b, [build])[build])] };
    }
    return { ...out, session: s?.agentId ?? null, ...(widened ? { escalated: widened } : {}), ...(next ? { next } : {}) };
  });
}

// Commit what the builder wrote in the worktree as one reviewable round,
// then re-route the run if the change needs a bigger profile.
export function commitRound(ctx, { allowEmpty = false } = {}) {
  const { board } = readBoard(factoryPaths(ctx.factoryDir).board, ctx.config);
  requireStatus(board, ['RUNNING'], 'committing a round');
  requirePolicy(board);
  const wt = worktreeAbs(ctx, board);
  if (!existsSync(wt)) throw new FactoryError('WORKTREE', `worktree ${board.worktree} does not exist`);
  requirePreflight(ctx, wt);
  if (currentBranch(wt) !== board.factoryBranch) throw new FactoryError('WORKTREE', `worktree is not on ${board.factoryBranch}`);

  const n = board.rounds.length;
  const human = board.revision.pending === 'human';
  const label = n === 0 ? 'Initial build' : human ? `Human revision ${board.revision.human}` : `Revision ${board.revision.round}`;
  const message = `factory ${board.runId}: ${label.toLowerCase()}`;

  // info/exclude keeps factory paths and the dependency symlinks out; the
  // policy check below refuses anything that slips through anyway.
  git(wt, ['add', '-A']);
  const files = stagedFiles(wt);
  const bad = policyViolations(files);
  const diff = git(wt, ['diff', '--cached', '-U0', '--no-color', 'HEAD']).stdout;
  for (const p of secretLines(diff)) bad.push({ path: p, why: 'added lines look like a credential' });
  if (bad.length) {
    git(wt, ['reset', '-q']);
    throw new FactoryError('POLICY', 'the round contains files the factory must not commit; nothing was committed', bad);
  }
  if (!files.length && !allowEmpty) throw new FactoryError('NO_CHANGES', 'the builder left no changes in the worktree');
  git(wt, ['commit', '-q', ...(files.length ? [] : ['--allow-empty']), '-m', message]);
  const commit = headCommit(wt);

  // Guard: the builder must not have written into the human's checkout.
  const baseline = readJson(path.join(runDir(ctx, board), 'artifacts', 'main-status.json'), { status: {}, hashes: {} });
  const nowStatus = statusMap(ctx.repoDir);
  const touched = files.flatMap((f) => [f.path, f.oldPath]).filter(Boolean);
  const hashesNow = hashFiles(ctx.repoDir, touched.filter((p) => baseline.status[p]));
  const violations = touched.filter((p) => (baseline.status[p] ? hashesNow[p] !== baseline.hashes[p] : Boolean(nowStatus[p])));

  const prev = n === 0 ? board.startCommit : board.rounds[n - 1].commit;
  const patch = git(ctx.repoDir, ['diff', '--binary', '--find-renames', prev, commit]).stdout;
  writeFileAtomic(path.join(runDir(ctx, board), 'artifacts', `round-${n}.patch`), patch);

  // Re-evaluate the risk on the whole change so far.
  const assessment = board.policy ? assessChange(ctx, board, commit) : null;
  const facts = assessment ? prepareWiden(ctx, board, { c: assessment.c, minimum: assessment.minimum, reasons: assessment.reasons, trigger: 'diff' }) : null;

  const result = updateBoard(ctx.factoryDir, ctx.config, (b) => {
    const round = { round: n, label, human, commit, committedAt: nowIso(), files };
    b.rounds.push(round);
    b.revision.pending = null;
    registerRound(b, round);
    setStage(b, 'build', 'DONE');
    if (b.approval.commit && b.approval.commit !== commit) b.approval = { decision: null, by: null, reason: null, artifactId: null, at: null, commit: null };
    logEvent(b, `${label} committed as ${commit.slice(0, 7)} (${files.length} file${files.length === 1 ? '' : 's'})`);
    if (violations.length) logEvent(b, `Guard: changed in the main checkout during the build: ${violations.join(', ')}`);
    const widened = assessment ? widen(ctx, b, { c: assessment.c, minimum: assessment.minimum, reasons: assessment.reasons, trigger: 'diff', facts }) : null;
    sync(ctx, b);
    return { round: n, label, commit, files, profile: runPolicy(b).profile, ...(widened ? { escalated: widened } : {}), next: nextStep(ctx, b) };
  });
  // The round stays recorded (it is committed in the worktree); the
  // orchestrator must ask the human before going on.
  if (violations.length) throw new FactoryError('GUARD', 'files from this round also changed in the main checkout; ask the human', violations);
  return result;
}

// Paths with uncommitted changes in the worktree (links excluded).
function worktreeDirty(ctx, wt) {
  return git(wt, ['status', '--porcelain', '-z', '--', '.', ...ctx.config.worktree.links.map((l) => `:(exclude)${l}`)]).stdout
    .split('\0').filter(Boolean).filter((e) => /^.. /.test(e)).map((e) => e.slice(3));
}

const LOG_MAX = 256 * 1024;
const redact = (text) => text.split('\n').map((l) => (SECRET_CONTENT.some((re) => re.test(l)) ? '[line removed: it looks like a credential]' : l)).join('\n');

// The environment a check runs in: the factory's own, without what would
// make a check report to the process that launched fac (a node --test
// parent turns a nested node --test into its child, which exits 0).
function checkEnv() {
  const env = { ...process.env, CI: process.env.CI ?? '1' };
  for (const k of ['NODE_TEST_CONTEXT', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE']) delete env[k];
  return env;
}

// Run the recorded checks on the committed round, in the worktree, and bind
// each result to the commit. A check that changes the worktree fails.

export function checksRun(ctx) {
  const { board } = readBoard(factoryPaths(ctx.factoryDir).board, ctx.config);
  requireStatus(board, ['RUNNING'], 'running checks');
  const p = requirePolicy(board);
  if (p.legacy) throw new FactoryError('STATE', 'version-2 runs record no checks; their approver re-runs the tests');
  const last = board.rounds.at(-1);
  if (!last) throw new FactoryError('STATE', 'no committed round to check');
  if (!p.checks.commands.length) throw new FactoryError('STATE', 'the run records no checks (add one with fac checks --add)');
  const wt = worktreeAbs(ctx, board);
  if (!existsSync(wt)) throw new FactoryError('WORKTREE', `worktree ${board.worktree} does not exist`);
  if (headCommit(wt) !== last.commit) throw new FactoryError('WORKTREE', 'the worktree HEAD is not the last committed round');
  const dirty = worktreeDirty(ctx, wt);
  if (dirty.length) throw new FactoryError('WORKTREE_DIRTY', 'the worktree has uncommitted changes; commit the round first (fac commit-round)', dirty.slice(0, 20));
  const dir = runDir(ctx, board);
  mkdirSync(path.join(dir, 'checks', `round-${last.round}`), { recursive: true });
  const results = [];
  for (const c of p.checks.commands) {
    const base = { id: c.id, command: c.command, commit: last.commit, round: last.round, at: nowIso() };
    const refused = checkCommandProblem(c.command);
    if (refused) {
      results.push({ ...base, exitCode: null, timedOut: false, refused, dirtied: [], durationMs: 0, log: null, logSha: null });
      continue;
    }
    const t0 = Date.now();
    const r = spawnSync('/bin/sh', ['-c', c.command], { cwd: wt, encoding: 'utf8', timeout: p.checks.timeoutSec * 1000, maxBuffer: 32 * 1024 * 1024, env: checkEnv() });
    let log = redact(`$ ${c.command}\n${r.stdout ?? ''}${r.stderr ?? ''}`);
    if (log.length > LOG_MAX) log = `[first ${log.length - LOG_MAX} characters cut]\n${log.slice(-LOG_MAX)}`;
    const rel = `checks/round-${last.round}/${c.id}.log`;
    writeFileAtomic(path.join(dir, rel), log);
    const moved = headCommit(wt) !== last.commit;
    const dirtied = [...(moved ? ['HEAD moved'] : []), ...worktreeDirty(ctx, wt)];
    results.push({ ...base, exitCode: r.status ?? null, timedOut: r.error?.code === 'ETIMEDOUT', refused: null, dirtied, durationMs: Date.now() - t0, log: rel, logSha: sha256(log) });
    if (dirtied.length) break;
  }
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    b.checks.push(...results);
    const failed = results.filter((r) => r.refused || r.timedOut || r.exitCode !== 0 || r.dirtied.length);
    logEvent(b, `Checks on ${last.commit.slice(0, 7)}: ${results.map((r) => `${r.id} ${r.refused ? 'refused' : r.timedOut ? 'timed out' : r.dirtied.length ? 'changed the worktree' : `exit ${r.exitCode}`}`).join(', ')}`);
    sync(ctx, b);
    return {
      ok: failed.length === 0 && results.length === p.checks.commands.length, commit: last.commit, round: last.round,
      results: results.map((r) => ({ id: r.id, command: r.command, exitCode: r.exitCode, timedOut: r.timedOut, refused: r.refused, dirtied: r.dirtied, log: r.log && path.join(dir, r.log) })),
      next: nextStep(ctx, b),
    };
  });
}

// `fac checks --add CMD`: checks can be added to a run, never removed.
export function addCheck(ctx, { command }) {
  if (!command || command === true) throw new FactoryError('USAGE', 'checks --add needs a command');
  const problem = checkCommandProblem(command);
  if (problem) throw new FactoryError('CHECK_REFUSED', problem);
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    requireStatus(b, ['RUNNING', 'WAITING_FOR_HUMAN', 'APPROVED'], 'adding a check');
    const p = requirePolicy(b);
    if (p.legacy) throw new FactoryError('STATE', 'version-2 runs record no checks');
    if (p.checks.commands.some((c) => c.command === command)) return { added: false, checks: p.checks.commands };
    const id = `C${p.checks.commands.length + 1}`;
    p.checks.commands.push({ id, command, from: 'orchestrator' });
    p.history.push({ at: nowIso(), from: p.profile, to: p.profile, trigger: 'checks', reasons: [`added check ${id}: ${command}`] });
    if (b.status === 'APPROVED') {
      b.status = 'RUNNING';
      b.approval = { decision: null, by: null, reason: null, artifactId: null, at: null, commit: null };
      b.stages.approve = 'PENDING';
    }
    logEvent(b, `Check ${id} added: ${command}`);
    return { added: true, id, checks: p.checks.commands, next: nextStep(ctx, b) };
  });
}

// A PASS from an earlier pass that still holds for the tip: the same
// commit, or (standard profile, specialist areas only) a later commit whose
// changes since touch nothing that area reviews.
function carryFrom(ctx, b, area, tip, p) {
  for (const prev of [...b.reviews].reverse()) {
    const r = prev.results[area];
    if (!r || r.status !== 'PASS') continue;
    const origin = r.carried ?? { pass: prev.pass, commit: r.commit ?? prev.commit };
    if (!origin.commit) return null;
    const sha = fileSha(runDir(ctx, b), `reviews/pass-${origin.pass}/${area}.md`);
    if (!sha || sha !== r.reportSha) return null;
    // A review by a lighter reviewer never stands in for the profile's own.
    if (r.role && r.role !== p.reviewers.roleByArea[area]) return null;
    const keep = { artifactId: r.artifactId, findings: r.findings, note: null, role: r.role, commit: origin.commit, reportSha: r.reportSha, carried: origin };
    if (origin.commit === tip) return { ...keep, reason: `PASS from pass ${origin.pass} on this same commit` };
    if (p.profile !== 'standard' || area === 'code') return null;
    const files = diffFiles(ctx.repoDir, origin.commit, tip);
    const paths = [...new Set(files.flatMap((f) => [f.path, f.oldPath]).filter(Boolean))];
    const diffText = git(ctx.repoDir, ['diff', '-U0', '--no-color', '--no-ext-diff', origin.commit, tip]).stdout;
    const c = classify({ paths, diffText, extraHighRisk: ctx.config.policy?.highRiskPaths ?? [] });
    const relevant = area === 'security' ? c.high.length > 0 || c.medium.includes('api') || c.medium.includes('data') : c.medium.includes('ui');
    return relevant ? null : { ...keep, reason: `PASS from pass ${origin.pass} carried: nothing changed since ${origin.commit.slice(0, 7)} touches what the ${area} review covers` };
  }
  return null;
}

export function reviewStart(ctx) {
  const { board } = readBoard(factoryPaths(ctx.factoryDir).board, ctx.config);
  requireStatus(board, ['RUNNING'], 'starting reviews');
  requirePolicy(board);
  const tip0 = board.rounds.at(-1)?.commit;
  const assessment = board.policy && tip0 ? assessChange(ctx, board, tip0) : null;
  const facts = assessment ? prepareWiden(ctx, board, { c: assessment.c, minimum: assessment.minimum, reasons: assessment.reasons, trigger: 'review' }) : null;
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    requireStatus(b, ['RUNNING'], 'starting reviews');
    const last = b.rounds.at(-1);
    if (!last) throw new FactoryError('STATE', 'no committed round to review');
    const widened = assessment ? widen(ctx, b, { c: assessment.c, minimum: assessment.minimum, reasons: assessment.reasons, trigger: 'review', facts }) : null;
    const p = requirePolicy(b);
    const prevPass = b.reviews.at(-1);
    if (prevPass?.commit === last.commit && p.reviewers.required.every((a) => prevPass.results[a] && prevPass.results[a].status !== 'SKIPPED')) {
      throw new FactoryError('STATE', `round ${last.round} is already under review (pass ${prevPass.pass})`);
    }
    const pass = b.reviews.length + 1;
    const dir = runDir(ctx, b);
    mkdirSync(path.join(dir, 'reviews', `pass-${pass}`), { recursive: true });
    const results = {};
    const reports = {};
    const carried = {};
    const skipped = {};
    for (const area of REVIEW_AREAS) {
      if (!p.reviewers.required.includes(area)) {
        if (!p.legacy) {
          skipped[area] = p.reviewers.skipped[area] ?? 'not required by the run policy';
          results[area] = { status: 'SKIPPED', artifactId: null, findings: null, note: null, role: null, reason: skipped[area], commit: last.commit, reportSha: null, carried: null };
        }
        continue;
      }
      const role = p.reviewers.roleByArea[area];
      const carry = p.legacy ? null : carryFrom(ctx, b, area, last.commit, p);
      if (carry) {
        results[area] = { status: 'PASS', ...carry };
        carried[area] = carry.reason;
        continue;
      }
      const rel = `reviews/pass-${pass}/${area}.md`;
      results[area] = { status: 'RUNNING', artifactId: expectRunFile(b, rel, ctx.config, { round: last.round }), findings: null, note: null, role, reason: p.reviewers.reasons?.[area] ?? null, commit: last.commit, reportSha: null, carried: null };
      reports[role] = path.join(dir, rel);
    }
    b.reviews.push({ pass, round: last.round, commit: last.commit, startedAt: nowIso(), results });
    setStage(b, 'review', 'ACTIVE');
    logEvent(b, `Review pass ${pass} started on ${last.label.toLowerCase()} (${last.commit.slice(0, 7)}): ${Object.keys(reports).join(', ') || 'nothing to rerun'}${Object.keys(carried).length ? `; carried ${Object.keys(carried).join(', ')}` : ''}${Object.keys(skipped).length ? `; skipped ${Object.keys(skipped).join(', ')}` : ''}`);
    const checkResults = latestChecks(b, last.commit);
    const contexts = writeContexts(ctx, b, Object.keys(reports), Object.fromEntries(Object.keys(reports).map((r) => [r, { pass, reason: p.reviewers.reasons?.[ctx.config.agents[r].area] ?? null, checkResults }])));
    sync(ctx, b);
    return {
      pass, round: last.round, commit: last.commit, reports, carried, skipped,
      agents: Object.keys(reports).map((r) => spawnInfo(ctx, b, r, contexts[r] ?? null)),
      ...(widened ? { escalated: widened } : {}),
    };
  });
}

// After the required reviewers: ALL_PASS, REVISE (another automatic round
// is allowed) or EXHAUSTED (escalate).
export function reviewOutcome(ctx) {
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    requireStatus(b, ['RUNNING'], 'aggregating reviews');
    const p = requirePolicy(b);
    const pass = b.reviews.at(-1);
    if (!pass) throw new FactoryError('STATE', 'no review pass');
    const running = Object.entries(pass.results).filter(([, r]) => r.status === 'RUNNING' || r.status === 'PENDING').map(([k]) => k);
    if (running.length) throw new FactoryError('WAITING', `still waiting for: ${running.join(', ')}`);
    const dir = runDir(ctx, b);
    if (!p.legacy) {
      const tip = b.rounds.at(-1)?.commit;
      if (pass.commit !== tip) throw new FactoryError('STATE', `pass ${pass.pass} reviewed ${String(pass.commit).slice(0, 7)}, but the last round is ${String(tip).slice(0, 7)}; run review-start`);
      if (!p.reviewers.required.length) throw new FactoryError('POLICY', 'the run requires no review; an empty review set never approves');
      const absent = p.reviewers.required.filter((a) => !pass.results[a] || pass.results[a].status === 'SKIPPED');
      if (absent.length) throw new FactoryError('STATE', `pass ${pass.pass} lacks the required ${absent.join(', ')} review; run review-start`);
      // Evidence is the report as recorded: a report edited since is stale.
      for (const a of p.reviewers.required) {
        const r = pass.results[a];
        if (r.status !== 'PASS') continue;
        const sha = fileSha(dir, `reviews/pass-${r.carried?.pass ?? pass.pass}/${a}.md`);
        if (!sha || sha !== r.reportSha) Object.assign(r, { status: 'CHANGES', note: 'the report changed after it was recorded, or is missing' });
      }
    }
    const areas = p.legacy ? Object.keys(pass.results) : p.reviewers.required;
    const changes = areas.filter((a) => pass.results[a]?.status === 'CHANGES').map((a) => [a, pass.results[a]]);
    if (!changes.length) {
      setStage(b, 'review', 'DONE');
      const skipped = Object.entries(pass.results).filter(([, r]) => r.status === 'SKIPPED').map(([a]) => a);
      logEvent(b, `Review pass ${pass.pass}: all required reviews PASS (${areas.join(', ')})${skipped.length ? `; skipped ${skipped.join(', ')}` : ''}`);
      if (!p.legacy && p.roles.approve !== 'checks') {
        const role = p.roles.approve;
        const contexts = writeContexts(ctx, b, [role], { [role]: { checkResults: latestChecks(b, pass.commit) } });
        return { outcome: 'ALL_PASS', pass: pass.pass, next: { step: 'spawn', agents: [spawnInfo(ctx, b, role, contexts[role])] } };
      }
      return { outcome: 'ALL_PASS', pass: pass.pass, next: nextStep(ctx, b) };
    }
    const reports = [];
    b.requestedChanges = b.requestedChanges.filter((c) => c.pass !== pass.pass);
    for (const [area, r] of changes) {
      const rel = `reviews/pass-${pass.pass}/${area}.md`;
      reports.push(path.join(dir, rel));
      const text = existsSync(path.join(dir, rel)) ? readFileSync(path.join(dir, rel), 'utf8') : '';
      const parsed = parseReviewReport(text, area);
      const findings = parsed.valid ? parsed.findings : [];
      if (!findings.length) b.requestedChanges.push({ pass: pass.pass, area, severity: 'blocker', summary: r.note ?? 'CHANGES with no parsable numbered findings; read the report', artifactId: r.artifactId });
      for (const f of findings) b.requestedChanges.push({ pass: pass.pass, area, severity: f.severity, summary: f.summary, artifactId: r.artifactId });
    }
    if (b.revision.round < b.revision.max) {
      setStage(b, 'review', 'CHANGES');
      logEvent(b, `Review pass ${pass.pass}: CHANGES from ${changes.map(([a]) => a).join(', ')}`);
      return { outcome: 'REVISE', pass: pass.pass, nextRevision: b.revision.round + 1, reports };
    }
    setStage(b, 'review', 'BLOCKED');
    logEvent(b, `Review pass ${pass.pass}: CHANGES after ${b.revision.max} revision round${b.revision.max === 1 ? '' : 's'}`);
    return { outcome: 'EXHAUSTED', pass: pass.pass, revisions: b.revision.max, reports };
  });
}

// Open the next build round: an automatic revision (counts against the
// limit) or a human-directed one after an escalation (does not).
export function revise(ctx, { human = false } = {}) {
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    if (human) {
      requireStatus(b, ['WAITING_FOR_HUMAN', 'RUNNING'], 'a human revision');
      b.revision.human += 1;
      b.revision.pending = 'human';
      b.status = 'RUNNING';
      b.approval = { decision: null, by: null, reason: null, artifactId: null, at: null, commit: null };
      for (const s of ['review', 'approve']) b.stages[s] = 'PENDING';
    } else {
      requireStatus(b, ['RUNNING'], 'a revision');
      if (b.revision.round >= b.revision.max) throw new FactoryError('LIMIT', `already used ${b.revision.max} automatic revision round${b.revision.max === 1 ? '' : 's'}`);
      b.revision.round += 1;
      b.revision.pending = 'auto';
    }
    setStage(b, 'build', 'ACTIVE');
    const label = human ? `Human revision ${b.revision.human}` : `Revision ${b.revision.round}`;
    logEvent(b, `${label} started`);
    const p = runPolicy(b);
    const pass = b.reviews.at(-1);
    const dir = runDir(ctx, b);
    const reports = human || !pass ? [] : Object.entries(pass.results).filter(([, r]) => r.status === 'CHANGES').map(([a]) => path.join(dir, `reviews/pass-${pass.pass}/${a}.md`));
    const role = p?.roles.build ?? 'builder';
    const contexts = b.policy ? writeContexts(ctx, b, [role], { [role]: { reports } }) : {};
    return { label, round: b.rounds.length, reports, agent: spawnInfo(ctx, b, role, contexts[role] ?? null) };
  });
}

export function escalate(ctx, { by = 'orchestrator', reason }) {
  if (!reason) throw new FactoryError('USAGE', 'escalate needs --reason');
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    if (!b.runId) throw new FactoryError('STATE', 'no run to escalate');
    const dir = runDir(ctx, b);
    const open = b.requestedChanges.filter((c) => c.pass === b.reviews.at(-1)?.pass);
    const files = [...new Set(b.rounds.flatMap((r) => r.files.map((f) => f.path)))];
    const art = (id) => b.artifacts.find((a) => a.id === id)?.path;
    const lines = [
      `# Escalation — ${b.feature?.title ?? b.runId}`,
      '',
      `**Reason:** ${reason}`,
      `**Escalated by:** ${by}`,
      `**Run:** \`${b.runId}\` · started from \`${b.branch}\` @ \`${b.startCommit?.slice(0, 7)}\``,
      ...(b.policy ? [`**Profile:** ${b.policy.profile} (requested ${b.policy.requested}) · required reviews: ${b.policy.reviewers.required.join(', ')}${Object.keys(b.policy.reviewers.skipped).length ? ` · skipped: ${Object.entries(b.policy.reviewers.skipped).map(([a, why]) => `${a} (${why})`).join('; ')}` : ''}`] : []),
      '',
      '## Unresolved findings',
      ...(open.length ? open.map((c, i) => `${i + 1}. [${c.severity}] ${c.area}: ${c.summary} (\`${art(c.artifactId) ?? 'report'}\`)`) : ['None from the last review pass.']),
      ...(existsSync(path.join(dir, 'approval.md')) ? ['', 'The approver\'s findings and required manual actions are in `approval.md`.'] : []),
      '',
      '## Relevant files',
      ...(files.length ? files.map((f) => `- \`${f}\``) : ['- No application files were committed.']),
      '',
      '## Inspect the work',
      '```sh',
      `cd ${b.worktree}`,
      `git log --oneline ${b.startCommit?.slice(0, 7)}..`,
      `git diff ${b.startCommit?.slice(0, 7)}..`,
      '```',
      '',
      '## Next actions',
      '- `/factory approve [note]` approves this work and applies it to your branch as unstaged changes (after the Git safety checks).',
      `- Or tell the orchestrator what to change; that becomes a human revision, which does not count against the limit of ${b.revision.max} automatic revision round${b.revision.max === 1 ? '' : 's'}.`,
      `- Or abandon the run: \`git worktree remove --force ${b.worktree}\` and \`git branch -D ${b.factoryBranch}\`.`,
      '',
      '## What approval requires',
      '- The run has a committed build.',
      `- You are on \`${b.branch}\` and HEAD is still \`${b.startCommit?.slice(0, 7)}\`.`,
      '- The worktree is clean, the factory exclusions pass, and the patch applies cleanly (`git apply --check`).',
      '',
    ];
    writeFileAtomic(path.join(dir, 'escalation.md'), lines.join('\n'));
    const active = Object.entries(b.stages).find(([, s]) => s === 'ACTIVE')?.[0] ?? b.stage ?? 'approve';
    setStage(b, active, 'BLOCKED');
    b.status = 'WAITING_FOR_HUMAN';
    for (const a of Object.values(b.agents)) if (a.status === 'RUNNING') a.status = 'IDLE';
    sync(ctx, b);
    b.approval = { decision: 'ESCALATE', by, reason, artifactId: runFileId(b, by === 'approver' ? 'approval.md' : 'escalation.md'), at: nowIso(), commit: null };
    logEvent(b, `Escalated by ${by}: ${reason}`);
    return { file: path.join(dir, 'escalation.md') };
  });
}

// `/factory approve [note]`: the human approves escalated work.
export function humanApprove(ctx, { note = null } = {}) {
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    if (b.status !== 'WAITING_FOR_HUMAN') throw new FactoryError('STATE', `nothing is waiting for approval (status ${b.status})`);
    if (!b.rounds.length || b.stages.build === 'ACTIVE') throw new FactoryError('NO_BUILD', 'there is no committed build to approve');
    b.approval = { decision: 'APPROVE', by: 'human', reason: note || 'approved by a human', artifactId: runFileId(b, 'escalation.md'), at: nowIso(), commit: b.rounds.at(-1).commit };
    setStage(b, 'approve', 'DONE');
    b.status = 'APPROVED';
    logEvent(b, `Approved by the human${note ? `: ${note}` : ''}`);
    return { runId: b.runId };
  });
}

// Apply the approved branch to the human's checkout as unstaged changes.
// Every check runs before anything is modified; any failure leaves the
// checkout exactly as it was.
export function mergeBack(ctx, { notes = '', allowMovedHead = false } = {}) {
  const paths = factoryPaths(ctx.factoryDir);
  const { board } = readBoard(paths.board, ctx.config);
  requireStatus(board, ['APPROVED'], 'merge-back');
  const repo = ctx.repoDir;
  const wt = worktreeAbs(ctx, board);
  const dir = runDir(ctx, board);
  const fail = (code, message, details) => {
    throw new FactoryError(code, `${message}; nothing was changed in your checkout`, details);
  };

  const branch = currentBranch(repo);
  if (branch !== board.branch) fail('BRANCH', `you are on ${branch ?? 'a detached HEAD'}, the run started from ${board.branch}`);
  const head = headCommit(repo);
  if (head !== board.startCommit && !allowMovedHead) fail('HEAD_MOVED', `HEAD moved from ${board.startCommit.slice(0, 7)} to ${head.slice(0, 7)}`);
  if (existsSync(wt)) {
    const dirty = git(wt, ['status', '--porcelain', '--', '.', ...ctx.config.worktree.links.map((l) => `:(exclude)${l}`)]).stdout.trim();
    if (dirty) fail('WORKTREE_DIRTY', 'the worktree has uncommitted changes', dirty.split('\n'));
  }
  requirePreflight(ctx, existsSync(wt) ? wt : undefined);
  const ops = pendingOperations(repo);
  if (ops.length) fail('GIT_STATE', `the repository has an operation in progress (${ops.join(', ')})`);
  if (!refExists(repo, board.factoryBranch)) fail('NO_BRANCH', `branch ${board.factoryBranch} is gone`);
  const tip = gitOut(repo, ['rev-parse', `refs/heads/${board.factoryBranch}`]);
  if (board.rounds.at(-1)?.commit !== tip) fail('TIP', `the factory branch tip ${tip.slice(0, 7)} is not the last reviewed round`);

  // Version-3 runs: the approval must be for this exact commit, its evidence
  // must still hold, and the change must still fit the run's profile. A
  // human's approval of escalated work stands on the human's decision.
  const policy = runPolicy(board);
  if (!policy) fail('POLICY', 'the run has no valid policy');
  if (!policy.legacy && board.approval.by !== 'human') {
    if (board.approval.commit !== tip) fail('STALE_APPROVAL', `the approval is for ${String(board.approval.commit).slice(0, 7)}, the factory branch is at ${tip.slice(0, 7)}`);
    const assessment = assessChange(ctx, board, tip);
    const facts = prepareWiden(ctx, board, { c: assessment.c, minimum: assessment.minimum, reasons: assessment.reasons, trigger: 'merge' });
    if (facts || PROFILE_RANK[assessment.minimum] > PROFILE_RANK[policy.profile]) {
      const w = updateBoard(ctx.factoryDir, ctx.config, (b) => widen(ctx, b, { c: assessment.c, minimum: assessment.minimum, reasons: assessment.reasons, trigger: 'merge', facts }));
      if (w) fail('ESCALATED', `the change needs the ${w.to} profile${w.added.length ? ` and the ${w.added.join(', ')} review` : ''} before merge-back (${w.reasons.join('; ')}); the run is RUNNING again with its work kept`);
    }
    const gate = evidenceGate(ctx, board, { tip });
    if (!gate.ok) fail('EVIDENCE', 'the approval evidence no longer holds', gate.missing);
  }

  const files = diffFiles(repo, board.startCommit, tip);
  const bad = policyViolations(files);
  const patch = git(repo, ['diff', '--binary', '--find-renames', board.startCommit, tip]).stdout;
  for (const p of secretLines(patch)) bad.push({ path: p, why: 'added lines look like a credential' });
  if (bad.length) fail('POLICY', 'the patch contains files the factory must not apply', bad);
  if (!files.length) fail('EMPTY', 'the factory branch has no changes');

  const patchFile = path.join(dir, 'changes.patch');
  writeFileAtomic(patchFile, patch);
  const indexBefore = indexFingerprint(repo);
  const check = git(repo, ['apply', '--check', patchFile], { allowFail: true });
  if (check.code !== 0) fail('CONFLICT', 'the patch does not apply cleanly to your working tree', check.stderr.trim().split('\n'));

  // The only write to the human's checkout: working tree, never the index.
  const applied = git(repo, ['apply', patchFile], { allowFail: true });
  if (applied.code !== 0) throw new FactoryError('APPLY', 'git apply failed after a clean --check; inspect `git status`', applied.stderr.trim().split('\n'));
  const after = { index: indexFingerprint(repo), head: headCommit(repo), ops: pendingOperations(repo) };
  const verified = after.index === indexBefore && after.head === head && after.ops.length === 0;

  // Keep the final version of every changed file, so the artifact viewer
  // still works after the branch is deleted.
  const snapshots = [];
  for (const f of files) {
    if (f.change === 'D' || isSecretPath(f.path)) continue;
    const blob = showBlob(repo, tip, f.path);
    if (!blob || blob.length > ctx.config.files.maxBytes) continue;
    const rel = `artifacts/final/${f.path}`;
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileAtomic(path.join(dir, rel), blob);
    snapshots.push({ path: f.path, snapshot: rel });
  }

  let worktreeRemoved = false;
  let worktreeNote = null;
  if (existsSync(wt)) {
    for (const d of ctx.config.worktree.links) {
      const p = path.join(wt, d);
      try {
        if (lstatSync(p).isSymbolicLink()) unlinkSync(p);
      } catch {}
    }
    const rm = git(repo, ['worktree', 'remove', wt], { allowFail: true });
    worktreeRemoved = rm.code === 0;
    if (!worktreeRemoved) worktreeNote = rm.stderr.trim();
  }

  const stat = git(repo, ['diff', '--stat', board.startCommit, tip]).stdout.trimEnd();
  const appr = board.approval;
  const md = [
    `# Merge back — ${board.feature?.title ?? board.runId}`,
    '',
    `**Start point:** \`${board.branch}\` @ \`${board.startCommit}\``,
    `**Applied from:** \`${board.factoryBranch}\` @ \`${tip.slice(0, 7)}\` (${board.rounds.length} round${board.rounds.length === 1 ? '' : 's'}: ${board.rounds.map((r) => r.label.toLowerCase()).join(', ')})`,
    `**Approval:** ${appr.decision} by ${appr.by}${appr.reason ? ` — ${appr.reason}` : ''}`,
    '',
    '## Diff statistics',
    '```',
    stat,
    '```',
    '',
    '## How it landed',
    `- Applied with \`git apply\` to \`${board.branch}\`: the changes are **uncommitted and unstaged**. Nothing was committed and nothing was pushed.`,
    verified ? '- Your index is unchanged (checked before and after), HEAD is unchanged, and no merge state is left behind.' : `- **Check needed:** index unchanged: ${after.index === indexBefore}, HEAD unchanged: ${after.head === head}, pending operations: ${after.ops.join(', ') || 'none'}.`,
    worktreeRemoved ? '- The worktree was removed. The branch is kept for inspection.' : `- The worktree was not removed${worktreeNote ? ` (${worktreeNote})` : ''}.`,
    '',
    notes.trim(),
    '',
    '## Cleanup',
    'Once your work is committed, the factory branch can be deleted:',
    '```sh',
    `git branch -D ${board.factoryBranch}`,
    '```',
    '',
  ];
  writeFileAtomic(path.join(dir, 'merge.md'), md.join('\n'));

  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    for (const s of snapshots) {
      const a = b.artifacts.find((x) => x.kind === 'git-file' && x.path === s.path);
      if (a) a.snapshot = s.snapshot;
    }
    setStage(b, 'merge', 'DONE');
    b.status = 'MERGED';
    b.endedAt = nowIso();
    for (const a of Object.values(b.agents)) if (a.status === 'RUNNING') a.status = 'IDLE';
    logEvent(b, `Merged back into ${b.branch} as unstaged changes (${files.length} files)${verified ? '' : ' — post-apply check needs attention'}`);
    sync(ctx, b);
    return { files: files.length, verified, worktreeRemoved, mergeFile: path.join(dir, 'merge.md'), patch: patchFile };
  });
}

export function stopRun(ctx, { reason = 'abandoned by the human' } = {}) {
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    if (!b.runId || ['IDLE', 'MERGED', 'STOPPED'].includes(b.status)) throw new FactoryError('STATE', `no active run (status ${b.status})`);
    b.status = 'STOPPED';
    b.endedAt = nowIso();
    for (const a of Object.values(b.agents)) if (a.status === 'RUNNING') a.status = 'IDLE';
    logEvent(b, `Run stopped: ${reason}`);
    return { runId: b.runId, cleanup: [`git worktree remove --force ${b.worktree}`, `git branch -D ${b.factoryBranch}`] };
  });
}

export function addLog(ctx, text) {
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    logEvent(b, text);
    sync(ctx, b);
    return { ok: true };
  });
}

export function syncArtifacts(ctx) {
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    sync(ctx, b);
    return { artifacts: b.artifacts.length };
  });
}

// `fac approve-check`: the deterministic approval of the fast and standard
// profiles. Re-evaluates the risk on the committed change, then approves
// only when every piece of evidence is bound to the tip commit.
export function approveCheck(ctx) {
  const { board } = readBoard(factoryPaths(ctx.factoryDir).board, ctx.config);
  requireStatus(board, ['RUNNING'], 'the approval check');
  const p0 = requirePolicy(board);
  if (p0.legacy) throw new FactoryError('STATE', 'version-2 runs are approved by the approver agent');
  if (p0.roles.approve !== 'checks') throw new FactoryError('STATE', `the ${p0.profile} profile is approved by the ${p0.roles.approve} agent`);
  if (!refExists(ctx.repoDir, board.factoryBranch)) throw new FactoryError('NO_BRANCH', `branch ${board.factoryBranch} is gone`);
  const tip = gitOut(ctx.repoDir, ['rev-parse', `refs/heads/${board.factoryBranch}`]);
  const assessment = assessChange(ctx, board, tip);
  const facts = prepareWiden(ctx, board, { c: assessment.c, minimum: assessment.minimum, reasons: assessment.reasons, trigger: 'approval' });
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    const widened = widen(ctx, b, { c: assessment.c, minimum: assessment.minimum, reasons: assessment.reasons, trigger: 'approval', facts });
    if (widened) {
      setStage(b, 'approve', 'PENDING');
      sync(ctx, b);
      return { ok: false, outcome: 'UPGRADED', escalated: widened, next: nextStep(ctx, b) };
    }
    const gate = evidenceGate(ctx, b, { tip });
    const dir = runDir(ctx, b);
    const p = b.policy;
    const md = [
      `# Evidence check — ${b.feature?.title ?? b.runId}`,
      '',
      `Decision: ${gate.ok ? 'APPROVE' : 'MISSING EVIDENCE'}`,
      `**Commit:** \`${tip}\` · **profile:** ${p.profile} (policy v${p.version})`,
      '',
      '## Reviews',
      ...REVIEW_AREAS.map((a) => {
        const r = b.reviews.at(-1)?.results[a];
        return `- ${a}: ${r ? `${r.status}${r.carried ? ` (carried from pass ${r.carried.pass})` : ''}${r.reason ? ` — ${r.reason}` : ''}` : 'not in the last pass'}`;
      }),
      '',
      '## Checks',
      ...p.checks.commands.map((c) => {
        const r = [...b.checks].reverse().find((x) => x.id === c.id && x.command === c.command);
        return `- ${c.id} \`${c.command}\`: ${r ? `${r.refused ? 'refused' : r.timedOut ? 'timed out' : `exit ${r.exitCode}`} at \`${r.commit.slice(0, 7)}\`${r.log ? ` (\`${r.log}\`)` : ''}` : 'no result'}`;
      }),
      '',
      '## Acceptance criteria',
      ...(p.acceptance.length ? p.acceptance.map((a) => `- ${a.id}: ${a.text}`) : ['- None recorded.']),
      '',
      '## Risk re-evaluation',
      `- The change still fits the ${p.profile} profile (${assessment.paths.length} file${assessment.paths.length === 1 ? '' : 's'}; high-risk areas: ${assessment.c.high.join(', ') || 'none'}).`,
      '',
      ...(gate.ok ? [] : ['## Missing evidence', ...gate.missing.map((m) => `- ${m}`), '']),
    ];
    writeFileAtomic(path.join(dir, 'approval-check.md'), md.join('\n'));
    sync(ctx, b);
    if (!gate.ok) {
      setStage(b, 'approve', 'BLOCKED');
      logEvent(b, `Evidence check: missing ${gate.missing.length} item${gate.missing.length === 1 ? '' : 's'}`);
      return { ok: false, outcome: 'MISSING_EVIDENCE', missing: gate.missing, report: path.join(dir, 'approval-check.md') };
    }
    b.approval = { decision: 'APPROVE', by: 'checks', reason: `every required review and check passed on ${tip.slice(0, 7)}`, artifactId: runFileId(b, 'approval-check.md'), at: nowIso(), commit: tip };
    setStage(b, 'approve', 'DONE');
    b.status = 'APPROVED';
    logEvent(b, `Approved by the evidence check on ${tip.slice(0, 7)}`);
    return { ok: true, outcome: 'APPROVED', commit: tip, report: path.join(dir, 'approval-check.md'), next: nextStep(ctx, b) };
  });
}

// `fac profile --to P --reason R`: an explicit upgrade. Never lowers.
export function upgradeProfile(ctx, { to, reason }) {
  if (!PROFILES.includes(to)) throw new FactoryError('USAGE', `--to must be one of ${PROFILES.join(', ')}`);
  if (!reason || reason === true) throw new FactoryError('USAGE', 'profile needs --reason');
  const { board } = readBoard(factoryPaths(ctx.factoryDir).board, ctx.config);
  requireStatus(board, ['RUNNING', 'WAITING_FOR_HUMAN', 'APPROVED'], 'changing the profile');
  const p = requirePolicy(board);
  if (p.legacy) throw new FactoryError('STATE', 'version-2 runs keep the workflow they started with');
  if (PROFILE_RANK[to] < PROFILE_RANK[p.profile]) throw new FactoryError('POLICY_DOWNGRADE', `a run's profile is never lowered (${p.profile} → ${to}); stop the run and start a new one instead`);
  if (to === p.profile) return { changed: false, profile: p.profile };
  const tip = board.rounds.at(-1)?.commit;
  const c = tip ? assessChange(ctx, board, tip).c : { ...p.classification, hits: p.classification.hits ?? [] };
  const facts = prepareWiden(ctx, board, { c, minimum: to, reasons: [reason], trigger: 'human' });
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    const w = widen(ctx, b, { c, minimum: to, reasons: [`requested: ${reason}`], trigger: 'human', facts });
    sync(ctx, b);
    return { changed: Boolean(w), ...(w ?? {}), next: nextStep(ctx, b) };
  });
}

// `fac dispatch <role>`: regenerate a role's run context and print what to
// pass to the Agent tool (also the way back after a restarted session).
export function dispatch(ctx, role) {
  if (!ctx.config.agents[role]) throw new FactoryError('USAGE', `unknown role ${role}`);
  return updateBoard(ctx.factoryDir, ctx.config, (b) => {
    const p = requirePolicy(b);
    if (p.legacy) throw new FactoryError('STATE', 'version-2 runs have no run context files; follow the legacy loop');
    if (!policyRoles(p).includes(role)) throw new FactoryError('POLICY_ROLE', `the run's ${p.profile} policy has no ${role} step`);
    const stage = ctx.config.agents[role].stage;
    const pass = b.reviews.at(-1);
    const tip = b.rounds.at(-1)?.commit;
    const extra = stage === 'review'
      ? { pass: pass?.pass ?? null, reason: p.reviewers.reasons?.[ctx.config.agents[role].area] ?? null, checkResults: tip ? latestChecks(b, tip) : [] }
      : role === p.roles.approve ? { checkResults: tip ? latestChecks(b, tip) : [] }
      : stage === 'build' && b.revision.pending === 'auto' && pass
        ? { reports: Object.entries(pass.results).filter(([, r]) => r.status === 'CHANGES').map(([a]) => path.join(runDir(ctx, b), `reviews/pass-${pass.pass}/${a}.md`)) }
        : {};
    const contexts = writeContexts(ctx, b, [role], { [role]: extra });
    sync(ctx, b);
    return spawnInfo(ctx, b, role, contexts[role]);
  });
}

