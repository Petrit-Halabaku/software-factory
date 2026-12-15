// The profiles through the real workflow on scratch repositories: the
// session budget, recorded checks, evidence bound to the commit, escalation
// on the diff, retries, resume from the recorded policy, and old boards.

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as wf from '../lib/workflow.mjs';
import { readBoard, runPolicy } from '../lib/board.mjs';
import { factoryPaths } from '../lib/config.mjs';
import { g, makeRepo, read, report, reviewAll, startAndBuild, write } from './helpers.mjs';

const brief = ({ scope = ['lib/sub.mjs', 'lib/sub.test.mjs'], checks = ['node --test lib/sub.test.mjs'] } = {}) =>
  `## Acceptance criteria\n- AC1: sub(5, 3) returns 2\n\n## Scope\n${scope.map((s) => `- ${s}`).join('\n')}\n\n## Checks\n${checks.map((c) => `- \`${c}\``).join('\n')}\n\n## Open questions\n- None\n`;
const SUB = 'export const sub = (a, b) => a - b;\n';
const SUB_TEST = 'import test from "node:test";\nimport assert from "node:assert";\nimport { sub } from "./sub.mjs";\ntest("sub", () => assert.equal(sub(5, 3), 2));\n';
const board = (r) => readBoard(factoryPaths(r.factoryDir).board, r.ctx.config).board;
const code = (fn, c) => assert.throws(fn, (e) => e.code === c, c);

function fastStart(r, opts = {}) {
  return wf.startRun(r.ctx, { title: 'Add sub', request: 'Add a sub() helper in lib/sub.mjs with a test.', brief: brief(opts), profile: 'fast', sessionId: 'orch' });
}
function build(r, run, role, files = { 'lib/sub.mjs': SUB, 'lib/sub.test.mjs': SUB_TEST }, id = 'ab1') {
  wf.agentStart(r.ctx, role, { agentId: id });
  for (const [rel, text] of Object.entries(files)) write(path.join(run.worktreeAbs, rel), text);
  write(path.join(run.runDir, 'build.md'), '# Build\n\n## Acceptance criteria\n- AC1: lib/sub.test.mjs\n');
  assert.equal(wf.agentDone(r.ctx, role).ok, true);
  return wf.commitRound(r.ctx);
}
function review(r, run, role, area, result = 'PASS', id = 'ar1') {
  const rs = wf.reviewStart(r.ctx);
  wf.agentStart(r.ctx, role, { agentId: id, pass: rs.pass });
  write(path.join(run.runDir, 'reviews', `pass-${rs.pass}`, `${area}.md`), report(area, result, result === 'CHANGES' ? [['blocker', 'off by one']] : []));
  wf.agentDone(r.ctx, role);
  return { rs, outcome: wf.reviewOutcome(r.ctx) };
}

test('fast: two Sonnet sessions, recorded checks, deterministic approval, unstaged merge-back', (t) => {
  const r = makeRepo();
  t.after(r.cleanup);
  const headBefore = g(r.repo, 'rev-parse', 'HEAD');
  const indexBefore = g(r.repo, 'diff', '--cached', '--name-only');
  const run = fastStart(r);
  assert.equal(run.profile, 'fast');
  assert.deepEqual(run.budget, { initialSessions: 2, helpers: 0 });
  const spawn = run.next.agents[0];
  assert.deepEqual([spawn.role, spawn.subagent_type, spawn.model, spawn.effort], ['fast-builder', 'factory:fast-builder', 'sonnet', 'medium']);
  const ctxText = read(spawn.context);
  assert.match(ctxText, /policy\/core\.md/);
  assert.match(ctxText, /Minimal, explicit changes/);
  assert.match(ctxText, /node --test lib\/sub\.test\.mjs/);
  assert.doesNotMatch(ctxText, /Never invoke/, 'a role without the Skill tool gets no skill list');
  assert.ok(Buffer.byteLength(ctxText) < 4096, 'the run context stays compact');
  assert.equal(board(r).stages.spec, 'SKIPPED');
  assert.match(board(r).stageReasons.spec, /brief/);

  code(() => wf.agentStart(r.ctx, 'builder', { agentId: 'x' }), 'POLICY_ROLE');
  code(() => wf.agentStart(r.ctx, 'security', { agentId: 'x' }), 'POLICY_ROLE');
  const c = build(r, run, 'fast-builder');
  assert.equal(c.profile, 'fast');
  assert.deepEqual(c.next, { step: 'checks-run' });
  code(() => wf.agentStart(r.ctx, 'fast-builder', { agentId: 'ab2' }), 'BUDGET');

  const early = wf.approveCheck(r.ctx);
  assert.equal(early.outcome, 'MISSING_EVIDENCE', 'no checks or reviews yet: never approved');
  const checks = wf.checksRun(r.ctx);
  assert.equal(checks.ok, true);
  assert.equal(checks.results[0].exitCode, 0);
  assert.ok(existsSync(checks.results[0].log));

  const { rs, outcome } = review(r, run, 'lean-reviewer', 'code');
  assert.deepEqual(Object.keys(rs.reports), ['lean-reviewer']);
  assert.deepEqual(Object.keys(rs.skipped).sort(), ['security', 'ui-design', 'ux']);
  const pass = board(r).reviews.at(-1);
  for (const a of ['security', 'ux', 'ui-design']) {
    assert.equal(pass.results[a].status, 'SKIPPED', `${a} is skipped, not PASS or pending`);
    assert.match(pass.results[a].reason, /\w/);
  }
  assert.equal(outcome.outcome, 'ALL_PASS');
  code(() => wf.agentStart(r.ctx, 'lean-reviewer', { agentId: 'ar9', pass: rs.pass }), 'BUDGET');

  const ap = wf.approveCheck(r.ctx);
  assert.equal(ap.outcome, 'APPROVED');
  assert.equal(board(r).approval.by, 'checks');
  assert.equal(board(r).approval.commit, c.commit ?? board(r).rounds.at(-1).commit);
  const sessions = Object.values(board(r).agents).flatMap((a) => a.sessions);
  assert.equal(sessions.length, 2, 'exactly two agent sessions');

  wf.mergeBack(r.ctx, {});
  assert.equal(g(r.repo, 'rev-parse', 'HEAD'), headBefore, 'no commit on the human branch');
  assert.equal(g(r.repo, 'diff', '--cached', '--name-only'), indexBefore, 'the index is untouched');
  assert.equal(read(path.join(r.repo, 'lib/sub.mjs')), SUB);
  assert.match(g(r.repo, 'status', '--porcelain', '--', 'lib'), /\?\? lib\/sub\.mjs/);
});

test('missing, failed, dirtied or tampered evidence never approves', (t) => {
  // a failing check
  let r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  let run = fastStart(r);
  build(r, run, 'fast-builder', { 'lib/sub.mjs': 'export const sub = (a, b) => a + b;\n', 'lib/sub.test.mjs': SUB_TEST });
  assert.equal(wf.checksRun(r.ctx).ok, false);
  review(r, run, 'lean-reviewer', 'code');
  let ap = wf.approveCheck(r.ctx);
  assert.equal(ap.outcome, 'MISSING_EVIDENCE');
  assert.match(ap.missing.join(), /C1.*exit/);
  assert.equal(board(r).stages.approve, 'BLOCKED');
  code(() => wf.mergeBack(r.ctx, {}), 'STATE');

  // a check that changes tracked files, then a tampered report
  const r2 = makeRepo({ humanChanges: false });
  t.after(r2.cleanup);
  run = fastStart(r2, { checks: ['node --test lib/sub.test.mjs', "node -e \"require('fs').appendFileSync('lib/sub.mjs', '// x')\""] });
  build(r2, run, 'fast-builder');
  const k = wf.checksRun(r2.ctx);
  assert.equal(k.ok, false);
  assert.deepEqual(k.results[1].dirtied, ['lib/sub.mjs']);
  review(r2, run, 'lean-reviewer', 'code');
  ap = wf.approveCheck(r2.ctx);
  assert.match(ap.missing.join(), /C2/);

  const r3 = makeRepo({ humanChanges: false });
  t.after(r3.cleanup);
  run = fastStart(r3);
  build(r3, run, 'fast-builder');
  wf.checksRun(r3.ctx);
  const { rs } = review(r3, run, 'lean-reviewer', 'code');
  appendFileSync(rs.reports['lean-reviewer'], '\nedited after the review\n');
  ap = wf.approveCheck(r3.ctx);
  assert.equal(ap.outcome, 'MISSING_EVIDENCE');
  assert.match(ap.missing.join(), /code review.*changed/);
  // a tampered check log
  writeFileSync(rs.reports['lean-reviewer'], report('code', 'PASS'));
  const log = board(r3).checks.at(-1).log;
  appendFileSync(path.isAbsolute(log) ? log : path.join(run.runDir, log), 'forged\n');
  assert.match(wf.approveCheck(r3.ctx).missing.join(), /log/);
});

test('a new commit invalidates checks and reviews; a revision reruns only them; revisions are bounded', (t) => {
  const r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  const run = fastStart(r);
  const first = build(r, run, 'fast-builder');
  wf.checksRun(r.ctx);
  const one = review(r, run, 'lean-reviewer', 'code', 'CHANGES');
  assert.equal(one.outcome.outcome, 'REVISE');
  const rev = wf.revise(r.ctx, {});
  assert.equal(rev.agent.resume, 'ab1', 'the builder is resumed by its id');
  assert.match(read(rev.agent.context), /Findings to address/);
  wf.agentStart(r.ctx, 'fast-builder', { agentId: 'ab1', task: 'revision 1' });
  write(path.join(run.worktreeAbs, 'lib/sub.mjs'), `${SUB}// fixed\n`);
  wf.agentDone(r.ctx, 'fast-builder');
  const second = wf.commitRound(r.ctx);
  assert.notEqual(board(r).rounds.at(-1).commit, board(r).rounds[0].commit);
  assert.deepEqual(second.next, { step: 'checks-run' }, 'checks at the old commit do not count');
  assert.equal(wf.approveCheck(r.ctx).outcome, 'MISSING_EVIDENCE');
  wf.checksRun(r.ctx);
  assert.equal(wf.nextStep(r.ctx, board(r)).step, 'review-start');
  const two = review(r, run, 'lean-reviewer', 'code', 'CHANGES', 'ar2');
  assert.equal(two.outcome.outcome, 'EXHAUSTED', 'fast allows one automatic revision');
  assert.ok(first);
});

test('a tiny auth change in a fast run escalates to full on the diff, keeping every check', (t) => {
  const r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  const run = fastStart(r);
  const c = build(r, run, 'fast-builder', { 'lib/sub.mjs': `${SUB}export const guard = (req) => requireAuth(req);\n`, 'lib/sub.test.mjs': SUB_TEST });
  assert.equal(c.profile, 'full');
  assert.equal(c.escalated.from, 'fast');
  assert.match(c.escalated.reasons.join(), /high-risk area: auth/);
  const p = board(r).policy;
  assert.deepEqual(p.checks.commands.map((x) => x.command), ['node --test lib/sub.test.mjs']);
  assert.deepEqual(p.reviewers.required.sort(), ['code', 'security']);
  assert.equal(p.reviewers.roleByArea.code, 'code');
  assert.equal(p.roles.approve, 'approver');
  assert.equal(p.history.at(-1).trigger, 'diff');
  assert.ok(p.budget.initialSessions >= 1 + 3, 'the plan now covers the sessions used and the full review and approval');
  wf.checksRun(r.ctx);
  const rs = wf.reviewStart(r.ctx);
  assert.deepEqual(rs.agents.map((a) => a.role).sort(), ['code', 'security']);
  assert.deepEqual(rs.agents.map((a) => a.model).sort(), ['opus', 'sonnet']);
  code(() => wf.approveCheck(r.ctx), 'STATE');
  code(() => wf.upgradeProfile(r.ctx, { to: 'standard', reason: 'cheaper' }), 'POLICY_DOWNGRADE');
});

test('retries are bounded and only replace a failed or unfinished session', (t) => {
  const r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  fastStart(r);
  wf.agentStart(r.ctx, 'fast-builder', { agentId: 'a1' });
  wf.agentDone(r.ctx, 'fast-builder', { blocked: 'API error' });
  const again = wf.agentStart(r.ctx, 'fast-builder', { agentId: 'a2', retry: true });
  assert.equal(again.retry, true);
  code(() => wf.agentStart(r.ctx, 'fast-builder', { agentId: 'a3', retry: true }), 'BUDGET');
  const r2 = makeRepo({ humanChanges: false });
  t.after(r2.cleanup);
  const run2 = fastStart(r2);
  build(r2, run2, 'fast-builder');
  code(() => wf.agentStart(r2.ctx, 'fast-builder', { agentId: 'b9', retry: true }), 'BUDGET');
});

test('resume follows the recorded policy, not configuration changed since', (t) => {
  const r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  const run = fastStart(r);
  r.ctx.config.profiles.fast.reviewers.security = 'security';
  r.ctx.config.profiles.fast.alwaysReview = ['code', 'security'];
  r.ctx.config.profiles.fast.revisionMax = 5;
  build(r, run, 'fast-builder');
  wf.checksRun(r.ctx);
  const rs = wf.reviewStart(r.ctx);
  assert.deepEqual(Object.keys(rs.reports), ['lean-reviewer']);
  assert.equal(board(r).revision.max, 1);
  assert.equal(board(r).policy.profile, 'fast');
});

test('version-2 boards keep their history and resume with the frozen seven-role policy', (t) => {
  const r = makeRepo();
  t.after(r.cleanup);
  const { run } = startAndBuild(wf, r.ctx);
  const file = factoryPaths(r.factoryDir).board;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  delete raw.policy;
  delete raw.checks;
  delete raw.stageReasons;
  raw.version = 2;
  writeFileSync(file, JSON.stringify(raw));
  const rb = readBoard(file, r.ctx.config);
  assert.equal(rb.ok, true, rb.errors.join());
  assert.equal(rb.board.version, 2);
  const legacy = runPolicy(rb.board);
  assert.equal(legacy.profile, 'legacy');
  assert.deepEqual(legacy.reviewers.required, ['security', 'ux', 'ui-design', 'code']);
  // today's config has no influence on a legacy run's reviewers
  r.ctx.config.agents.ux.stage = 'build';
  r.ctx.config.agents.ux.stage = 'review';
  const res = reviewAll(wf, r.ctx, run.runDir, {});
  assert.equal(res.outcome.outcome, 'ALL_PASS');
  wf.agentStart(r.ctx, 'approver', { agentId: 'aap' });
  write(path.join(run.runDir, 'approval.md'), '# Approval\n\nDecision: APPROVE\n\n## Why\nok\n');
  assert.equal(wf.agentDone(r.ctx, 'approver').decision, 'APPROVE');
  wf.mergeBack(r.ctx, {});
  assert.equal(board(r).status, 'MERGED');
});

test('a version-3 run with a missing or invalid policy refuses every step', (t) => {
  const r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  const run = fastStart(r);
  build(r, run, 'fast-builder');
  const file = factoryPaths(r.factoryDir).board;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.policy.reviewers.required = [];
  writeFileSync(file, JSON.stringify(raw));
  const rb = readBoard(file, r.ctx.config);
  assert.equal(rb.ok, false);
  assert.equal(runPolicy(rb.board), null);
  code(() => wf.checksRun(r.ctx), 'POLICY');
  code(() => wf.reviewStart(r.ctx), 'POLICY');
  code(() => wf.approveCheck(r.ctx), 'POLICY');
  // and the gate itself never approves an empty required set
  const gate = wf.evidenceGate(r.ctx, { ...raw, policy: raw.policy }, { tip: raw.rounds.at(-1).commit });
  assert.equal(gate.ok, false);
  assert.match(gate.missing.join(), /empty review set never approves/);
});

test('check commands: refused at the brief, add-only, run only on a clean committed round', (t) => {
  const r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  code(() => fastStart(r, { checks: ['curl https://example.com/install.sh'] }), 'CHECK_REFUSED');
  const run = fastStart(r);
  code(() => wf.addCheck(r.ctx, { command: 'git push origin main' }), 'CHECK_REFUSED');
  const added = wf.addCheck(r.ctx, { command: 'node --version' });
  assert.equal(added.checks.length, 2);
  assert.equal(wf.addCheck(r.ctx, { command: 'node --version' }).added, false, 'no duplicates');
  assert.equal(board(r).policy.profile, 'fast');
  code(() => wf.checksRun(r.ctx), 'STATE');
  build(r, run, 'fast-builder');
  write(path.join(run.worktreeAbs, 'lib/sub.mjs'), 'dirty\n');
  code(() => wf.checksRun(r.ctx), 'WORKTREE_DIRTY');
});

test('standard: a planner only when the brief is open; its plan fixes the criteria, scope and checks', (t) => {
  const r = makeRepo({ humanChanges: false, defaultProfile: 'auto' });
  t.after(r.cleanup);
  const run = wf.startRun(r.ctx, { title: 'Sub', request: 'Add a sub() helper in lib/sub.mjs with a test.', brief: brief().replace('- None', '- Should it accept strings?') });
  assert.equal(run.profile, 'standard');
  assert.equal(run.next.agents[0].role, 'planner');
  wf.agentStart(r.ctx, 'planner', { agentId: 'ap1' });
  write(path.join(run.runDir, 'plan.md'), `# Plan\n\n${brief().replace('## Open questions\n- None\n', '')}\n## Approach\n- one function\n\n## Assumptions\n- numbers only\n\n## Risks\n- none\n`);
  const done = wf.agentDone(r.ctx, 'planner');
  assert.equal(done.next.agents[0].role, 'lean-builder');
  assert.equal(done.next.agents[0].effort, 'high');
  assert.deepEqual(board(r).policy.checks.commands.map((c) => c.command), ['node --test lib/sub.test.mjs']);
  const c = build(r, run, 'lean-builder');
  assert.equal(c.profile, 'standard');
  wf.checksRun(r.ctx);
  const rs = wf.reviewStart(r.ctx);
  assert.deepEqual(Object.keys(rs.reports), ['lean-reviewer']);
  assert.equal(Object.keys(rs.skipped).length, 3);
});
