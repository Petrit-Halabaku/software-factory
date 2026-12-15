// The capability registry: provenance, one owner per capability, how each
// one loads (native or attributed adaptation), the install snapshot cache,
// and optional integrations staying off the dependency path.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { frontmatter, installSnapshot, loadRegistry, neverInvoke, optionalPlugins, requiredPlugins, resolveCapabilities, validateRegistry } from '../lib/capabilities.mjs';
import { profileRoles } from '../lib/plugins.mjs';
import * as wf from '../lib/workflow.mjs';
import { fakeClaude, makeRepo, read, REAL_FACTORY, write } from './helpers.mjs';

const config = loadConfig(REAL_FACTORY);
const { registry, sha } = loadRegistry(REAL_FACTORY);
const BRIEF = '## Acceptance criteria\n- AC1: works\n\n## Scope\n- lib/math.js\n\n## Checks\n- `node --version`\n\n## Open questions\n- None\n';

test('the registry is consistent with the agent files, and every source carries provenance', () => {
  assert.deepEqual(validateRegistry(registry, { config, pluginDir: REAL_FACTORY }), []);
  for (const id of ['gstack', 'pstack', 'mattpocock', 'karpathy-guidelines', 'autoresearch']) {
    const s = registry.sources[id];
    assert.ok(s, id);
    for (const k of ['repository', 'maintainer', 'license', 'host', 'installation']) assert.ok(s[k], `${id}.${k}`);
    assert.match(String(s.revision), /^[0-9a-f]{12}$/, `${id} is pinned to a revision`);
  }
  assert.match(registry.sources['karpathy-guidelines'].maintainer, /community-maintained.*not written or maintained by Andrej Karpathy/);
  // one owner per capability id
  const ids = registry.capabilities.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  // every source in the brief has at least one capability it owns
  for (const src of ['gstack', 'pstack', 'mattpocock', 'karpathy-guidelines', 'autoresearch']) assert.ok(registry.capabilities.some((c) => c.source === src), src);
  // shipping and loop commands are never invoked
  const never = neverInvoke(registry).join(' ');
  for (const s of ['ship', 'land-and-deploy', 'to-tickets', 'brainstorming', 'subagent-driven-development']) assert.match(never, new RegExp(s));
});

test('adaptations name their source and revision, and are short', () => {
  for (const f of readdirSync(path.join(REAL_FACTORY, 'methods'))) {
    const text = read(path.join(REAL_FACTORY, 'methods', f));
    const head = text.split('\n')[0];
    assert.match(head, /^<!-- (Adapted from|An interpretation of) /, f);
    // a source pinned to a revision is cited with it
    const cap = registry.capabilities.find((c) => c.adaptation === `methods/${f}`);
    assert.ok(cap, `${f} belongs to a capability`);
    const rev = registry.sources[cap.source]?.revision;
    if (rev) assert.ok(head.includes(`@${rev}`), `${f} cites ${cap.source}@${rev}`);
    assert.ok(Buffer.byteLength(text) < 1500, `${f} stays a summary`);
  }
});

test('fast roles cannot fan out and preload nothing', () => {
  for (const role of profileRoles(config, 'fast')) {
    const fm = frontmatter(read(path.join(REAL_FACTORY, 'agents', `${role}.md`)));
    const tools = String(fm.tools);
    assert.doesNotMatch(tools, /\bAgent\b/, role);
    assert.doesNotMatch(tools, /\bSkill\b/, role);
    assert.equal(fm.skills, undefined, `${role} preloads nothing`);
  }
  assert.deepEqual(requiredPlugins(registry, 'fast', profileRoles(config, 'fast')), []);
  const fast = resolveCapabilities(registry, { profile: 'fast', roles: [...profileRoles(config, 'fast'), 'orchestrator'], signals: { logic: true }, snapshot: null });
  assert.ok(fast.length > 0);
  assert.deepEqual([...new Set(fast.map((c) => c.mode))], ['adaptation']);
});

test('native when installed and allowed; the adaptation when missing, forked or user-invocable only', () => {
  const plugins = (over = {}) => ({
    'pstack@cursor-plugins': { enabled: true }, 'mattpocock-skills@claude-plugins-official': { enabled: true }, 'feature-dev@claude-plugins-official': { enabled: true }, ...over,
  });
  const snap = (skills, over) => ({ plugins: plugins(over), skills });
  const pick = (res, id, role) => res.find((c) => c.id === id && c.role === role);
  const roles = [...profileRoles(config, 'standard'), 'orchestrator'];
  const signals = { logic: true, broad: true, ui: false };
  // pstack skills cannot be invoked by the model: the role reads SKILL.md
  let r = resolveCapabilities(registry, { profile: 'standard', roles, signals, snapshot: snap({ 'pstack:architect': { path: '/p/architect/SKILL.md', modelInvocable: false, fork: false }, 'mattpocock-skills:tdd': { path: '/m/tdd/SKILL.md', modelInvocable: true, fork: false } }) });
  assert.equal(pick(r, 'architecture', 'planner').mode, 'read');
  assert.equal(pick(r, 'architecture', 'planner').ref, '/p/architect/SKILL.md');
  assert.equal(pick(r, 'test-first', 'lean-builder').mode, 'skill');
  assert.equal(pick(r, 'root-cause-debugging', 'lean-builder').condition, 'only when a check fails for a reason you have not proved');
  // a forked skill would fan out: adaptation
  r = resolveCapabilities(registry, { profile: 'standard', roles, signals, snapshot: snap({ 'mattpocock-skills:tdd': { path: '/m', modelInvocable: true, fork: true } }) });
  assert.equal(pick(r, 'test-first', 'lean-builder').mode, 'adaptation');
  assert.match(pick(r, 'test-first', 'lean-builder').reason, /forked subagent/);
  // user-invocable only (and not a "read" capability): adaptation
  r = resolveCapabilities(registry, { profile: 'standard', roles, signals, snapshot: snap({ 'mattpocock-skills:tdd': { path: '/m', modelInvocable: false, fork: false } }) });
  assert.match(pick(r, 'test-first', 'lean-builder').reason, /user-invocable only/);
  // not installed: adaptation, and it says so
  r = resolveCapabilities(registry, { profile: 'standard', roles, signals, snapshot: snap({}) });
  assert.equal(pick(r, 'architecture', 'planner').mode, 'adaptation');
  assert.equal(pick(r, 'architecture', 'planner').reason, 'the upstream is not installed');
  // gstack /review and Matt Pocock's to-spec never run, even when installed
  assert.equal(pick(r, 'focused-review', 'lean-reviewer').mode, 'adaptation');
  assert.match(pick(r, 'focused-review', 'lean-reviewer').reason, /edits|fixes code/);
  assert.match(pick(r, 'spec-brief', 'orchestrator').reason, /issue tracker/);
  // browser QA is opt-in only
  assert.equal(r.some((c) => c.id === 'browser-qa'), false);
  r = resolveCapabilities(registry, { profile: 'standard', roles, signals, optIns: ['browser-qa'], snapshot: snap({ 'qa-only': { path: '/g/qa-only/SKILL.md', modelInvocable: true, fork: false } }) });
  assert.equal(pick(r, 'browser-qa', 'ux').mode, 'skill');
});

test('the install snapshot is cached and invalidated when the profile changes', (t) => {
  const r = makeRepo({ humanChanges: false });
  t.after(r.cleanup);
  const installed = path.join(r.claude.profileDir, 'plugins', 'installed_plugins.json');
  writeFileSync(installed, '{"plugins":{}}');
  const opts = { list: r.claude.list, registry, registrySha: sha, profileDir: r.claude.profileDir };
  const a = installSnapshot(r.ctx, opts);
  assert.equal(a.cached, false);
  const b = installSnapshot(r.ctx, opts);
  assert.equal(b.cached, true);
  assert.equal(r.claude.calls.filter((c) => c === 'plugin list').length, 1, 'a cache hit does not call the CLI');
  writeFileSync(installed, '{"plugins":{"x@y":[{}]},"changed":true}');
  assert.equal(installSnapshot(r.ctx, opts).cached, false, 'an install or update invalidates the cache');
  assert.equal(installSnapshot(r.ctx, { ...opts, registrySha: 'other' }).cached, false, 'a registry change invalidates the cache');
  write(path.join(r.claude.profileDir, 'skills', 'qa-only', 'SKILL.md'), '---\nname: qa-only\n---\n');
  const s = installSnapshot(r.ctx, opts);
  assert.equal(s.cached, false, 'a new user skill invalidates the cache');
  assert.ok(s.snapshot.skills['qa-only']);
  assert.ok(!JSON.stringify(s.snapshot).includes('PRIVATE'), 'only names, paths and flags are cached');
});

test('optional integrations never block; a run blocks only on what its own roles preload', (t) => {
  // nothing installed at all: fast still starts, and never calls the CLI
  const bare = makeRepo({ humanChanges: false, fake: { missing: requiredPlugins(registry, 'full', profileRoles(config, 'full')).map((p) => p.id) } });
  t.after(bare.cleanup);
  const run = wf.startRun(bare.ctx, { title: 'Sub', request: 'Add a sub() helper to lib/math.js.', brief: BRIEF, profile: 'fast' });
  assert.equal(run.profile, 'fast');
  assert.deepEqual(bare.claude.calls, []);
  wf.stopRun(bare.ctx, {});

  // frontend-design missing: an API change (code + security) starts, a UI change does not
  const r = makeRepo({ humanChanges: false, defaultProfile: 'auto', fake: { missing: ['frontend-design@claude-plugins-official'] } });
  t.after(r.cleanup);
  const api = wf.startRun(r.ctx, { title: 'Search', request: 'Add a search endpoint to the API', brief: BRIEF });
  assert.equal(api.profile, 'standard');
  const b = JSON.parse(readFileSync(path.join(r.factoryDir, 'board.json'), 'utf8'));
  assert.deepEqual(b.policy.plugins.missing, []);
  assert.ok(optionalPlugins(registry).every((o) => !b.policy.plugins.required.includes(o.id) || o.id.startsWith('superpowers') || o.id.startsWith('frontend-design')));
  wf.stopRun(r.ctx, {});
  assert.throws(() => wf.startRun(r.ctx, { title: 'Layout', request: 'Make the settings page layout responsive', brief: BRIEF }), (e) => e.code === 'PLUGINS_MISSING' && /frontend-design/.test(e.message));
});
