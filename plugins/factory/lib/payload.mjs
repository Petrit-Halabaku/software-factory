// The instruction payload each profile makes agents load, measured from the
// files themselves, against the 0.3.0 baseline (bench/legacy-0.3.0.json,
// measured with `git show 657c15a:<path>`). Three kinds of payload are kept
// apart:
//   factory-owned  this plugin's SKILL.md, references, agent bodies, policy
//                  files and generated run contexts
//   upstream       skills preloaded from other plugins (named always; their
//                  size only when --skills-from points at a Claude profile)
//   target/host    the repository's house rules and CLAUDE.md, the host's
//                  skill and agent catalog, tool schemas, the conversation:
//                  not measured here
// Tokens are an estimate (UTF-8 bytes ÷ 4): no tokenizer for these models
// is available offline, and the API's token counter is a network call.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PLUGIN_DIR, agentFile } from './config.mjs';
import { frontmatter, loadRegistry, resolveCapabilities } from './capabilities.mjs';
import { renderContext, ROLE_REFERENCE } from './context.mjs';
import { buildPolicy, parseBrief } from './policy.mjs';

export const ESTIMATOR = 'estimate: UTF-8 bytes ÷ 4 (no offline tokenizer for these models)';
const est = (bytes) => Math.round(bytes / 4);
const body = (text) => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
const bytesOf = (file) => (existsSync(file) ? Buffer.byteLength(readFileSync(file, 'utf8')) : 0);

// What the orchestrator reads on a successful run of each profile.
export const ORCHESTRATOR_REFERENCES = { fast: ['loop.md', 'finish.md'], standard: ['loop.md', 'finish.md'], full: ['loop.md', 'full.md', 'finish.md'] };

// The sessions of a successful initial pass: the least a profile runs and
// the most (every specialist the change could need).
export const PLANS = {
  fast: { min: ['fast-builder', 'lean-reviewer'], max: ['fast-builder', 'lean-reviewer'] },
  standard: { min: ['lean-builder', 'lean-reviewer'], max: ['planner', 'lean-builder', 'lean-reviewer', 'security', 'ux', 'ui-design'] },
  full: { min: ['spec-writer', 'builder', 'code', 'security', 'approver'], max: ['spec-writer', 'builder', 'code', 'security', 'ux', 'ui-design', 'approver'] },
};

const SAMPLE = {
  root: '/home/dev/projects/app',
  runId: '20261214-1200-add-a-sub-helper',
  plugin: '/home/dev/.claude/plugins/cache/software-factory/factory/0.4.0',
  request: 'Add a sub() helper to lib/math.js with a test.',
  brief: '## Acceptance criteria\n- AC1: sub(5, 3) returns 2\n- AC2: sub is exported next to add\n\n## Scope\n- lib/math.js\n- lib/math.test.js\n\n## Checks\n- `node --test lib/math.test.js`\n\n## Open questions\n- None\n',
};

// A run context as the factory would write it for this role, on fixed
// sample paths, without touching the disk.
export function sampleContext({ config, profile, role, roles, wide = false, pluginDir = PLUGIN_DIR }) {
  const { registry } = loadRegistry(pluginDir);
  const brief = parseBrief(SAMPLE.brief);
  const policy = buildPolicy(config, { requested: profile, request: SAMPLE.request, brief, paths: brief.scope, now: '2026-12-14T12:00:00Z' });
  policy.capabilities = resolveCapabilities(registry, {
    profile, roles: [...roles, 'orchestrator'], signals: { ui: wide, broad: wide, logic: true, graph: false, experiment: false }, optIns: [], snapshot: null,
  });
  const runDir = `${SAMPLE.root}/factory/runs/${SAMPLE.runId}`;
  const board = { runId: SAMPLE.runId, startCommit: '4b621df56e99081f670612d0901a7a3478347c14', rounds: [], reviews: [], revision: { round: 0, human: 0, pending: null } };
  const stage = config.agents[role].stage;
  const tip = '66216115555a39365988f155a4da11e567f9cf50';
  return renderContext({
    board, policy, role, config, runDir, worktreeAbs: `${SAMPLE.root}/factory/worktrees/${SAMPLE.runId}`, houseRules: `${SAMPLE.root}/factory/house-rules.md`,
    registry, pluginDir, shownPluginDir: SAMPLE.plugin, fileExists: (p) => p.endsWith('brief.md'),
    ...(stage === 'review' ? { pass: 1, reason: policy.reviewers.reasons.code ?? 'required', checkResults: [{ id: 'C1', commit: tip, exitCode: 0, log: 'checks/round-0/C1.log' }] } : {}),
    ...(role === 'approver' ? { checkResults: [{ id: 'C1', commit: tip, exitCode: 0, log: 'checks/round-0/C1.log' }] } : {}),
  });
}

// Installed size of a preloaded skill, from a Claude profile directory.
function upstreamBytes(skill, skillsFrom) {
  if (!skillsFrom || !skill.includes(':')) return null;
  const [plugin, name] = skill.split(':');
  let installed = {};
  try {
    installed = JSON.parse(readFileSync(path.join(skillsFrom, 'plugins', 'installed_plugins.json'), 'utf8')).plugins ?? {};
  } catch {
    return null;
  }
  for (const [id, entries] of Object.entries(installed)) {
    if (id.split('@')[0] !== plugin) continue;
    for (const e of [].concat(entries)) {
      const f = e?.installPath && path.join(e.installPath, 'skills', name, 'SKILL.md');
      if (f && existsSync(f)) return bytesOf(f);
    }
  }
  return null;
}

function upstream(names, skillsFrom) {
  const rows = names.map((n) => ({ skill: n, bytes: upstreamBytes(n, skillsFrom) }));
  const measured = rows.filter((r) => r.bytes != null);
  return { skills: rows, count: rows.length, measuredBytes: measured.reduce((a, r) => a + r.bytes, 0), unmeasured: rows.filter((r) => r.bytes == null).map((r) => r.skill) };
}

function legacyPayload(pluginDir, skillsFrom) {
  const fx = JSON.parse(readFileSync(path.join(pluginDir, 'bench', 'legacy-0.3.0.json'), 'utf8'));
  const rules = fx.files['rules.md'].bodyBytes;
  const roles = ['spec-writer', 'builder', 'security', 'ux', 'ui-design', 'code', 'approver'];
  const sessions = roles.map((r) => {
    const f = fx.files[`agents/${r}.md`];
    return { role: r, agentBody: f.bodyBytes, policy: rules, reference: 0, context: 0, bytes: f.bodyBytes + rules, preloads: f.preloads ?? [] };
  });
  const orchestrator = fx.files['skills/factory/SKILL.md'].bodyBytes;
  const factoryOwned = orchestrator + sessions.reduce((a, s) => a + s.bytes, 0);
  const helpers = Object.values(fx.helpers).flat().length;
  return {
    label: `0.3.0 (${fx.commit.slice(0, 7)}): one workflow for every change`,
    sessions: sessions.length, helpers, orchestrator, perSession: sessions,
    factoryOwned: { bytes: factoryOwned, tokens: est(factoryOwned) },
    upstream: upstream([...fx.orchestratorSkills, ...sessions.flatMap((s) => s.preloads)], skillsFrom),
  };
}

function profilePayload({ config, pluginDir, profile, variant, skillsFrom }) {
  const roles = PLANS[profile][variant];
  const sessions = roles.map((role) => {
    const text = readFileSync(agentFile(config.agents[role].agent, pluginDir), 'utf8');
    const agentBody = Buffer.byteLength(body(text));
    const policyBytes = bytesOf(path.join(pluginDir, 'policy', 'core.md'));
    const reference = ROLE_REFERENCE[role] ? bytesOf(path.join(pluginDir, 'policy', ROLE_REFERENCE[role])) : 0;
    const context = Buffer.byteLength(sampleContext({ config, profile, role, roles, wide: variant === 'max', pluginDir }));
    const fm = frontmatter(text);
    return { role, agentBody, policy: policyBytes, reference, context, bytes: agentBody + policyBytes + reference + context, preloads: Array.isArray(fm.skills) ? fm.skills : [] };
  });
  const skill = Buffer.byteLength(body(readFileSync(path.join(pluginDir, 'skills', 'factory', 'SKILL.md'), 'utf8')));
  const refs = ORCHESTRATOR_REFERENCES[profile].reduce((a, f) => a + bytesOf(path.join(pluginDir, 'skills', 'factory', 'references', f)), 0);
  const factoryOwned = skill + refs + sessions.reduce((a, s) => a + s.bytes, 0);
  const helpers = Object.entries(config.profiles[profile].helpers ?? {}).filter(([r]) => roles.includes(r)).reduce((a, [, n]) => a + n, 0);
  return {
    label: `${profile} (${variant === 'min' ? 'least' : 'most'} the profile runs)`,
    sessions: sessions.length, helpers, orchestrator: skill + refs, perSession: sessions,
    factoryOwned: { bytes: factoryOwned, tokens: est(factoryOwned) },
    upstream: upstream(sessions.flatMap((s) => s.preloads), skillsFrom),
  };
}

export function payloadReport({ pluginDir = PLUGIN_DIR, config, skillsFrom = null }) {
  const legacy = legacyPayload(pluginDir, skillsFrom);
  const rows = { legacy };
  for (const profile of ['fast', 'standard', 'full']) {
    for (const variant of profile === 'fast' ? ['min'] : ['min', 'max']) rows[`${profile}${profile === 'fast' ? '' : `-${variant}`}`] = profilePayload({ config, pluginDir, profile, variant, skillsFrom });
  }
  const reduction = (k) => 1 - rows[k].factoryOwned.bytes / legacy.factoryOwned.bytes;
  const fast = rows.fast;
  return {
    estimator: ESTIMATOR,
    baseline: 'bench/legacy-0.3.0.json',
    rows,
    reductionVsLegacy: Object.fromEntries(Object.keys(rows).filter((k) => k !== 'legacy').map((k) => [k, Number(reduction(k).toFixed(3))])),
    targets: {
      fastInitialSessions: { target: '≤ 2', actual: fast.sessions + fast.helpers, met: fast.sessions + fast.helpers <= 2 },
      fastMandatoryUpstreamSkills: { target: 0, actual: fast.upstream.count, met: fast.upstream.count === 0 },
      fastFactoryOwnedReduction: { target: '≥ 60%', actual: `${(reduction('fast') * 100).toFixed(1)}%`, met: reduction('fast') >= 0.6 },
    },
    notMeasured: 'Target and host context: the house rules and CLAUDE.md, the host-managed catalog (every installed skill and agent description, loaded by Claude Code into each session whatever the factory does), tool schemas, the brief and the conversation. Runtime token savings are not measured here; `fac usage` reports what runs actually used.',
  };
}

export function formatPayload(r) {
  const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
  const lines = [
    'Factory instruction payload per successful initial pass',
    `Tokens: ${r.estimator}`,
    '',
    '| Run | Sessions + helpers | Factory-owned | ≈ tokens | vs 0.3.0 | Preloaded upstream skills |',
    '|---|---|---|---|---|---|',
  ];
  for (const [k, row] of Object.entries(r.rows)) {
    const up = row.upstream;
    lines.push(`| ${row.label} | ${row.sessions} + ${row.helpers} | ${kb(row.factoryOwned.bytes)} | ${row.factoryOwned.tokens.toLocaleString('en-US')} | ${k === 'legacy' ? '—' : `−${(r.reductionVsLegacy[k] * 100).toFixed(0)}%`} | ${up.count}${up.measuredBytes ? ` (${kb(up.measuredBytes)} measured${up.unmeasured.length ? `, ${up.unmeasured.length} unmeasured` : ''})` : up.count ? ' (sizes not measured: pass --skills-from)' : ''} |`);
  }
  lines.push('', 'Targets:');
  for (const [k, t] of Object.entries(r.targets)) lines.push(`- ${k}: ${t.actual} (target ${t.target}) — ${t.met ? 'met' : 'NOT met'}`);
  lines.push('', `Not measured: ${r.notMeasured}`);
  return lines.join('\n');
}
