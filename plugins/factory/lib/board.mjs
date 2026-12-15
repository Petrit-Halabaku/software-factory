// The board: factory/board.json, the single source of truth for workflow
// state. Only the orchestrator writes it, always through factory/bin/fac.mjs
// (writeBoard below). The dashboard and the usage collector only read it.

import { existsSync, mkdirSync, openSync, closeSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { nowIso, readJson, writeJsonAtomic } from './fsutil.mjs';
import { factoryPaths } from './config.mjs';
import { LEGACY_AREAS, PROFILES, REVIEW_AREAS } from './policy.mjs';

// Version 3 adds the run policy (profile, required reviewers, checks,
// budget), check results bound to commits, and SKIPPED stages and reviews.
// Version-2 boards stay readable and resumable: their reviewers are the ones
// recorded in them (or the four legacy areas), never today's configuration.
export const BOARD_VERSION = 3;
export const SUPPORTED_VERSIONS = [2, 3];

export const RUN_STATUSES = ['IDLE', 'RUNNING', 'WAITING_FOR_HUMAN', 'APPROVED', 'MERGED', 'STOPPED'];
export const STAGES = ['request', 'worktree', 'spec', 'build', 'review', 'approve', 'merge'];
export const STAGE_STATUSES = ['PENDING', 'ACTIVE', 'DONE', 'CHANGES', 'WAITING', 'BLOCKED', 'SKIPPED'];
export const AGENT_STATUSES = ['IDLE', 'RUNNING', 'DONE', 'FAILED', 'BLOCKED'];
export const REVIEW_STATUSES = ['PENDING', 'RUNNING', 'PASS', 'CHANGES', 'SKIPPED'];
export const ARTIFACT_STATUSES = ['PENDING', 'WRITING', 'READY', 'UPDATED', 'FAILED', 'UNAVAILABLE'];
export const DECISIONS = ['APPROVE', 'ESCALATE'];

export const STAGE_LABELS = {
  request: 'Feature request',
  worktree: 'Isolated worktree',
  spec: 'Spec',
  build: 'Build',
  review: 'Reviews',
  approve: 'Approval',
  merge: 'Merge back',
};

const LOG_LIMIT = 500;

export function emptyBoard(config) {
  const agents = {};
  for (const [role, a] of Object.entries(config.agents)) {
    agents[role] = { status: 'IDLE', model: a.model, observedModel: null, sessions: [] };
  }
  return {
    version: BOARD_VERSION,
    runId: null,
    feature: null,
    branch: null,
    startCommit: null,
    factoryBranch: null,
    worktree: null,
    orchestrator: null,
    status: 'IDLE',
    stage: null,
    stages: Object.fromEntries(STAGES.map((s) => [s, 'PENDING'])),
    agents,
    revision: { round: 0, max: config.revisionMax, human: 0, pending: null },
    rounds: [],
    reviews: [],
    requestedChanges: [],
    approval: { decision: null, by: null, reason: null, artifactId: null, at: null, commit: null },
    policy: null,
    checks: [],
    stageReasons: {},
    artifacts: [],
    usage: { file: 'usage.json' },
    timeline: [],
    log: [],
    createdAt: null,
    updatedAt: null,
    endedAt: null,
  };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const oneOf = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);
const str = (v) => (typeof v === 'string' && v.length ? v : null);
const arr = (v) => (Array.isArray(v) ? v : []);

// Turns whatever is on disk into a board the UI can render. Unknown values
// fall back to safe defaults and are reported, so a hand-edited or
// half-migrated board never crashes the dashboard.
export function normalizeBoard(raw, config) {
  const errors = [];
  const base = emptyBoard(config);
  if (!isObj(raw)) return { board: base, errors: ['board.json is not a JSON object'] };
  if (!SUPPORTED_VERSIONS.includes(raw.version)) errors.push(`board version ${raw.version ?? 'missing'}, expected ${SUPPORTED_VERSIONS.join(' or ')}`);

  const b = { ...base };
  b.version = SUPPORTED_VERSIONS.includes(raw.version) ? raw.version : BOARD_VERSION;
  const pol = normalizePolicy(raw.policy, errors);
  b.policy = b.version >= 3 ? pol : null;
  for (const k of ['runId', 'branch', 'startCommit', 'factoryBranch', 'worktree', 'createdAt', 'updatedAt', 'endedAt']) b[k] = str(raw[k]);
  b.feature = isObj(raw.feature) ? { title: str(raw.feature.title) ?? 'Untitled', request: typeof raw.feature.request === 'string' ? raw.feature.request : '' } : null;
  b.orchestrator = isObj(raw.orchestrator) ? { sessionId: str(raw.orchestrator.sessionId), model: str(raw.orchestrator.model) } : null;

  b.status = oneOf(raw.status, RUN_STATUSES, 'IDLE');
  if (raw.status !== undefined && b.status !== raw.status) errors.push(`unknown status "${raw.status}"`);
  b.stage = oneOf(raw.stage, STAGES, null);

  for (const s of STAGES) {
    const v = isObj(raw.stages) ? raw.stages[s] : undefined;
    b.stages[s] = oneOf(v, STAGE_STATUSES, 'PENDING');
    if (v !== undefined && v !== b.stages[s]) errors.push(`stage ${s}: unknown status "${v}"`);
  }

  for (const role of Object.keys(base.agents)) {
    const a = isObj(raw.agents) ? raw.agents[role] : undefined;
    if (!isObj(a)) continue;
    b.agents[role] = {
      status: oneOf(a.status, AGENT_STATUSES, 'IDLE'),
      model: b.policy?.models?.[role]?.model ?? base.agents[role].model,
      observedModel: str(a.observedModel),
      sessions: arr(a.sessions).filter(isObj).map((s) => ({
        agentId: str(s.agentId),
        stage: oneOf(s.stage, STAGES, null),
        round: Number.isInteger(s.round) ? s.round : 0,
        pass: Number.isInteger(s.pass) ? s.pass : null,
        resumed: s.resumed === true,
        retry: s.retry === true,
        startedAt: str(s.startedAt),
        endedAt: str(s.endedAt),
        result: str(s.result),
      })),
    };
    if (isObj(a) && a.model && a.model !== b.agents[role].model) {
      errors.push(`agent ${role}: board says model ${a.model}, ${b.policy ? 'the run policy' : 'config'} says ${b.agents[role].model}`);
    }
  }
  if (isObj(raw.agents)) {
    for (const role of Object.keys(raw.agents)) if (!base.agents[role]) errors.push(`unknown agent role "${role}"`);
  }

  const rev = isObj(raw.revision) ? raw.revision : {};
  b.revision = {
    round: Number.isInteger(rev.round) && rev.round >= 0 ? rev.round : 0,
    // The recorded limit: the run policy's, else what the board was started with.
    max: Number.isInteger(b.policy?.revisionMax) ? b.policy.revisionMax : Number.isInteger(rev.max) ? rev.max : config.revisionMax,
    human: Number.isInteger(rev.human) && rev.human >= 0 ? rev.human : 0,
    pending: oneOf(rev.pending, ['auto', 'human'], null),
  };
  if (b.revision.round > b.revision.max) errors.push(`revision round ${b.revision.round} exceeds the maximum of ${b.revision.max}`);

  b.rounds = arr(raw.rounds).filter(isObj).map((r) => ({
    round: Number.isInteger(r.round) ? r.round : 0,
    label: str(r.label) ?? `Round ${r.round}`,
    human: r.human === true,
    commit: str(r.commit),
    committedAt: str(r.committedAt),
    files: arr(r.files).filter(isObj).map((f) => ({ path: str(f.path), change: str(f.change) ?? 'M', oldPath: str(f.oldPath) })),
  }));

  // Each pass keeps exactly the areas it recorded.
  b.reviews = arr(raw.reviews).filter(isObj).map((p) => {
    const results = {};
    for (const area of REVIEW_AREAS) {
      const r = isObj(p.results) ? p.results[area] : undefined;
      if (!isObj(r)) continue;
      results[area] = {
        status: oneOf(r.status, REVIEW_STATUSES, 'PENDING'),
        artifactId: str(r.artifactId),
        findings: Number.isInteger(r.findings) ? r.findings : null,
        note: str(r.note),
        role: str(r.role),
        reason: str(r.reason),
        commit: str(r.commit),
        reportSha: str(r.reportSha),
        carried: isObj(r.carried) && Number.isInteger(r.carried.pass) ? { pass: r.carried.pass, commit: str(r.carried.commit) } : null,
      };
    }
    if (isObj(p.results)) for (const k of Object.keys(p.results)) if (!REVIEW_AREAS.includes(k)) errors.push(`review pass ${p.pass}: unknown area "${k}"`);
    return { pass: Number.isInteger(p.pass) ? p.pass : 0, round: Number.isInteger(p.round) ? p.round : 0, commit: str(p.commit), startedAt: str(p.startedAt), results };
  });

  b.requestedChanges = arr(raw.requestedChanges).filter(isObj).map((c) => ({
    pass: Number.isInteger(c.pass) ? c.pass : 0,
    area: str(c.area),
    severity: oneOf(c.severity, ['blocker', 'should-fix'], 'should-fix'),
    summary: str(c.summary) ?? '',
    artifactId: str(c.artifactId),
  }));

  const ap = isObj(raw.approval) ? raw.approval : {};
  b.approval = { decision: oneOf(ap.decision, DECISIONS, null), by: str(ap.by), reason: str(ap.reason), artifactId: str(ap.artifactId), at: str(ap.at), commit: str(ap.commit) };
  b.checks = arr(raw.checks).filter((c) => isObj(c) && str(c.id) && str(c.commit)).map((c) => ({
    id: c.id, command: str(c.command) ?? '', commit: c.commit, round: Number.isInteger(c.round) ? c.round : null,
    exitCode: Number.isInteger(c.exitCode) ? c.exitCode : null, timedOut: c.timedOut === true, refused: str(c.refused),
    dirtied: arr(c.dirtied).filter((x) => typeof x === 'string'), durationMs: Number.isFinite(c.durationMs) ? c.durationMs : null,
    log: str(c.log), logSha: str(c.logSha), at: str(c.at),
  }));
  b.stageReasons = {};
  if (isObj(raw.stageReasons)) for (const s of STAGES) if (str(raw.stageReasons[s])) b.stageReasons[s] = raw.stageReasons[s];

  b.artifacts = arr(raw.artifacts).filter((a) => isObj(a) && str(a.id) && str(a.path)).map((a) => ({
    ...a,
    status: oneOf(a.status, ARTIFACT_STATUSES, 'UNAVAILABLE'),
  }));
  b.timeline = arr(raw.timeline).filter((t) => isObj(t) && str(t.at));
  b.log = arr(raw.log).filter((l) => isObj(l) && str(l.at) && typeof l.text === 'string').slice(-LOG_LIMIT);
  return { board: b, errors };
}

function normalizePolicy(p, errors) {
  if (p === undefined || p === null) return null;
  const bad = (why) => {
    errors.push(`run policy is invalid: ${why}`);
    return null;
  };
  if (!isObj(p)) return bad('not an object');
  if (!PROFILES.includes(p.profile)) return bad(`unknown profile "${p.profile}"`);
  if (!Number.isInteger(p.version)) return bad('no policy version');
  if (!isObj(p.reviewers) || !Array.isArray(p.reviewers.required) || !p.reviewers.required.length) return bad('no required reviewers');
  if (p.reviewers.required.some((a) => !REVIEW_AREAS.includes(a))) return bad('unknown review area');
  if (!isObj(p.roles) || !str(p.roles.build)) return bad('no build role');
  if (!isObj(p.checks) || !Array.isArray(p.checks.commands)) return bad('no checks');
  return { ...p, history: arr(p.history), capabilities: arr(p.capabilities), acceptance: arr(p.acceptance), scope: arr(p.scope), optIns: arr(p.optIns) };
}

const LEGACY_ROLE = { security: 'security', ux: 'ux', 'ui-design': 'ui-design', code: 'code' };

// What a version-2 run was started with: the seven-role workflow, the
// reviewers its passes recorded (or the four legacy areas), its own limit.
export function legacyPolicy(board) {
  const seen = new Set(board.reviews.flatMap((p) => Object.keys(p.results)));
  const required = LEGACY_AREAS.filter((a) => seen.size === 0 || seen.has(a));
  return {
    version: 0,
    profile: 'legacy',
    legacy: true,
    roles: { spec: 'spec-writer', build: 'builder', approve: 'approver' },
    reviewers: { required, roleByArea: Object.fromEntries(required.map((a) => [a, LEGACY_ROLE[a]])), reasons: {}, skipped: {} },
    checks: { commands: [] },
    revisionMax: board.revision.max,
    budget: null,
    acceptance: [],
    scope: [],
    capabilities: [],
    history: [],
  };
}

// The policy every step of a run follows: its own, or the legacy one.
// A version-3 run without a valid policy has none: callers must refuse.
export const runPolicy = (board) => board.policy ?? (board.version >= 3 && board.runId ? null : legacyPolicy(board));

export function readBoard(file, config) {
  if (!existsSync(file)) return { ok: true, board: emptyBoard(config), errors: [], missing: true };
  const INVALID = Symbol('invalid');
  const raw = readJson(file, INVALID);
  if (raw === INVALID) return { ok: false, board: emptyBoard(config), errors: ['board.json is not valid JSON'] };
  const { board, errors } = normalizeBoard(raw, config);
  return { ok: errors.length === 0, board, errors };
}

// The current board plus every archived run (runs/<id>/run.json), newest
// first. The current board wins for its own run.
export function loadBoards(factoryDir, config) {
  const p = factoryPaths(factoryDir);
  const { board } = readBoard(p.board, config);
  const out = board.runId ? [board] : [];
  let dirs = [];
  try {
    dirs = readdirSync(p.runs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {}
  for (const id of dirs) {
    if (id === board.runId) continue;
    const file = path.join(p.runs, id, 'run.json');
    if (!existsSync(file)) continue;
    const r = readBoard(file, config);
    if (r.board.runId === id) out.push(r.board);
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

// ---------------------------------------------------------------------------
// Writing (orchestrator only)

// A tiny exclusive lock so two fac.mjs calls never interleave a
// read-modify-write of the board. Stale locks (a crashed call) expire.
function withLock(lockFile, fn) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      closeSync(openSync(lockFile, 'wx'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > 30_000) rmSync(lockFile, { force: true });
      } catch {}
      if (Date.now() > deadline) throw new Error(`board is locked (${lockFile})`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockFile, { force: true });
  }
}

export function writeBoard(factoryDir, board) {
  const p = factoryPaths(factoryDir);
  board.updatedAt = nowIso();
  board.log = board.log.slice(-LOG_LIMIT);
  writeJsonAtomic(p.board, board);
  if (board.runId) {
    mkdirSync(path.join(p.runs, board.runId), { recursive: true });
    writeJsonAtomic(path.join(p.runs, board.runId, 'run.json'), board);
  }
}

// Read, change, write, under the lock. `fn` mutates the board in place and
// may return a value; throwing leaves the board untouched.
export function updateBoard(factoryDir, config, fn) {
  const p = factoryPaths(factoryDir);
  return withLock(`${p.board}.lock`, () => {
    const { board, errors } = readBoard(p.board, config);
    if (errors.some((e) => e.includes('not valid JSON') || e.includes('not a JSON object'))) {
      throw new Error(`refusing to overwrite a corrupt board: ${errors.join('; ')}`);
    }
    const result = fn(board);
    writeBoard(factoryDir, board);
    return result;
  });
}

export function logEvent(board, text) {
  board.log.push({ at: nowIso(), text });
}

export function setStage(board, stage, status) {
  board.stages[stage] = status;
  if (status === 'ACTIVE' || status === 'WAITING' || status === 'BLOCKED') board.stage = stage;
  board.timeline.push({ at: nowIso(), stage, status });
}

// The stage the run was in at a given time, from the timeline. Used to put
// orchestrator token usage on a stage.
export function stageAt(board, iso) {
  let current = 'request';
  for (const t of board.timeline) {
    if (t.at > iso) break;
    if (t.status === 'ACTIVE') current = t.stage;
  }
  return current;
}

// ---------------------------------------------------------------------------
// Report parsing

// Line 1 `Review: <area>`, line 2 `Result: PASS | CHANGES`. Anything else is
// malformed and counts as CHANGES.
export function parseReviewReport(text, expectedArea) {
  const lines = String(text ?? '').replace(/^﻿/, '').split(/\r?\n/);
  const m1 = /^Review:\s*([a-z-]+)\s*$/i.exec((lines[0] ?? '').trim());
  const m2 = /^Result:\s*(PASS|CHANGES)\s*$/.exec((lines[1] ?? '').trim());
  if (!m1 || !m2) return { valid: false, result: 'CHANGES', reason: 'report missing or malformed (line 1 must be "Review: <area>", line 2 "Result: PASS | CHANGES")', findings: [] };
  if (expectedArea && m1[1].toLowerCase() !== expectedArea) {
    return { valid: false, result: 'CHANGES', reason: `report is for area "${m1[1]}", expected "${expectedArea}"`, findings: [] };
  }
  return { valid: true, area: m1[1].toLowerCase(), result: m2[1], findings: parseFindings(text) };
}

// Numbered findings with a severity tag, e.g.
//   1. **[blocker]** `lib/x.js:12` — what is wrong
//   2. [should-fix] Missing test for …
// Only blocker and should-fix findings are requested changes.
export function parseFindings(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:#+\s*)?(\d+)[.)]\s+(.*)$/.exec(line);
    if (!m) continue;
    const sev = /\b(blocker|should-fix)\b/i.exec(m[2]);
    if (!sev) continue;
    const summary = m[2].replace(/\*\*/g, '').replace(/\[?\b(blocker|should-fix)\b\]?:?/i, '').replace(/^[\s—:-]+/, '').trim();
    out.push({ n: Number(m[1]), severity: sev[1].toLowerCase(), summary: summary.slice(0, 240) });
  }
  return out;
}

export function parseApproval(text) {
  const m = /^Decision:\s*(APPROVE|ESCALATE)\s*$/m.exec(String(text ?? ''));
  if (!m) return { valid: false, decision: 'ESCALATE', reason: 'approval.md missing or has no "Decision: APPROVE | ESCALATE" line' };
  const why = /^#+\s*(?:Why|Decision explanation|Explanation)[^\n]*\n+([^\n#][^\n]*)/im.exec(text);
  return { valid: true, decision: m[1], reason: why ? why[1].replace(/^[-*]\s*/, '').trim().slice(0, 240) : null };
}
