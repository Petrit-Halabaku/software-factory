// Where the factory lives and what its configuration says. The plugin holds
// the code, the agents and the defaults (config.json next to this folder);
// each repository holds its own state and overrides in <repo>/factory/.
// Every function takes its roots explicitly so tests can point it at a
// scratch repository.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, sha256 } from './fsutil.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PLUGIN_DIR = path.resolve(HERE, '..');

function gitRoot(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return cwd;
  }
}

export const DEFAULT_REPO_DIR = process.env.FACTORY_REPO ? path.resolve(process.env.FACTORY_REPO) : gitRoot(process.cwd());
export const DEFAULT_FACTORY_DIR = process.env.FACTORY_DIR ? path.resolve(process.env.FACTORY_DIR) : path.join(DEFAULT_REPO_DIR, 'factory');

export const expandHome = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

// Which repository a dashboard serves, without putting its path on the wire.
export const repoId = (repoDir) => sha256(path.resolve(repoDir)).slice(0, 16);

export function dashboardUrl(config, port = config.dashboard.port) {
  const host = config.dashboard.host.includes(':') ? `[${config.dashboard.host}]` : config.dashboard.host;
  return `http://${host}:${port}/`;
}

export function factoryPaths(factoryDir = DEFAULT_FACTORY_DIR) {
  return {
    factoryDir,
    board: path.join(factoryDir, 'board.json'),
    usage: path.join(factoryDir, 'usage.json'),
    config: path.join(factoryDir, 'config.json'),
    houseRules: path.join(factoryDir, 'house-rules.md'),
    runs: path.join(factoryDir, 'runs'),
    worktrees: path.join(factoryDir, 'worktrees'),
    cache: path.join(factoryDir, '.cache'),
  };
}

// Claude Code keeps a project's session records in
// <profile>/projects/<repo path, every non-alphanumeric character as "-">,
// for each profile directory (~/.claude, ~/.claude-<name>). Only directories
// that exist are returned.
export function defaultUsageSources(repoDir, home = os.homedir()) {
  const slug = path.resolve(repoDir).replace(/[^A-Za-z0-9]/g, '-');
  let profiles = [];
  try {
    profiles = readdirSync(home).filter((d) => /^\.claude(-[^/]+)?$/.test(d));
  } catch {
    profiles = [];
  }
  return profiles.map((p) => path.join(home, p, 'projects', slug)).filter((d) => existsSync(d));
}

const clampInt = (v, lo, hi, fallback) => (Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : fallback);
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

// The plugin's defaults with the repository's factory/config.json on top.
// Agents, run profiles and plugins always come from the plugin: they must
// match its agent files, and a repository must not be able to swap in its
// own agents or weaken a profile. A repository may only choose its default
// profile, add high-risk paths, set an observed-token warning, bound the
// check and experiment timeouts and name a local QA URL.
export function loadConfig(factoryDir = DEFAULT_FACTORY_DIR, { pluginDir = PLUGIN_DIR, repoDir = path.dirname(factoryDir) } = {}) {
  const base = readJson(path.join(pluginDir, 'config.json'), {}) ?? {};
  const raw = readJson(factoryPaths(factoryDir).config, {}) ?? {};
  const pick = (k) => ({ ...(base[k] ?? {}), ...(raw[k] ?? {}) });
  const usage = { staleMs: 8000, pricing: null, ...pick('usage') };
  if (!Array.isArray(usage.sources)) usage.sources = defaultUsageSources(repoDir);
  const revisionMax = [raw.revisionMax, base.revisionMax].find(Number.isInteger) ?? 2;
  const bp = base.policy ?? {};
  const rp = raw.policy ?? {};
  const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length) : []);
  const warn = [rp.observedTokenWarning, bp.observedTokenWarning].find((v) => Number.isInteger(v) && v > 0) ?? null;
  const qaUrl = [raw.qa?.url, base.qa?.url].find((u) => typeof u === 'string' && LOCAL_URL.test(u)) ?? null;
  return {
    dashboard: { host: '127.0.0.1', port: 4100, pollMs: 2000, usagePollMs: 5000, ...pick('dashboard') },
    revisionMax,
    agents: base.agents ?? {},
    profiles: base.profiles ?? {},
    policy: {
      defaultProfile: ['auto', 'fast', 'standard', 'full'].includes(rp.defaultProfile) ? rp.defaultProfile : ['auto', 'fast', 'standard', 'full'].includes(bp.defaultProfile) ? bp.defaultProfile : 'auto',
      // Additive only: the plugin's list plus the repository's.
      highRiskPaths: [...strings(bp.highRiskPaths), ...strings(rp.highRiskPaths)],
      observedTokenWarning: warn,
    },
    checks: { timeoutSec: clampInt(raw.checks?.timeoutSec, 10, 3600, clampInt(base.checks?.timeoutSec, 10, 3600, 600)) },
    experiment: {
      maxTrials: clampInt(raw.experiment?.maxTrials, 1, 20, clampInt(base.experiment?.maxTrials, 1, 20, 5)),
      trialTimeoutSec: clampInt(raw.experiment?.trialTimeoutSec, 10, 1800, clampInt(base.experiment?.trialTimeoutSec, 10, 1800, 300)),
    },
    qa: { url: qaUrl },
    usage,
    files: { maxBytes: 512 * 1024, ...pick('files') },
    worktree: { links: ['node_modules'], ...pick('worktree') },
    plugins: { bundled: [], ...(base.plugins ?? {}) },
  };
}

// Roles in workflow order, with their area for reviewers.
export const reviewRoles = (config) => Object.entries(config.agents).filter(([, a]) => a.stage === 'review').map(([role, a]) => ({ role, ...a }));
export const roleForAgentName = (config, agentName) =>
  Object.entries(config.agents).find(([, a]) => a.agent === agentName)?.[0] ?? null;

// The definition file of a configured agent ("factory:builder" → agents/builder.md).
export const agentFile = (agentName, pluginDir = PLUGIN_DIR) => path.join(pluginDir, 'agents', `${agentName.split(':').pop()}.md`);
