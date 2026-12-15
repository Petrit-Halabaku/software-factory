// The instruction payload budget: measured from the files, against the
// 0.3.0 baseline. A change that makes the fast path load more fails here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { formatPayload, payloadReport, sampleContext } from '../lib/payload.mjs';
import { REAL_FACTORY } from './helpers.mjs';

const config = loadConfig(REAL_FACTORY);
const r = payloadReport({ pluginDir: REAL_FACTORY, config });

test('fast meets the targets: at most two sessions, no upstream bodies, at least 60% less factory-owned payload', () => {
  for (const [k, v] of Object.entries(r.targets)) assert.equal(v.met, true, `${k}: ${v.actual} (target ${v.target})`);
  assert.equal(r.rows.fast.sessions + r.rows.fast.helpers, 2);
  assert.equal(r.rows.fast.upstream.count, 0);
  assert.ok(r.reductionVsLegacy.fast >= 0.6, String(r.reductionVsLegacy.fast));
  assert.match(r.estimator, /bytes ÷ 4/, 'the estimator is labelled');
});

test('every profile loads less than 0.3.0, and every session less than any 0.3.0 session', () => {
  for (const [k, v] of Object.entries(r.reductionVsLegacy)) assert.ok(v > 0, `${k}: ${v}`);
  const smallestLegacy = Math.min(...r.rows.legacy.perSession.map((s) => s.bytes));
  for (const row of ['fast', 'standard-min']) {
    for (const s of r.rows[row].perSession) assert.ok(s.bytes < smallestLegacy, `${row} ${s.role}: ${s.bytes} >= ${smallestLegacy}`);
  }
});

test('the baseline is the recorded 0.3.0 measurement, and upstream sizes are never guessed', () => {
  const fx = JSON.parse(readFileSync(path.join(REAL_FACTORY, 'bench', 'legacy-0.3.0.json'), 'utf8'));
  assert.equal(fx.commit.slice(0, 7), '657c15a');
  assert.equal(fx.files['rules.md'].bytes, 15120);
  assert.equal(fx.files['skills/factory/SKILL.md'].bytes, 17437);
  assert.equal(r.rows.legacy.upstream.measuredBytes, 0);
  assert.equal(r.rows.legacy.upstream.unmeasured.length, r.rows.legacy.upstream.count);
  assert.match(formatPayload(r), /sizes not measured: pass --skills-from/);
  assert.match(r.notMeasured, /host-managed catalog/);
});

test('a role context carries only what applies to it', () => {
  const roles = ['fast-builder', 'lean-reviewer'];
  const fb = sampleContext({ config, profile: 'fast', role: 'fast-builder', roles });
  assert.match(fb, /Minimal, explicit changes/);
  assert.doesNotMatch(fb, /Focused, evidence-backed code review/, 'the reviewer method is not the builder\'s');
  assert.doesNotMatch(fb, /pstack|Matt Pocock|autoresearch/);
  const lr = sampleContext({ config, profile: 'fast', role: 'lean-reviewer', roles });
  assert.match(lr, /Focused, evidence-backed code review/);
  assert.doesNotMatch(lr, /Minimal, explicit changes/);
  assert.match(lr, /C1 at `6621611`: exit 0/);
});
