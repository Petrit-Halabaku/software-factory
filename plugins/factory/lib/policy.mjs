// Run profiles and risk routing. A run's policy is decided once from the
// request, the brief and (later) the actual diff, stored in the board, and
// only ever upgraded: fast -> standard -> full. Resume reads the stored
// policy; plugin defaults that change later never alter a run in flight.
//
// Risk never comes from file or line counts. It comes from what the request
// says, which areas the brief's scope and the diff touch, and what the
// changed lines contain.

import { isSecretPath, SECRET_CONTENT } from './git.mjs';

export const POLICY_VERSION = 1;
export const PROFILES = ['fast', 'standard', 'full'];
export const PROFILE_RANK = { fast: 0, standard: 1, full: 2 };
export const REQUESTABLE = ['auto', ...PROFILES];
// The four review areas of every version-2 run, frozen here so that old
// boards never pick up reviewers from today's configuration.
export const LEGACY_AREAS = ['security', 'ux', 'ui-design', 'code'];
export const REVIEW_AREAS = ['security', 'ux', 'ui-design', 'code'];

const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

// High-risk areas: any hit means the full profile, whatever was requested.
export const HIGH_RISK = {
  auth: {
    paths: [/(^|\/)(auth|authn|authz|oauth|sso|login|logout|signin|signup|sessions?|passport|jwt)([/._-]|$)/i, /(^|\/)middleware\.[cm]?[jt]sx?$/i, /(^|[/._-])auth(entication|orization)?([/._-]|$)/i],
    content: [/\b(getServerSession|getSession|signIn|signOut|verifyJwt|jwt\.(sign|verify|decode)|bcrypt|argon2|passport\.|requireAuth|isAuthenticated|withAuth|currentUser|setCookie|httpOnly)\b/],
    request: [/\b(auth|authentication|authorization|authori[sz]e|log ?in|log ?out|sign[ -]?(in|up|out)|passwords?|sessions?|oauth|sso|jwt|access tokens?|refresh tokens?|api tokens?|2fa|mfa)\b/i],
  },
  tenancy: {
    paths: [/(^|\/|_|-)(tenants?|tenancy|organi[sz]ations?|orgs?|workspaces?)([/._-]|$)/i],
    content: [/\b(tenant_?id|tenantId|org_?id|orgId|organi[sz]ation_?id|organi[sz]ationId|workspace_?id|workspaceId)\b/],
    request: [/\b(tenant|tenancy|multi-?tenant|organi[sz]ation isolation|workspace isolation|cross-tenant)\b/i],
  },
  rls: {
    paths: [/(^|\/)(rls|policies)([/._-]|$)/i],
    content: [/\b(ROW LEVEL SECURITY|CREATE POLICY|ALTER POLICY|DROP POLICY|auth\.uid\(\)|SECURITY DEFINER|service_role)\b/i],
    request: [/\b(rls|row[- ]level security|access polic(y|ies)|security definer|service[_ ]role)\b/i],
  },
  payments: {
    paths: [/(^|\/|_|-)(billing|payments?|checkout|stripe|invoices?|subscriptions?|refunds?)([/._-]|$)/i],
    content: [/\b(stripe|paymentIntent|PaymentIntent|checkout\.sessions|createCharge|refunds?\.create|invoices?\.create)\b/i],
    request: [/\b(payments?|billing|checkout|stripe|invoices?|subscriptions?|refunds?|charges?|pricing plan)\b/i],
  },
  permissions: {
    paths: [/(^|\/|_|-)(permissions?|rbac|acl|roles?|guards?)([/._-]|$)/i],
    content: [/\b(hasPermission|checkPermission|requireRole|requirePermission|isAdmin|canAccess|authorize\(|role\s*===?\s*['"](admin|owner))/],
    request: [/\b(permissions?|rbac|acl|roles?|admin access|access control|privilege)\b/i],
  },
  migrations: {
    paths: [/(^|\/)(migrations?|migrate|alembic|flyway|liquibase)(\/|\.|$)/i, /(^|\/)schema\.prisma$/i, /\.sql$/i],
    content: [/\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|COLUMN|SCHEMA|TYPE|FUNCTION|TRIGGER|VIEW)\b/i, /\bADD\s+COLUMN\b/i],
    request: [/\b(migrations?|migrate the (db|database|schema)|schema change|alter table|drop (table|column)|database schema)\b/i],
  },
  secrets: {
    paths: [(p) => isSecretPath(p), /(^|\/|_|-)(secrets?|credentials?|vault|kms|keystore)([/._-]|$)/i],
    content: [...SECRET_CONTENT, /process\.env\.[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PRIVATE_KEY)/, /\b(api[_-]?key|client[_-]?secret|private[_-]?key)\s*[:=]/i],
    request: [/\b(secrets?|credentials?|api keys?|encryption keys?|key rotation|env(ironment)? var(iable)?s? for (keys|tokens|secrets))\b/i],
  },
  deployment: {
    paths: [
      /(^|\/)(Dockerfile|Containerfile|Procfile)$/, /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i, /(^|\/)\.github\/workflows\//, /(^|\/)\.gitlab-ci\.yml$/,
      /(^|\/)(vercel|netlify|fly|wrangler|render|app|serverless)\.(json|toml|ya?ml)$/i, /(^|\/)(k8s|kubernetes|helm|terraform|infra|deploy|deployment)\//i, /\.tf(vars)?$/i,
    ],
    content: [],
    request: [/\b(deploy(ment|ing)?|ci\/cd|ci pipeline|release pipeline|infrastructure|terraform|kubernetes|helm|docker(file)?|hosting config)\b/i],
  },
  'factory-safety': {
    paths: [
      /(^|\/)plugins\/factory\/(lib|bin|agents|skills|policy|methods)\//, /(^|\/)plugins\/factory\/(config\.json|capabilities\.json|rules\.md|dashboard\/server\.mjs)$/,
      /(^|\/)\.claude-plugin\//, /(^|\/)\.claude\//, /(^|\/)(CLAUDE|AGENTS)\.md$/, /(^|\/)\.git\//,
    ],
    content: [],
    request: [/\b(factory (safety|routing|policy|approval|merge)|approval (gate|logic)|risk (classif\w*|routing|polic\w*)|merge-back|agent definitions?|plugin manifest|claude\.md)\b/i],
  },
};

// Medium signals: at least the standard profile, and they decide which
// specialist reviewers apply.
export const MEDIUM = {
  ui: {
    paths: [/\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html?)$/i, /(^|\/)(components?|views|pages|styles|ui|layouts?)\//i, /(^|\/)app\/.*(page|layout)\.[cm]?[jt]sx?$/i],
    request: [/\b(ui|ux|layout|design|styl(e|es|ing)|css|buttons?|modals?|dialogs?|pages?|screens?|components?|responsive|mobile|accessib\w*|a11y|dark mode|themes?|animations?|icons?|forms?)\b/i],
  },
  api: {
    paths: [/(^|\/)(api|routes?|handlers?|controllers?|server|graphql|rpc|webhooks?|endpoints?)([/.]|$)/i],
    content: [/\b(req\.(body|query|params)|request\.(json|formData)\(\)|searchParams|formData|ctx\.request)\b/],
    request: [/\b(api|endpoints?|routes?|webhooks?|handlers?|graphql|rest)\b/i],
  },
  data: {
    paths: [/(^|\/)(db|database|models?|repositor(y|ies)|queries|dal)\//i],
    content: [/\b(prisma\.|knex\(|\.query\(|supabase\.from\(|db\.(select|insert|update|delete))/],
    request: [/\b(database|query|queries|orm|persist\w*|storage)\b/i],
  },
  dependency: {
    paths: [/(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile|composer\.json|build\.gradle)$/],
    request: [/\b(dependenc(y|ies)|upgrade \w+ to|add (a )?(package|library))\b/i],
  },
  broad: {
    paths: [],
    request: [/\b(refactor\w*|redesign\w*|rewrite|re-?architect\w*|architecture|overhaul|across the (code ?base|app)|everywhere|all (files|pages|components|endpoints)|performance|optimi[sz]\w*|new (module|service|feature))\b/i],
  },
};

const AMBIGUOUS = [/\?/, /\b(maybe|somehow|something like|not sure|figure out|investigate|explore|whatever|etc\.?)\b/i];

const test = (re, s) => (typeof re === 'function' ? re(s) : re.test(s));

// Lines a diff adds or removes, per file (removing an auth check is as risky
// as adding one).
export function changedLines(diffText) {
  const byFile = {};
  let file = null;
  for (const line of String(diffText ?? '').split('\n')) {
    if (line.startsWith('+++ ')) file = line.replace(/^\+\+\+ (b\/)?/, '');
    else if (line.startsWith('--- ')) continue;
    else if (file && /^[+-]/.test(line)) (byFile[file] ??= []).push(line.slice(1));
  }
  return byFile;
}

// Pure. { request, paths, diffText, extraHighRisk } -> { high, medium, ambiguous, hits }
export function classify({ request = '', paths = [], diffText = '', extraHighRisk = [] } = {}) {
  const hits = [];
  const high = new Set();
  const medium = new Set();
  const lines = changedLines(diffText);
  const scan = (table, into) => {
    for (const [area, rule] of Object.entries(table)) {
      for (const re of rule.request ?? []) if (request && test(re, request)) { into.add(area); hits.push({ area, via: 'request', match: String(request.match(re)?.[0] ?? '') }); break; }
      for (const p of paths) {
        if ((rule.paths ?? []).some((re) => test(re, p))) { into.add(area); hits.push({ area, via: 'path', match: p }); }
      }
      for (const [f, ls] of Object.entries(lines)) {
        if (DOC_FILE.test(f)) continue;
        const hit = ls.find((l) => (rule.content ?? []).some((re) => test(re, l)));
        if (hit !== undefined) { into.add(area); hits.push({ area, via: 'content', match: f }); }
      }
    }
  };
  scan(HIGH_RISK, high);
  for (const raw of extraHighRisk) {
    let re;
    try {
      re = new RegExp(raw);
    } catch {
      // Not a valid expression: match it as literal text rather than drop
      // a path the repository marked high-risk.
      re = new RegExp(String(raw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    }
    for (const p of paths) if (re.test(p)) { high.add('repository-protected'); hits.push({ area: 'repository-protected', via: 'path', match: p }); }
  }
  scan(MEDIUM, medium);
  const ambiguous = AMBIGUOUS.some((re) => re.test(request));
  return { high: [...high], medium: [...medium], ambiguous, hits };
}

// ---------------------------------------------------------------------------
// The run brief: what the orchestrator captures before a run starts.

const section = (text, name) => {
  const m = new RegExp(`^##\\s+${name}[^\\n]*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'im').exec(text);
  return m ? m[1] : null;
};
const bullets = (s) => String(s ?? '').split('\n').map((l) => /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(l)?.[1]?.trim()).filter(Boolean);
const NONE = /^(none\.?|n\/a|—|-)$/i;

export function parseBrief(text) {
  const t = String(text ?? '');
  const errors = [];
  const acceptance = [];
  for (const b of bullets(section(t, 'Acceptance criteria'))) {
    const m = /^\**(AC\d+)\**[:.)\s-]+(.*)$/i.exec(b);
    if (m) acceptance.push({ id: m[1].toUpperCase(), text: m[2].trim() });
  }
  const scope = bullets(section(t, 'Scope')).map((s) => s.replace(/^`|`$/g, '').trim()).filter((s) => !NONE.test(s));
  const checks = bullets(section(t, 'Checks')).map((s) => /`([^`]+)`/.exec(s)?.[1] ?? s).map((s) => s.trim()).filter((s) => s && !NONE.test(s));
  const openQuestions = bullets(section(t, 'Open questions')).filter((s) => !NONE.test(s));
  if (!t.trim()) errors.push('the brief is empty');
  if (!acceptance.length) errors.push('no acceptance criteria (## Acceptance criteria with AC1, AC2, ...)');
  if (!checks.length) errors.push('no checks (## Checks with at least one command)');
  return { acceptance, scope, checks, openQuestions, errors, valid: errors.length === 0 };
}

// `lib/`, `lib/**`, `src/*.ts`, `a/b.js`.
export function globToRegExp(glob) {
  const g = glob.replace(/^\.\//, '');
  if (g.endsWith('/')) return new RegExp(`^${escapeRe(g)}`);
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      re += '.*';
      i++;
      if (g[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += escapeRe(c);
  }
  return new RegExp(`^${re}$`);
}
const escapeRe = (s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
export const inScope = (file, scope) => scope.some((g) => globToRegExp(g).test(file));

// Commands the factory refuses to run as checks: Git writes, installs,
// publishing and network fetches.
const CHECK_DENY = [
  /\bgit\s+(add|commit|push|reset|checkout|switch|merge|rebase|stash|apply|worktree|branch|tag|rm|mv|restore|cherry-pick|clean|fetch|pull)\b/,
  /\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci|publish|update|upgrade|remove|uninstall)\b/,
  /\b(pip|pip3|uv|poetry|cargo|go|gem|bundle)\s+(install|add|get|publish|sync)\b/,
  /\b(curl|wget|ssh|scp|rsync)\b/, /\b(vercel|netlify|fly|wrangler|kubectl|helm|terraform|docker|gh)\b/, /\brm\s+-[a-z]*r[a-z]*f?\s+\//,
];
export const checkCommandProblem = (cmd) => (CHECK_DENY.some((re) => re.test(cmd)) ? `refused: "${cmd}" writes to Git, installs, publishes, deploys or uses the network` : null);

// ---------------------------------------------------------------------------
// Deciding the profile.

const maxProfile = (a, b) => (PROFILE_RANK[a] >= PROFILE_RANK[b] ? a : b);

// The least profile the facts allow, with the reasons.
export function minimumProfile(c, { brief = null, needs = [] } = {}) {
  const reasons = [];
  if (c.high.length) reasons.push({ to: 'full', why: `high-risk area: ${c.high.join(', ')}` });
  if (c.medium.length) reasons.push({ to: 'standard', why: `needs more than the fast path: ${c.medium.join(', ')}` });
  if (c.ambiguous) reasons.push({ to: 'standard', why: 'the request is open-ended or asks a question' });
  if (brief && !brief.valid) reasons.push({ to: 'standard', why: `the brief is incomplete: ${brief.errors.join('; ')}` });
  if (brief?.openQuestions?.length) reasons.push({ to: 'standard', why: `the brief has open questions: ${brief.openQuestions.join('; ')}` });
  if (!brief) reasons.push({ to: 'standard', why: 'no run brief, so there are no fixed acceptance criteria, scope or checks' });
  else if (!brief.scope.length) reasons.push({ to: 'standard', why: 'the brief names no scope' });
  for (const n of needs) reasons.push(n);
  const profile = reasons.reduce((p, r) => maxProfile(p, r.to), 'fast');
  return { profile, reasons };
}

export function resolveProfile(requested, minimum) {
  const req = REQUESTABLE.includes(requested) ? requested : 'auto';
  if (req === 'auto') return { profile: minimum.profile, requested: req, reasons: minimum.reasons.map((r) => r.why), escalated: false };
  const profile = maxProfile(req, minimum.profile);
  const raised = profile !== req;
  return {
    profile,
    requested: req,
    reasons: raised ? minimum.reasons.filter((r) => PROFILE_RANK[r.to] > PROFILE_RANK[req]).map((r) => r.why) : [`requested ${req}`],
    escalated: raised,
  };
}

// Which specialist review areas apply to these facts. `code` always does.
export function applicableAreas(c, profile) {
  const out = { code: 'every change gets an independent code review' };
  const sec = c.high.length ? `high-risk area: ${c.high.join(', ')}` : c.medium.includes('api') || c.medium.includes('data') ? `touches ${c.medium.filter((m) => m === 'api' || m === 'data').join(' and ')} code` : profile === 'full' ? 'the full profile always includes the security review' : null;
  if (sec) out.security = sec;
  if (c.medium.includes('ui')) {
    out.ux = 'user-facing change';
    out['ui-design'] = 'visual change';
  }
  return out;
}

export function upgradeTarget(policy, minimum) {
  return PROFILE_RANK[minimum] > PROFILE_RANK[policy.profile] ? minimum : null;
}

// ---------------------------------------------------------------------------
// The run policy: everything a run needs to decide later, fixed at start and
// stored in the board. Later steps only ever widen it (upgradePolicy).

const NOT_APPLICABLE = {
  security: 'no high-risk area, API or data-access change was detected in the request, the scope or the diff',
  ux: 'no user-facing change was detected in the request, the scope or the diff',
  'ui-design': 'no visual change was detected in the request, the scope or the diff',
};

export const isDocPath = (p) => DOC_FILE.test(p);

export function signalsFor(c, { paths = [], graph = false, experiment = false, revision = false } = {}) {
  return {
    ui: c.medium.includes('ui'),
    broad: c.medium.includes('broad'),
    // Unknown paths count as logic: the test-first method is offered.
    logic: !paths.length || paths.some((p) => !isDocPath(p)),
    graph,
    experiment,
    revision,
  };
}

function specRole(profile, prof, c, brief) {
  if (!prof.spec) return { role: null, reason: 'the fast profile builds from the run brief' };
  if (profile === 'full') return { role: prof.spec, reason: 'the full profile always writes a specification' };
  const why = [];
  if (!brief) why.push('there is no run brief');
  else {
    if (!brief.valid) why.push(`the brief is incomplete (${brief.errors.join('; ')})`);
    if (!brief.scope.length) why.push('the brief names no scope');
    if (brief.openQuestions.length) why.push('the brief has open questions');
  }
  if (c.medium.includes('broad')) why.push('the request is broad');
  if (c.ambiguous) why.push('the request is open-ended');
  return why.length ? { role: prof.spec, reason: why.join('; ') } : { role: null, reason: 'the brief fixes the acceptance criteria, scope and checks, so no planner is needed' };
}

// The concrete roles, reviewers, models, checks and budget of one profile
// for these facts. `prior` is the policy being widened, if any.
// A run keeps the definition of each profile it used (`definitions`), so
// re-materializing the same profile later (resume, new reviewers for the
// diff) never picks up configuration changed since. Only a raise to a new
// profile reads that profile from today's configuration, and records it.
export function materialize(config, profile, { c, brief = null, allReviewers = false, extraChecks = [], prior = null, afterBuild = false }) {
  const prof = prior?.definitions?.[profile] ?? config.profiles?.[profile];
  if (!prof) throw new Error(`unknown profile ${profile}`);
  const spec = afterBuild && prior ? { role: prior.roles.spec, reason: prior.roles.specReason ?? 'decided before the build' } : specRole(profile, prof, c, brief);
  const applicable = applicableAreas(c, profile);
  const required = new Set([...(prior?.reviewers.required ?? []), ...(prof.alwaysReview ?? [])]);
  const reasons = { ...(prior?.reviewers.reasons ?? {}) };
  for (const a of prof.alwaysReview ?? []) reasons[a] ??= applicable[a] ?? `the ${profile} profile always reviews ${a}`;
  for (const [a, why] of Object.entries(applicable)) {
    if (!prof.reviewers[a]) continue;
    if (!required.has(a)) reasons[a] = why;
    required.add(a);
  }
  if (allReviewers) for (const a of Object.keys(prof.reviewers)) {
    if (!required.has(a)) reasons[a] = 'all four reviewers were requested';
    required.add(a);
  }
  const ordered = REVIEW_AREAS.filter((a) => required.has(a));
  const roleByArea = {};
  for (const a of ordered) roleByArea[a] = prof.reviewers[a] ?? prior?.reviewers.roleByArea?.[a];
  const skipped = {};
  for (const a of REVIEW_AREAS) if (!required.has(a)) skipped[a] = applicable[a] && !prof.reviewers[a] ? `the ${profile} profile has no ${a} reviewer` : `not applicable: ${NOT_APPLICABLE[a]}`;
  const roles = { spec: spec.role, specReason: spec.reason, build: prof.build, approve: prof.approve };
  const all = [roles.spec, roles.build, ...Object.values(roleByArea), prof.approve === 'checks' ? null : prof.approve].filter(Boolean);
  const models = {};
  for (const r of all) models[r] = prof.models?.[r] ?? prior?.models?.[r] ?? { model: config.agents[r]?.model ?? null, effort: null };
  const commands = [];
  const add = (command, from) => {
    if (command && !commands.some((x) => x.command === command)) commands.push({ id: `C${commands.length + 1}`, command, from });
  };
  for (const x of prior?.checks.commands ?? []) add(x.command, x.from);
  for (const x of brief?.checks ?? []) add(x, 'brief');
  for (const x of extraChecks) add(x.command, x.from);
  const helpers = Object.entries(prof.helpers ?? {}).filter(([r]) => all.includes(r)).reduce((n, [, k]) => n + k, 0);
  const initialSessions = (roles.spec ? 1 : 0) + 1 + ordered.length + (prof.approve === 'checks' ? 0 : 1);
  return {
    definitions: { ...(prior?.definitions ?? {}), [profile]: prof },
    roles,
    reviewers: { required: ordered, roleByArea, reasons, skipped },
    models,
    checks: { commands, timeoutSec: config.checks?.timeoutSec ?? 600 },
    revisionMax: Math.max(prof.revisionMax ?? config.revisionMax, prior?.revisionMax ?? 0),
    budget: {
      initialSessions,
      helpers,
      maxRetries: Math.max(prof.maxRetries ?? 1, prior?.budget.maxRetries ?? 0),
      observedTokenWarning: config.policy?.observedTokenWarning ?? null,
      enforcement: 'fac agent-start refuses a session the plan does not include (a replacement after a failure needs --retry, at most maxRetries per role). Token use is observed afterwards from local session records; it is not capped.',
    },
  };
}

export function buildPolicy(config, { requested = 'auto', request = '', brief = null, paths = [], diffText = '', experiment = null, optIns = [], allReviewers = false, now = new Date().toISOString() }) {
  const c = classify({ request, paths, diffText, extraHighRisk: config.policy?.highRiskPaths ?? [] });
  const needs = [];
  if (experiment) needs.push({ to: 'standard', why: 'a measured experiment needs at least the standard profile' });
  if (optIns.includes('browser-qa')) needs.push({ to: 'standard', why: 'browser QA runs inside the UX review' });
  if (allReviewers) needs.push({ to: 'full', why: 'all four reviewers were requested' });
  const min = minimumProfile(c, { brief, needs });
  const r = resolveProfile(requested, min);
  const extraChecks = experiment ? [{ command: experiment.metric, from: 'experiment' }] : [];
  const m = materialize(config, r.profile, { c, brief, allReviewers, extraChecks });
  return {
    version: POLICY_VERSION,
    profile: r.profile,
    requested: r.requested,
    escalated: r.escalated,
    reasons: r.reasons,
    history: [{ at: now, from: null, to: r.profile, trigger: 'start', reasons: r.reasons }],
    classification: { high: c.high, medium: c.medium, ambiguous: c.ambiguous, hits: c.hits.slice(0, 20) },
    ...m,
    acceptance: brief?.acceptance ?? [],
    scope: brief?.scope ?? [],
    optIns,
    allReviewers,
    experiment,
    capabilities: [],
  };
}

// Widen a policy to `to` (or keep its profile and only add reviewers).
// Returns the new policy and whether anything changed.
export function upgradePolicy(config, policy, { to = policy.profile, c, trigger, reasons, brief = null, afterBuild = true, now = new Date().toISOString() }) {
  if (PROFILE_RANK[to] < PROFILE_RANK[policy.profile]) throw Object.assign(new Error(`a run's profile is never lowered (${policy.profile} -> ${to})`), { code: 'POLICY_DOWNGRADE' });
  const m = materialize(config, to, { c, brief, allReviewers: policy.allReviewers, prior: policy, afterBuild });
  const added = m.reviewers.required.filter((a) => !policy.reviewers.required.includes(a));
  const roleChanged = Object.keys(m.reviewers.roleByArea).some((a) => policy.reviewers.roleByArea[a] && policy.reviewers.roleByArea[a] !== m.reviewers.roleByArea[a]);
  const changed = to !== policy.profile || added.length > 0 || roleChanged;
  if (!changed) return { policy, changed: false, added: [] };
  const next = {
    ...policy,
    ...m,
    profile: to,
    escalated: policy.escalated || to !== policy.profile,
    history: [...policy.history, { at: now, from: policy.profile, to, trigger, reasons, addedReviews: added }],
    classification: { high: c.high, medium: c.medium, ambiguous: c.ambiguous, hits: c.hits.slice(0, 20) },
  };
  return { policy: next, changed: true, added };
}

// The least profile and the reviewers a diff needs, for a run in flight.
export function assess(config, policy, { request, paths, diffText }) {
  const c = classify({ request, paths, diffText, extraHighRisk: config.policy?.highRiskPaths ?? [] });
  const brief = { valid: true, errors: [], scope: policy.scope.length ? policy.scope : ['**'], openQuestions: [], acceptance: policy.acceptance, checks: [] };
  const min = minimumProfile({ ...c, ambiguous: false }, { brief });
  const outside = policy.scope.length ? paths.filter((p) => !inScope(p, policy.scope)) : [];
  if (policy.profile === 'fast' && outside.length) min.reasons.push({ to: 'standard', why: `changed files outside the brief's scope: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ', …' : ''}` });
  const profile = min.reasons.reduce((p, r) => (PROFILE_RANK[r.to] > PROFILE_RANK[p] ? r.to : p), 'fast');
  return { c, minimum: profile, reasons: min.reasons.filter((r) => PROFILE_RANK[r.to] > PROFILE_RANK[policy.profile]).map((r) => r.why), outside };
}

// experiments.tsv: header, then one row per trial (trial 0 is the baseline).
export function parseExperiments(text, maxTrials) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim());
  const errors = [];
  if (!lines.length || lines[0].split('\t').map((s) => s.trim()).join(',') !== 'trial,metric,status,description') errors.push('header must be: trial<TAB>metric<TAB>status<TAB>description');
  const rows = lines.slice(1).map((l) => l.split('\t'));
  const trials = [];
  for (const [i, r] of rows.entries()) {
    const [t, metric, status] = r.map((s) => s?.trim());
    if (!/^\d+$/.test(t ?? '')) errors.push(`row ${i + 2}: trial must be a number`);
    if (!['keep', 'discard', 'crash', 'baseline'].includes(status)) errors.push(`row ${i + 2}: status must be keep, discard, crash or baseline`);
    if (status !== 'crash' && !Number.isFinite(Number(metric))) errors.push(`row ${i + 2}: metric must be a number`);
    trials.push({ trial: Number(t), metric: metric === '' ? null : Number(metric), status });
  }
  const counted = trials.filter((t) => t.trial > 0).length;
  if (counted > maxTrials) errors.push(`${counted} trials exceed the budget of ${maxTrials}`);
  if (!trials.some((t) => t.trial === 0)) errors.push('no baseline (trial 0)');
  return { valid: errors.length === 0, errors, trials, counted };
}
