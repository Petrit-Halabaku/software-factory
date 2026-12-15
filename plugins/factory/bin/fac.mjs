#!/usr/bin/env node
// The orchestrator's only interface to the board and to Git.
// Run from the repository root:  node "${CLAUDE_PLUGIN_ROOT}/bin/fac.mjs" <command> [options]
// The repository is the Git top level of the current directory (or
// FACTORY_REPO); its state lives in <repo>/factory/ (or FACTORY_DIR).
// Every command prints one JSON object, except `dashboard` (a status line),
// `status --text` and the help; failures exit 1 with
// { "error", "code", "details" }.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_FACTORY_DIR, DEFAULT_REPO_DIR, PLUGIN_DIR, factoryPaths, loadConfig } from '../lib/config.mjs';
import { loadBoards, readBoard, STAGES } from '../lib/board.mjs';
import { checkPlugins, claudeJson, profileRoles } from '../lib/plugins.mjs';
import { installSnapshot, loadRegistry, neverInvoke, resolveCapabilities, validateRegistry } from '../lib/capabilities.mjs';
import { collectUsage } from '../lib/usage.mjs';
import * as wf from '../lib/workflow.mjs';

const HELP = `fac.mjs — factory orchestrator commands

  init                                       exclusions, factory/ state, house-rules template
  preflight                                  check exclusions and house rules; warn about packaging; list uncommitted work
  plugins [--profile P]                      check the plugins a profile needs (default full; fast needs none)
  capabilities [--profile P] [--refresh]     the capability registry, checked, and how each capability resolves here
  rules                                      paths of the policy and house-rule files
  classify (--request R | --request-file F) [run options]
                                             the profile, reviewers and checks a request would get; changes nothing
  start --title T (--request R | --request-file F) [run options] [--session ID] [--model M]
    run options: --profile auto|fast|standard|full   --brief-file F   --all-reviewers   --with browser-qa
                 --experiment-metric CMD [--experiment-direction lower|higher]
  dispatch <role>                            write the role's run context; print what to pass to the Agent tool
  agent-start <role> [--agent-id ID] [--pass N] [--task TEXT] [--retry]
  agent-done <role> [--blocked REASON]
  commit-round [--allow-empty]               commit the round, re-evaluate the risk on the diff
  checks-run                                 run the recorded checks on the committed round
  checks [--add CMD]                         list the recorded checks, or add one (never remove)
  review-start
  review-outcome
  revise [--human]
  approve-check                              deterministic approval (fast, standard): evidence bound to the tip
  profile --to fast|standard|full --reason R raise the run's profile (never lowers)
  escalate --by WHO --reason TEXT
  approve [--note TEXT]
  merge-back [--notes-file F] [--allow-moved-head]
  stop [--reason TEXT]
  status [--text]
  usage
  payload [--json] [--skills-from DIR]       factory-owned instruction payload per profile, against the 0.3.0 baseline
  sync
  log TEXT
  dashboard [--port N]                       start the local dashboard (prints a line, not JSON)
  dashboard-status [--port N]                this repository's dashboard: ours (url), down (free port) or other;
                                             with --port, that one port only

Roles: fast-builder lean-builder planner lean-reviewer (fast, standard); spec-writer builder code approver (full);
security ux ui-design (standard and full, when the change needs them)`;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

const print = (v) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);

function statusSummary(ctx, { usage = true, dashboard = null } = {}) {
  const p = factoryPaths(ctx.factoryDir);
  const { board, errors } = readBoard(p.board, ctx.config);
  const art = (id) => board.artifacts.find((a) => a.id === id);
  const runDir = board.runId ? path.join(p.runs, board.runId) : null;
  let tokens = null;
  if (usage && board.runId) {
    try {
      const { report } = collectUsage(ctx, { boards: loadBoards(ctx.factoryDir, ctx.config), runId: board.runId });
      const w = report.windows.run;
      tokens = {
        total: w.totals.total, input: w.totals.input, output: w.totals.output, cacheWrite: w.totals.cacheWrite, cacheRead: w.totals.cacheRead,
        byModel: Object.fromEntries(w.byModel.filter((m) => m.used).map((m) => [m.family, m.total])),
        partial: w.partial, available: report.available,
      };
    } catch (e) {
      tokens = { error: `usage unavailable: ${e.message}` };
    }
  }
  const lastPass = board.reviews.at(-1);
  const pol = board.policy;
  const fresh = Object.values(board.agents).flatMap((a) => a.sessions).filter((x) => !x.resumed && !x.retry).length;
  const tip = board.rounds.at(-1)?.commit;
  return {
    runId: board.runId,
    status: board.status,
    feature: board.feature?.title ?? null,
    profile: pol ? pol.profile : board.runId ? 'legacy (version-2 run)' : null,
    policy: pol ? {
      requested: pol.requested, reasons: pol.reasons, upgrades: pol.history.filter((h) => h.from && h.from !== h.to).map((h) => `${h.from} → ${h.to} (${h.trigger}): ${h.reasons.join('; ')}`),
      changes: pol.history.filter((h) => h.from && h.from === h.to).map((h) => `${h.trigger}: ${(h.reasons ?? []).join('; ')}${h.addedReviews?.length ? ` (added reviews: ${h.addedReviews.join(', ')})` : ''}`),
      reviews: pol.reviewers.required, skipped: pol.reviewers.skipped, approval: pol.roles.approve,
      sessions: { planned: pol.budget.initialSessions, helpers: pol.budget.helpers, started: fresh, retries: Object.values(board.agents).flatMap((a) => a.sessions).filter((x) => x.retry).length },
      checks: pol.checks.commands.map((c) => {
        const r = [...board.checks].reverse().find((x) => x.id === c.id && x.command === c.command);
        return `${c.id} ${c.command}: ${!r ? 'not run' : r.commit !== tip ? 'stale' : r.refused ? 'refused' : r.timedOut ? 'timed out' : `exit ${r.exitCode}`}`;
      }),
    } : null,
    next: wf.nextStep(ctx, board),
    stage: board.stage,
    completedStages: STAGES.filter((s) => board.stages[s] === 'DONE'),
    stages: board.stages,
    activeAgents: Object.entries(board.agents).filter(([, a]) => a.status === 'RUNNING').map(([role, a]) => ({ role, model: a.model })),
    pendingReviews: lastPass ? Object.entries(lastPass.results).filter(([, r]) => r.status === 'RUNNING' || r.status === 'PENDING').map(([k]) => k) : [],
    lastReviewPass: lastPass ? { pass: lastPass.pass, results: Object.fromEntries(Object.entries(lastPass.results).map(([k, r]) => [k, r.status])) } : null,
    requestedChanges: board.requestedChanges.filter((c) => c.pass === lastPass?.pass).map((c) => `[${c.severity}] ${c.area}: ${c.summary}`),
    revision: `${board.revision.round}/${board.revision.max}${board.revision.human ? ` (+${board.revision.human} human)` : ''}`,
    approval: board.approval.decision ? `${board.approval.decision} by ${board.approval.by}${board.approval.reason ? `: ${board.approval.reason}` : ''}` : null,
    files: runDir ? board.artifacts.filter((a) => a.kind === 'run-file' && ['READY', 'UPDATED'].includes(a.status)).map((a) => path.join(runDir, a.path)) : [],
    changedFiles: board.artifacts.filter((a) => a.kind === 'git-file').map((a) => a.path),
    tokens,
    dashboard, // the URL of a dashboard that serves this repository right now, or null
    boardErrors: errors,
    approvalReport: board.approval.artifactId ? art(board.approval.artifactId)?.path ?? null : null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = args._;
  const ctx = { repoDir: DEFAULT_REPO_DIR, factoryDir: DEFAULT_FACTORY_DIR, config: loadConfig(DEFAULT_FACTORY_DIR, { repoDir: DEFAULT_REPO_DIR }) };
  const rules = { factoryRules: path.join(PLUGIN_DIR, 'policy', 'core.md'), houseRules: factoryPaths(ctx.factoryDir).houseRules };
  switch (cmd) {
    case 'init': {
      const r = wf.initRepo(ctx, { templateFile: path.join(PLUGIN_DIR, 'templates', 'house-rules.md') });
      print({ ...r, repoDir: ctx.repoDir, factoryRules: rules.factoryRules });
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case 'rules':
      return print(rules);
    case 'preflight': {
      const r = wf.preflight(ctx, { dirty: true });
      print(r);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case 'plugins': {
      const r = checkPlugins(ctx, { profile: typeof args.profile === 'string' ? args.profile : 'full' });
      print(r);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case 'capabilities': {
      const profile = typeof args.profile === 'string' ? args.profile : 'full';
      if (!ctx.config.profiles[profile]) throw Object.assign(new Error(`unknown profile ${profile}`), { code: 'USAGE' });
      const { registry, sha, file } = loadRegistry();
      const problems = validateRegistry(registry, { config: ctx.config });
      const roles = [...profileRoles(ctx.config, profile), 'orchestrator'];
      let snapshot = null;
      let cache = null;
      if (profile !== 'fast') {
        try {
          const r = installSnapshot(ctx, { list: claudeJson, registry, registrySha: sha, force: Boolean(args.refresh) });
          snapshot = r.snapshot;
          cache = { file: r.cacheFile, hit: r.cached, key: r.snapshot.key };
        } catch (e) {
          cache = { error: e.message };
        }
      }
      const signals = { ui: true, broad: true, logic: true, graph: true, experiment: true, revision: false };
      const entries = resolveCapabilities(registry, { profile, roles, signals, optIns: ['browser-qa'], snapshot });
      print({
        registry: file, verifiedAt: registry.verifiedAt, valid: problems.length === 0, problems, profile, cache,
        capabilities: entries.map((e) => ({ id: e.id, role: e.role, mode: e.mode, source: e.source, owner: e.owner, ref: e.ref, condition: e.condition, reason: e.reason })),
        sources: Object.fromEntries(Object.entries(registry.sources).map(([k, v]) => [k, { repository: v.repository, revision: v.revision, version: v.version ?? null, maintainer: v.maintainer, license: v.license }])),
        neverInvoke: neverInvoke(registry),
      });
      process.exitCode = problems.length ? 1 : 0;
      return;
    }
    case 'classify':
    case 'start': {
      const request = args.requestFile ? readFileSync(args.requestFile, 'utf8') : args.request;
      const run = {
        request,
        profile: typeof args.profile === 'string' ? args.profile : undefined,
        brief: args.briefFile ? readFileSync(args.briefFile, 'utf8') : null,
        experiment: typeof args.experimentMetric === 'string' ? { metric: args.experimentMetric, direction: typeof args.experimentDirection === 'string' ? args.experimentDirection : 'lower' } : null,
        optIns: typeof args.with === 'string' ? args.with.split(',').map((s) => s.trim()).filter(Boolean) : [],
        allReviewers: Boolean(args.allReviewers),
      };
      if (cmd === 'classify') {
        if (!request) throw Object.assign(new Error('classify needs --request or --request-file'), { code: 'USAGE' });
        return print(wf.classifyRun(ctx, run));
      }
      return print({ ...wf.startRun(ctx, { ...run, title: args.title, sessionId: args.session ?? process.env.CLAUDE_CODE_SESSION_ID ?? null, model: args.model ?? null }), ...rules });
    }
    case 'dispatch':
      return print(wf.dispatch(ctx, rest[0]));
    case 'agent-start':
      return print(wf.agentStart(ctx, rest[0], { agentId: args.agentId ?? null, pass: args.pass ? Number(args.pass) : null, task: args.task ?? null, retry: Boolean(args.retry) }));
    case 'agent-done':
      return print(wf.agentDone(ctx, rest[0], { blocked: typeof args.blocked === 'string' ? args.blocked : args.blocked ? 'blocked' : null }));
    case 'commit-round':
      return print(wf.commitRound(ctx, { allowEmpty: Boolean(args.allowEmpty) }));
    case 'checks-run': {
      const r = wf.checksRun(ctx);
      print(r);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case 'checks': {
      if (args.add) return print(wf.addCheck(ctx, { command: args.add }));
      const { board } = readBoard(factoryPaths(ctx.factoryDir).board, ctx.config);
      return print({ checks: board.policy?.checks.commands ?? [], results: board.checks });
    }
    case 'approve-check': {
      const r = wf.approveCheck(ctx);
      print(r);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case 'profile':
      return print(wf.upgradeProfile(ctx, { to: args.to, reason: args.reason }));
    case 'payload': {
      const { payloadReport, formatPayload } = await import('../lib/payload.mjs');
      const r = payloadReport({ pluginDir: PLUGIN_DIR, config: ctx.config, skillsFrom: typeof args.skillsFrom === 'string' ? args.skillsFrom : null });
      if (args.json) return print(r);
      process.stdout.write(`${formatPayload(r)}\n`);
      process.exitCode = Object.values(r.targets).every((t) => t.met) ? 0 : 1;
      return;
    }
    case 'review-start':
      return print(wf.reviewStart(ctx));
    case 'review-outcome':
      return print(wf.reviewOutcome(ctx));
    case 'revise':
      return print(wf.revise(ctx, { human: Boolean(args.human) }));
    case 'escalate':
      return print(wf.escalate(ctx, { by: args.by ?? 'orchestrator', reason: args.reason }));
    case 'approve':
      return print(wf.humanApprove(ctx, { note: typeof args.note === 'string' ? args.note : null }));
    case 'merge-back': {
      const notes = args.notesFile ? readFileSync(args.notesFile, 'utf8') : '';
      return print(wf.mergeBack(ctx, { notes, allowMovedHead: Boolean(args.allowMovedHead) }));
    }
    case 'stop':
      return print(wf.stopRun(ctx, { reason: typeof args.reason === 'string' ? args.reason : undefined }));
    case 'status': {
      const { locateDashboard } = await import('../dashboard/server.mjs');
      const found = await locateDashboard(ctx);
      const s = statusSummary(ctx, { dashboard: found.state === 'ours' ? found.url : null });
      if (!args.text) return print(s);
      const lines = [
        `Run: ${s.runId ?? 'none'} — ${s.status}${s.feature ? ` — ${s.feature}` : ''}${s.profile ? ` — profile ${s.profile}` : ''}`,
        ...(s.policy ? [`Reviews: ${s.policy.reviews.join(', ')}${Object.keys(s.policy.skipped).length ? ` · skipped: ${Object.keys(s.policy.skipped).join(', ')}` : ''} · sessions ${s.policy.sessions.started}/${s.policy.sessions.planned}${s.policy.sessions.retries ? ` (+${s.policy.sessions.retries} retries)` : ''} · checks: ${s.policy.checks.join('; ') || 'none'}`] : []),
        `Next: ${s.next.step}${s.next.roles ? ` ${s.next.roles.join(', ')}` : ''}`,
        `Stage: ${s.stage ?? '-'} · done: ${s.completedStages.join(', ') || '-'} · revision ${s.revision}`,
        `Active: ${s.activeAgents.map((a) => `${a.role} (${a.model})`).join(', ') || 'none'} · pending reviews: ${s.pendingReviews.join(', ') || 'none'}`,
        `Approval: ${s.approval ?? 'none'}`,
        `Tokens (this run): ${s.tokens?.available && s.tokens.total != null ? `${s.tokens.total.toLocaleString('en-US')}${Object.keys(s.tokens.byModel).length ? ` (${Object.entries(s.tokens.byModel).map(([k, v]) => `${k} ${v.toLocaleString('en-US')}`).join(', ')})` : ''}${s.tokens.partial ? ', partial' : ''}` : 'unavailable'}`,
        `Dashboard: ${s.dashboard ?? 'not running'}`,
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
      return;
    }
    case 'usage': {
      const { board } = readBoard(factoryPaths(ctx.factoryDir).board, ctx.config);
      const { report } = collectUsage(ctx, { boards: loadBoards(ctx.factoryDir, ctx.config), runId: board.runId });
      return print({ available: report.available, sources: report.sources, records: report.records, run: report.windows.run.totals, all: report.windows.all.totals, file: factoryPaths(ctx.factoryDir).usage });
    }
    case 'sync':
      return print(wf.syncArtifacts(ctx));
    case 'log':
      return print(wf.addLog(ctx, rest.join(' ')));
    case 'dashboard': {
      const { startServer } = await import('../dashboard/server.mjs');
      await startServer(ctx, { port: args.port ? Number(args.port) : undefined });
      return;
    }
    case 'dashboard-status': {
      const { locateDashboard, probeDashboard } = await import('../dashboard/server.mjs');
      return print(args.port ? await probeDashboard(ctx, { port: Number(args.port) }) : await locateDashboard(ctx));
    }
    default:
      process.stdout.write(`${HELP}\n`);
      process.exitCode = cmd ? 1 : 0;
  }
}

main().catch((e) => {
  print({ error: e.message, code: e.code ?? 'ERROR', details: e.details ?? null });
  process.exitCode = 1;
});
