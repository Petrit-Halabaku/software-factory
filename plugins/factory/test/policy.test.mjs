// Profile routing, escalation and the run brief: pure functions, no Git.

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.mjs';
import { assess, buildPolicy, checkCommandProblem, classify, parseBrief, parseExperiments, upgradePolicy } from '../lib/policy.mjs';
import { REAL_FACTORY } from './helpers.mjs';

const config = loadConfig(REAL_FACTORY);
const BRIEF = `## Acceptance criteria
- AC1: sub(5, 3) returns 2

## Scope
- lib/math.js
- lib/math.test.js

## Checks
- \`node --test lib/math.test.js\`

## Open questions
- None
`;
const brief = parseBrief(BRIEF);
const policy = (request, { b = brief, requested = 'auto', diffText = '', paths = b?.scope ?? [], cfg = config, allReviewers = false } = {}) =>
  buildPolicy(cfg, { requested, request, brief: b, paths, diffText, allReviewers, now: '2026-12-14T12:00:00Z' });
const diff = (file, ...lines) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;

test('a small change the brief fully describes runs fast: two sessions, no helpers, deterministic approval', () => {
  const p = policy('Add a sub() helper to lib/math.js with a test.');
  assert.equal(p.profile, 'fast');
  assert.deepEqual(p.roles, { spec: null, specReason: 'the fast profile builds from the run brief', build: 'fast-builder', approve: 'checks' });
  assert.deepEqual(p.reviewers.required, ['code']);
  assert.equal(p.reviewers.roleByArea.code, 'lean-reviewer');
  assert.equal(p.budget.initialSessions, 2);
  assert.equal(p.budget.helpers, 0);
  assert.equal(p.budget.maxRetries, 1);
  assert.equal(p.revisionMax, 1);
  assert.deepEqual(p.checks.commands.map((c) => c.command), ['node --test lib/math.test.js']);
  assert.deepEqual(Object.values(p.models).map((m) => m.model), ['sonnet', 'sonnet']);
  // every area not reviewed has a reason
  for (const a of ['security', 'ux', 'ui-design']) assert.match(p.reviewers.skipped[a], /\w/);
});

test('risk never comes from size: a large change to plain code stays fast, a one-line auth change is full', () => {
  const big = diff('lib/math.js', ...Array.from({ length: 800 }, (_, i) => `export const f${i} = (a) => a + ${i};`));
  assert.equal(policy('Add a sub() helper to lib/math.js with a test.', { diffText: big }).profile, 'fast');
  const tiny = diff('lib/math.js', 'if (!requireAuth(req)) return;');
  const p = policy('Add a sub() helper to lib/math.js with a test.', { diffText: tiny });
  assert.equal(p.profile, 'full');
  assert.match(p.reasons.join(' '), /high-risk area: auth/);
});

test('tiny changes to high-risk areas escalate to full, whatever was requested', () => {
  const cases = [
    ['Fix a typo in the login error message', ['app/login/page.tsx']],
    ['Rename one column', ['supabase/migrations/0042_rename.sql']],
    ['Tighten one policy', ['db/rls/projects.sql']],
    ['Adjust the Stripe webhook timeout', ['app/api/stripe/webhook.ts']],
    ['Add the editor role to one check', ['lib/permissions.ts']],
    ['Change the tenant filter in one query', ['lib/tenants/query.ts']],
    ['Bump the Node version in CI', ['.github/workflows/ci.yml']],
    ['Rename one key in the rotation helper', ['lib/secrets/rotate.ts']],
    ['Change the approval gate', ['plugins/factory/lib/workflow.mjs']],
  ];
  for (const [request, paths] of cases) {
    const b = parseBrief(BRIEF.replace('- lib/math.js\n- lib/math.test.js', paths.map((x) => `- ${x}`).join('\n')));
    const p = policy(request, { b, requested: 'fast' });
    assert.equal(p.profile, 'full', `${request} (${paths})`);
    assert.equal(p.escalated, true);
    assert.equal(p.requested, 'fast');
    assert.ok(p.reviewers.required.includes('security'), `${request}: security is required`);
  }
});

test('ambiguous or under-specified work is never silently cheapest', () => {
  assert.equal(policy('Maybe make the math helpers better somehow?').profile, 'standard');
  const noBrief = policy('Add a sub() helper', { b: null });
  assert.equal(noBrief.profile, 'standard');
  assert.equal(noBrief.roles.spec, 'planner', 'no brief: a planner fixes the criteria and checks');
  const open = policy('Add a sub() helper', { b: parseBrief(BRIEF.replace('- None', '- Should it accept strings?')) });
  assert.equal(open.profile, 'standard');
  assert.equal(open.roles.spec, 'planner');
  const noChecks = parseBrief(BRIEF.replace(/## Checks\n- `[^`]+`\n/, '## Checks\n'));
  assert.equal(noChecks.valid, false);
  assert.equal(policy('Add a sub() helper', { b: noChecks }).profile, 'standard');
  const complete = policy('Add a search endpoint to the API');
  assert.equal(complete.profile, 'standard');
  assert.equal(complete.roles.spec, null, 'a complete brief needs no planner');
  assert.match(complete.roles.specReason, /no planner is needed/);
});

test('standard adds only the specialist reviewers the change needs', () => {
  const api = policy('Add a search endpoint to the API');
  assert.deepEqual(api.reviewers.required.sort(), ['code', 'security']);
  assert.equal(api.reviewers.roleByArea.security, 'security');
  const ui = policy('Make the settings page layout responsive');
  assert.ok(ui.reviewers.required.includes('ux') && ui.reviewers.required.includes('ui-design'));
  assert.ok(!ui.reviewers.required.includes('security'));
  assert.match(ui.reviewers.skipped.security, /^not applicable/);
  const all = policy('Make the settings page layout responsive', { allReviewers: true });
  assert.deepEqual(all.reviewers.required.sort(), ['code', 'security', 'ui-design', 'ux']);
});

test('a requested profile is a floor; full always reviews code and security', () => {
  const p = policy('Add a sub() helper to lib/math.js with a test.', { requested: 'full' });
  assert.equal(p.profile, 'full');
  assert.equal(p.escalated, false);
  assert.deepEqual(p.reviewers.required.sort(), ['code', 'security']);
  assert.equal(p.roles.approve, 'approver');
  assert.equal(p.budget.helpers, 3);
});

test('the diff re-evaluates the risk; an upgrade keeps every check and reviewer', () => {
  const p = policy('Add a sub() helper to lib/math.js with a test.');
  const outside = assess(config, p, { request: 'x', paths: ['lib/math.js', 'lib/other.js'], diffText: diff('lib/other.js', 'export const y = 1;') });
  assert.equal(outside.minimum, 'standard');
  assert.match(outside.reasons.join(), /outside the brief's scope: lib\/other\.js/);
  const rls = assess(config, p, { request: 'x', paths: ['lib/math.js'], diffText: diff('lib/math.js', "await db.query('CREATE POLICY p ON t USING (auth.uid() = owner)')") });
  assert.equal(rls.minimum, 'full');
  const up = upgradePolicy(config, p, { to: 'full', c: rls.c, trigger: 'diff', reasons: rls.reasons });
  assert.equal(up.changed, true);
  assert.equal(up.policy.profile, 'full');
  assert.deepEqual(up.policy.checks.commands.map((c) => c.command), p.checks.commands.map((c) => c.command));
  for (const a of p.reviewers.required) assert.ok(up.policy.reviewers.required.includes(a));
  assert.ok(up.policy.reviewers.required.includes('security'));
  assert.equal(up.policy.history.at(-1).trigger, 'diff');
  assert.equal(up.policy.roles.spec, null, 'after the build, the spec step is not reopened');
  assert.throws(() => upgradePolicy(config, up.policy, { to: 'fast', c: rls.c, trigger: 'x', reasons: [] }), { code: 'POLICY_DOWNGRADE' });
});

test('documentation diffs do not trip content rules; repository high-risk paths add to the plugin\'s', () => {
  const c = classify({ request: 'Document the helpers', paths: ['docs/math.md'], diffText: diff('docs/math.md', 'Call requireAuth(req) first. CREATE POLICY …') });
  assert.deepEqual(c.high, []);
  const cfg = { ...config, policy: { ...config.policy, highRiskPaths: ['^lib/money/'] } };
  const b = parseBrief(BRIEF.replace('- lib/math.js', '- lib/money/round.js'));
  assert.equal(policy('Round to cents', { b, cfg }).profile, 'full');
  assert.equal(policy('Round to cents', { b }).profile, 'fast');
});

test('check commands that write Git, install, publish, deploy or use the network are refused', () => {
  for (const bad of ['git commit -am x', 'npm install left-pad', 'curl https://example.com', 'vercel deploy --prod', 'npm publish', 'git push', 'pnpm add x']) {
    assert.ok(checkCommandProblem(bad), bad);
  }
  for (const ok of ['node --test lib/math.test.js', 'npm test', 'npx eslint lib', 'pytest tests/test_math.py']) assert.equal(checkCommandProblem(ok), null, ok);
});

test('the brief parser and the experiment log', () => {
  assert.deepEqual(brief.acceptance.map((a) => a.id), ['AC1']);
  assert.deepEqual(brief.scope, ['lib/math.js', 'lib/math.test.js']);
  assert.deepEqual(brief.openQuestions, []);
  assert.equal(parseBrief('').valid, false);
  const good = parseExperiments('trial\tmetric\tstatus\tdescription\n0\t10\tbaseline\tstart\n1\t9\tkeep\tcache\n2\t\tcrash\toops\n', 5);
  assert.equal(good.valid, true);
  assert.equal(good.counted, 2);
  assert.match(parseExperiments('trial\tmetric\tstatus\tdescription\n1\t9\tkeep\tx\n', 5).errors.join(), /no baseline/);
  assert.match(parseExperiments('trial\tmetric\tstatus\tdescription\n0\t1\tbaseline\tb\n1\t1\tkeep\ta\n2\t1\tkeep\tb\n', 1).errors.join(), /exceed the budget/);
});
