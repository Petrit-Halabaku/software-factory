// The real CLI end to end, with fake agents (this test writes their files)
// and a fake `claude` on PATH in a scratch profile. No model is called and
// nothing outside the scratch directory is read or written.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { g, makeRepo, REAL_FACTORY, report, write } from './helpers.mjs';

const FAC = path.join(REAL_FACTORY, 'bin', 'fac.mjs');

function cli(r) {
  const bin = path.join(r.root, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  const log = path.join(r.root, 'claude-calls.log');
  // A stand-in for the claude CLI: records each call, lists the plugins the
  // full profile needs (from a file the test writes), never does anything else.
  const plugins = path.join(r.root, 'plugins.json');
  writeFileSync(plugins, JSON.stringify(r.claude.installed));
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$*" >> "${log}"\ncase "$*" in\n  "plugin list --json") cat "${plugins}" ;;\n  "plugin marketplace list --json") echo "[]" ;;\n  *) echo "fake claude: refusing $*" >&2; exit 2 ;;\nesac\n`);
  chmodSync(path.join(bin, 'claude'), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: r.claude.profileDir, CLAUDE_CODE_SESSION_ID: 'orch-cli', FACTORY_REPO: '', FACTORY_DIR: '' };
  delete env.FACTORY_REPO;
  delete env.FACTORY_DIR;
  delete env.NODE_TEST_CONTEXT;
  const run = (...args) => {
    const p = spawnSync(process.execPath, [FAC, ...args], { cwd: r.repo, env, encoding: 'utf8', timeout: 120_000 });
    let json = null;
    try {
      json = JSON.parse(p.stdout);
    } catch {
      /* not JSON */
    }
    return { code: p.status, json, stdout: p.stdout, stderr: p.stderr };
  };
  const ok = (...args) => {
    const res = run(...args);
    assert.equal(res.code, 0, `fac ${args.join(' ')} failed: ${res.stdout}${res.stderr}`);
    return res.json;
  };
  return { run, ok, log };
}

const BRIEF = '## Acceptance criteria\n- AC1: sub(5, 3) returns 2\n\n## Scope\n- lib/sub.mjs\n- lib/sub.test.mjs\n\n## Checks\n- `node --test lib/sub.test.mjs`\n\n## Open questions\n- None\n';

test('fac CLI: a fast run with fake agents, from brief to unstaged merge-back, two sessions, no plugin calls', (t) => {
  const r = makeRepo({ defaultProfile: 'auto' });
  t.after(r.cleanup);
  const { run, ok, log } = cli(r);
  const head = g(r.repo, 'rev-parse', 'HEAD');
  const staged = g(r.repo, 'diff', '--cached', '--name-only');
  write(path.join(r.factoryDir, '.cache', 'request.txt'), 'Add a sub() helper in lib/sub.mjs with a test.');
  write(path.join(r.factoryDir, '.cache', 'brief.md'), BRIEF);

  const cls = ok('classify', '--request-file', 'factory/.cache/request.txt', '--brief-file', 'factory/.cache/brief.md');
  assert.equal(cls.profile, 'fast');
  assert.equal(existsSync(path.join(r.factoryDir, 'board.json')), false, 'classify changes nothing');
  const risky = ok('classify', '--request', 'Fix the login redirect', '--brief-file', 'factory/.cache/brief.md', '--profile', 'fast');
  assert.equal(risky.profile, 'full');

  const start = ok('start', '--title', 'Add sub', '--request-file', 'factory/.cache/request.txt', '--brief-file', 'factory/.cache/brief.md', '--model', 'claude-sonnet-5-5');
  assert.equal(start.profile, 'fast');
  const spawn = start.next.agents[0];
  assert.equal(spawn.subagent_type, 'factory:fast-builder');
  assert.ok(existsSync(spawn.context));

  // fake builder
  ok('agent-start', 'fast-builder', '--agent-id', 'afb1', '--task', 'initial build');
  write(path.join(start.worktreeAbs, 'lib/sub.mjs'), 'export const sub = (a, b) => a - b;\n');
  write(path.join(start.worktreeAbs, 'lib/sub.test.mjs'), 'import test from "node:test";\nimport assert from "node:assert";\nimport { sub } from "./sub.mjs";\ntest("sub", () => assert.equal(sub(5, 3), 2));\n');
  write(path.join(start.runDir, 'build.md'), '# Build\n\n## Acceptance criteria\n- AC1: lib/sub.test.mjs\n');
  ok('agent-done', 'fast-builder');
  const round = ok('commit-round');
  assert.equal(round.profile, 'fast');

  const denied = run('agent-start', 'security', '--agent-id', 'x');
  assert.equal(denied.code, 1);
  assert.equal(denied.json.code, 'POLICY_ROLE');

  const checks = ok('checks-run');
  assert.equal(checks.results[0].exitCode, 0);

  // fake reviewer
  const rs = ok('review-start');
  assert.deepEqual(rs.agents.map((a) => a.subagent_type), ['factory:lean-reviewer']);
  ok('agent-start', 'lean-reviewer', '--agent-id', 'alr1', '--pass', String(rs.pass));
  writeFileSync(rs.reports['lean-reviewer'], report('code', 'PASS'));
  ok('agent-done', 'lean-reviewer');
  assert.equal(ok('review-outcome').outcome, 'ALL_PASS');
  const third = run('agent-start', 'lean-reviewer', '--agent-id', 'alr2', '--pass', String(rs.pass));
  assert.equal(third.json.code, 'BUDGET');

  assert.equal(ok('approve-check').outcome, 'APPROVED');
  const st = ok('status');
  assert.equal(st.profile, 'fast');
  assert.deepEqual([st.policy.sessions.started, st.policy.sessions.planned, st.policy.sessions.helpers], [2, 2, 0]);
  assert.deepEqual(st.policy.reviews, ['code']);
  assert.equal(st.next.step, 'merge-back');

  write(path.join(r.factoryDir, '.cache', 'merge-notes.md'), '## Summary\nsub\n\n## Suggested commit message\n```\nAdd sub()\n```\n');
  ok('merge-back', '--notes-file', 'factory/.cache/merge-notes.md');

  // the human's branch: same HEAD, same index, their edits kept, ours unstaged
  assert.equal(g(r.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(g(r.repo, 'diff', '--cached', '--name-only'), staged);
  assert.match(readFileSync(path.join(r.repo, 'app/page.js'), 'utf8'), /human edit/);
  assert.ok(existsSync(path.join(r.repo, 'scratch-notes.txt')));
  assert.match(g(r.repo, 'status', '--porcelain'), /\?\? lib\/sub\.mjs/);
  // the factory's own commits stay on its run branch
  assert.ok(Number(g(r.repo, 'rev-list', '--count', `${head}..refs/heads/${start.factoryBranch}`)) >= 1);

  // the fast profile never asked the claude CLI anything
  assert.equal(existsSync(log), false, existsSync(log) ? readFileSync(log, 'utf8') : '');
});

test('fac CLI: plugins and capabilities read the fake profile only for profiles that need plugins; payload meets its targets', (t) => {
  const r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  const { run, ok, log } = cli(r);
  const fast = ok('plugins', '--profile', 'fast');
  assert.equal(fast.ok, true);
  assert.equal(existsSync(log), false);
  const full = run('plugins', '--profile', 'full');
  assert.deepEqual(full.json.required.map((p) => p.id).sort(), r.claude.installed.map((p) => p.id).sort());
  assert.match(readFileSync(log, 'utf8'), /plugin list --json/);
  const caps = ok('capabilities', '--profile', 'standard');
  assert.equal(caps.valid, true);
  assert.equal(caps.cache.hit, false);
  assert.equal(ok('capabilities', '--profile', 'standard').cache.hit, true, 'the second read comes from the cache');
  const pay = ok('payload', '--json');
  for (const [k, v] of Object.entries(pay.targets)) assert.equal(v.met, true, `${k}: ${v.actual}`);
  const help = run('help');
  assert.match(help.stdout, /--profile auto\|fast\|standard\|full/);
});
