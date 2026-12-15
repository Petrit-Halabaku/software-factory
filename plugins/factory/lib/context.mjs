// Per-role run context: <run dir>/context/<role>.md. The orchestrator's
// prompt to an agent is just this file's path and the task; the file names
// what to read, what to write, the brief's criteria, scope and checks, and
// exactly the methods this role may use in this run (inline adaptations,
// installed skills to invoke or read, helpers), so no agent explores for
// them and no agent loads a method that does not apply.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PLUGIN_DIR } from './config.mjs';
import { neverInvoke } from './capabilities.mjs';

export const ROLE_REFERENCE = {
  'fast-builder': 'build.md', 'lean-builder': 'build.md', builder: 'build.md',
  planner: 'plan.md', 'spec-writer': 'plan.md',
  'lean-reviewer': 'review.md', code: 'review.md', security: 'review.md', ux: 'review.md', 'ui-design': 'review.md',
  approver: null,
};

// Roles that can load skills or spawn agents, and so need the never-invoke list.
const CAN_INVOKE = new Set(['lean-builder', 'builder', 'spec-writer', 'code', 'ux', 'approver']);

const USE = {
  always: '',
  ui: 'for UI work',
  logic: 'for each acceptance criterion with logic',
  broad: 'before you choose the shape of the change',
  graph: 'for what the change affects (the knowledge graph exists)',
  experiment: 'for the experiment',
  'opt-in': 'as this run requested',
};

// methods/<id>.md without its attribution comment, plus that attribution.
export function adaptationText(file, pluginDir = PLUGIN_DIR) {
  const text = readFileSync(path.join(pluginDir, file), 'utf8');
  const m = /^<!--\s*([\s\S]*?)\s*-->\s*\n?/.exec(text);
  return { attribution: m ? m[1].trim() : '', body: (m ? text.slice(m[0].length) : text).trim() };
}

// `shownPluginDir` and `fileExists` let the payload benchmark render a
// context for a fixed sample path without touching the disk.
export function renderContext({ board, policy, role, config, runDir, worktreeAbs, houseRules, registry, pluginDir = PLUGIN_DIR, shownPluginDir = pluginDir, fileExists = existsSync, pass = null, reports = [], checkResults = [], reason = null }) {
  const label = config.agents[role]?.label ?? role;
  const ref = ROLE_REFERENCE[role];
  const stage = config.agents[role]?.stage;
  const L = [];
  L.push(`# Run context: ${label} (${role})`, '');
  L.push(`- Run \`${board.runId}\` · profile **${policy.profile}** (policy v${policy.version})${stage === 'review' && pass ? ` · review pass ${pass}` : stage === 'build' ? ` · round ${board.rounds.length}` : ''}`);
  L.push(`- Run directory: \`${runDir}\``);
  L.push(`- Worktree: \`${worktreeAbs}\` · start commit \`${board.startCommit}\``);
  const brief = path.join(runDir, 'brief.md');
  L.push(`- Request: \`${path.join(runDir, 'request.md')}\`${fileExists(brief) ? ` · brief: \`${brief}\`` : ''}${fileExists(path.join(runDir, 'plan.md')) && role !== 'planner' && role !== 'spec-writer' ? ` · plan: \`${path.join(runDir, 'plan.md')}\`` : ''}`);
  L.push('', '## Read first');
  const reads = [path.join(shownPluginDir, 'policy', 'core.md'), ...(ref ? [path.join(shownPluginDir, 'policy', ref)] : []), houseRules];
  reads.forEach((r, i) => L.push(`${i + 1}. \`${r}\``));

  L.push('', '## Output');
  if (stage === 'build') {
    L.push(`- \`${path.join(runDir, 'build.md')}\`${board.revision.pending ? ` (append \`## Revision ${board.revision.pending === 'human' ? `H${board.revision.human}` : board.revision.round}\`)` : ''}`);
    if (policy.experiment) L.push(`- \`${path.join(runDir, 'experiments.tsv')}\``);
  } else if (role === 'planner') L.push(`- \`${path.join(runDir, 'plan.md')}\``);
  else if (role === 'spec-writer') L.push(`- \`${path.join(runDir, 'spec.md')}\` and \`${path.join(runDir, 'plan.md')}\``);
  else if (role === 'approver') L.push(`- \`${path.join(runDir, 'approval.md')}\``);
  else if (stage === 'review') {
    const area = config.agents[role].area;
    L.push(`- Write your report with the Write tool to exactly \`${path.join(runDir, 'reviews', `pass-${pass}`, `${area}.md`)}\` (line 1 \`Review: ${area}\`).`);
    if (reason) L.push(`- Why this review is required: ${reason}.`);
  }
  if (reports.length) {
    L.push('', '## Findings to address');
    for (const r of reports) L.push(`- \`${r}\``);
  }

  if (policy.acceptance.length) {
    L.push('', '## Acceptance criteria');
    for (const a of policy.acceptance) L.push(`- ${a.id}: ${a.text}`);
  }
  if (policy.scope.length) {
    L.push('', '## Scope');
    L.push(policy.scope.map((s) => `\`${s}\``).join(', '));
  }
  if (policy.checks.commands.length) {
    L.push('', '## Checks (the factory runs them on each committed round; only those results count)');
    for (const c of policy.checks.commands) L.push(`- ${c.id} \`${c.command}\``);
  }
  if (checkResults.length) {
    L.push('', '## Recorded check results');
    for (const c of checkResults) L.push(`- ${c.id} at \`${c.commit.slice(0, 7)}\`: ${c.refused ? `refused (${c.refused})` : c.timedOut ? 'timed out' : `exit ${c.exitCode}`}${c.log ? ` · log \`${path.join(runDir, c.log)}\`` : ''}`);
  }
  if (policy.experiment && stage === 'build') {
    const e = policy.experiment;
    L.push('', '## Experiment');
    L.push(`- Metric: \`${e.metric}\` (${e.direction} is better) · at most ${e.maxTrials} trials · ${e.trialTimeoutSec}s per trial`);
  }

  const mine = policy.capabilities.filter((c) => c.role === role);
  const inline = mine.filter((c) => c.mode === 'adaptation' && c.inline && !c.condition);
  const onDemand = mine.filter((c) => ['skill', 'read', 'helper'].includes(c.mode) || (c.mode === 'adaptation' && (!c.inline || c.condition)));
  const preloaded = mine.filter((c) => c.mode === 'preload');
  if (inline.length) {
    L.push('', '## Methods');
    for (const c of inline) {
      const a = adaptationText(c.adaptation, pluginDir);
      L.push('', `### ${c.title}`, `_${a.attribution}_`, '', a.body);
    }
  }
  if (onDemand.length) {
    L.push('', '## Load only when needed');
    for (const c of onDemand) {
      const when = c.condition ?? USE[registry.capabilities.find((x) => x.id === c.id)?.when] ?? '';
      const w = when ? `, ${when}` : '';
      if (c.mode === 'skill') L.push(`- ${c.title}: invoke \`${c.ref}\` with the Skill tool${w}.`);
      else if (c.mode === 'read') L.push(`- ${c.title}: Read \`${c.ref}\` and follow it${w} (${c.owner}; the Skill tool refuses it).`);
      else if (c.mode === 'helper') L.push(`- Helpers you may spawn: ${c.ref}.`);
      else L.push(`- ${c.title}: Read \`${path.join(shownPluginDir, c.adaptation)}\`${w} (adapted from ${c.owner}; no upstream skill runs).`);
    }
  }
  if (preloaded.length) L.push('', `Preloaded by your agent file: ${preloaded.map((c) => `\`${c.ref}\``).join(', ')}.`);
  if (CAN_INVOKE.has(role)) L.push('', `Never invoke: ${neverInvoke(registry).map((s) => `\`${s}\``).join(', ')}.`);
  return `${L.join('\n')}\n`;
}
