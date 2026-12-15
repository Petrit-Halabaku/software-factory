// The capability registry (capabilities.json): which upstream method each
// factory role may use, who owns it, how it is loaded, and what the factory
// uses instead when the upstream is absent or unsafe to run. A run resolves
// the registry once for its profile and stores the result in its policy;
// resume reads the stored result.
//
// Installed-plugin facts come from `claude plugin list --json` (the host's
// supported interface, already used by `fac plugins`) plus the SKILL.md
// frontmatter of the few skills the registry names. They are cached in
// factory/.cache/capabilities.json and invalidated when the registry, the
// profile's installed_plugins.json or settings, or its skills folder change.

import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_DIR, agentFile, factoryPaths } from './config.mjs';
import { readJson, sha256, writeJsonAtomic } from './fsutil.mjs';

export const MODES = ['preload', 'on-demand', 'read', 'helper', 'never'];
const WHEN = ['always', 'ui', 'logic', 'broad', 'graph', 'experiment', 'opt-in', 'check-failure', 'revision'];

export function loadRegistry(pluginDir = PLUGIN_DIR) {
  const file = path.join(pluginDir, 'capabilities.json');
  const text = readFileSync(file, 'utf8');
  return { registry: JSON.parse(text), sha: sha256(text).slice(0, 16), file };
}

// The frontmatter fields the factory relies on: tools, model, effort,
// skills (block or inline list), disable-model-invocation, context.
export function frontmatter(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ''))?.[1] ?? '';
  const out = {};
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let v = m[2].trim();
    if (!v) {
      const items = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) items.push(lines[++i].replace(/^\s+-\s+/, '').trim().replace(/^["']|["']$/g, ''));
      out[m[1]] = items;
      continue;
    }
    if (/^\[.*\]$/.test(v)) out[m[1]] = v.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    else out[m[1]] = v.replace(/^["']|["']$/g, '');
  }
  return out;
}

export const agentTools = (fm) => (Array.isArray(fm.tools) ? fm.tools : String(fm.tools ?? '').split(',')).map((s) => s.trim()).filter(Boolean);

const providerSkillName = (p) => (p?.kind === 'plugin-skill' ? `${p.plugin.split('@')[0]}:${p.skill}` : p?.skill ?? null);

// Consistency of the registry with itself, the configuration and the agent
// files. Every problem is a sentence; an empty list means consistent.
export function validateRegistry(registry, { config, pluginDir = PLUGIN_DIR }) {
  const problems = [];
  const roles = new Set([...Object.keys(config.agents), 'orchestrator']);
  const ids = new Set();
  const files = {};
  for (const [role, a] of Object.entries(config.agents)) {
    const f = agentFile(a.agent, pluginDir);
    files[role] = existsSync(f) ? frontmatter(readFileSync(f, 'utf8')) : null;
    if (!files[role]) problems.push(`agent file for ${role} is missing`);
  }
  const preloads = {};
  for (const c of registry.capabilities ?? []) {
    if (!c.id || ids.has(c.id)) problems.push(`capability id ${c.id} is missing or repeated`);
    ids.add(c.id);
    if (!registry.sources?.[c.source]) problems.push(`${c.id}: unknown source ${c.source}`);
    if (!c.owner) problems.push(`${c.id}: no owner`);
    if (!MODES.includes(c.native)) problems.push(`${c.id}: unknown native mode ${c.native}`);
    if (!WHEN.includes(c.when)) problems.push(`${c.id}: unknown condition ${c.when}`);
    if (c.native === 'never' && !c.nativeWhyNot) problems.push(`${c.id}: native "never" needs nativeWhyNot`);
    if (c.adaptation && !existsSync(path.join(pluginDir, c.adaptation))) problems.push(`${c.id}: adaptation ${c.adaptation} does not exist`);
    if (['never', 'read'].includes(c.native) && !c.adaptation) problems.push(`${c.id}: needs an adaptation when the upstream cannot or may not run`);
    if (c.adaptation) {
      const head = readFileSync(path.join(pluginDir, c.adaptation), 'utf8').split('\n')[0];
      if (!/^<!-- .*(Adapted from|interpretation of).* -->$/i.test(head)) problems.push(`${c.id}: ${c.adaptation} must start with its attribution comment`);
    }
    for (const [profile, list] of Object.entries(c.roles ?? {})) {
      if (!config.profiles?.[profile]) problems.push(`${c.id}: unknown profile ${profile}`);
      for (const r of list) {
        if (!roles.has(r)) problems.push(`${c.id}: unknown role ${r}`);
        const native = !c.nativeRoles || c.nativeRoles.includes(r);
        const tools = files[r] ? agentTools(files[r]) : [];
        if (native && c.native === 'preload') (preloads[r] ??= new Set()).add(providerSkillName(c.provider));
        if (native && c.native === 'on-demand' && r !== 'orchestrator' && !tools.includes('Skill')) problems.push(`${c.id}: ${r} loads it with the Skill tool but its agent file does not allow Skill`);
        if (native && c.native === 'helper' && !tools.includes('Agent')) problems.push(`${c.id}: ${r} spawns helpers but its agent file does not allow Agent`);
      }
    }
  }
  // Preloads in the agent files and in the registry must match exactly.
  for (const [role, fm] of Object.entries(files)) {
    if (!fm) continue;
    const have = new Set(Array.isArray(fm.skills) ? fm.skills : []);
    const want = preloads[role] ?? new Set();
    for (const s of have) if (!want.has(s)) problems.push(`${role} preloads ${s}, which no registry capability assigns to it`);
    for (const s of want) if (!have.has(s)) problems.push(`the registry preloads ${s} into ${role}, but its agent file does not`);
  }
  for (const n of registry.neverInvoke ?? []) if (!n.skill || !n.why) problems.push('neverInvoke entries need skill and why');
  return problems;
}

// Plugins a set of roles cannot do without: those whose skills are
// preloaded into one of the roles, or whose agents are their helpers. Every
// other provider is optional: the role uses the adaptation without it.
export function requiredPlugins(registry, profile, roles) {
  const out = new Map();
  for (const c of registry.capabilities) {
    if (!['preload', 'helper'].includes(c.native) || !c.provider?.plugin) continue;
    const rs = (c.roles?.[profile] ?? []).filter((r) => roles.includes(r) && (!c.nativeRoles || c.nativeRoles.includes(r)));
    if (!rs.length) continue;
    const id = c.provider.plugin;
    const market = registry.marketplaces?.[id.split('@')[1]] ?? null;
    const e = out.get(id) ?? { id, marketplace: market, for: [] };
    e.for.push(`${c.id} (${rs.join(', ')})`);
    out.set(id, e);
  }
  return [...out.values()];
}

export function optionalPlugins(registry) {
  const out = new Map();
  for (const c of registry.capabilities) {
    if (c.native === 'preload' || c.native === 'helper' || !c.provider?.plugin) continue;
    const id = c.provider.plugin;
    out.set(id, { id, marketplace: registry.marketplaces?.[id.split('@')[1]] ?? null, used: [...(out.get(id)?.used ?? []), c.id] });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// What is installed (cached)

export const claudeProfileDir = () => (process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude'));

const statKey = (p) => {
  try {
    const s = statSync(p);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return 'none';
  }
};

export function snapshotKey({ registrySha, profileDir, repoDir }) {
  return sha256([
    registrySha, profileDir, repoDir,
    statKey(path.join(profileDir, 'plugins', 'installed_plugins.json')),
    statKey(path.join(profileDir, 'settings.json')),
    statKey(path.join(profileDir, 'skills')),
    statKey(path.join(repoDir, '.claude', 'settings.json')),
    statKey(path.join(repoDir, '.claude', 'settings.local.json')),
  ].join('\n')).slice(0, 24);
}

function skillMeta(file) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const fm = frontmatter(text);
  return {
    path: file,
    bytes: Buffer.byteLength(text),
    modelInvocable: String(fm['disable-model-invocation'] ?? 'false') !== 'true',
    fork: fm.context === 'fork',
  };
}

// `list` stands in for the claude CLI (tests pass a fake).
export function installSnapshot(ctx, { list, registry, registrySha, profileDir = claudeProfileDir(), force = false } = {}) {
  const cacheFile = path.join(factoryPaths(ctx.factoryDir).cache, 'capabilities.json');
  const key = snapshotKey({ registrySha, profileDir, repoDir: ctx.repoDir });
  const cached = force ? null : readJson(cacheFile, null);
  if (cached?.key === key) return { snapshot: cached, cached: true, cacheFile };
  const installed = list(['plugin', 'list']);
  const here = installed.filter((p) => !p.projectPath || path.resolve(p.projectPath) === path.resolve(ctx.repoDir));
  const plugins = {};
  for (const p of here) {
    const prev = plugins[p.id];
    if (prev?.enabled && !p.enabled) continue;
    plugins[p.id] = { enabled: Boolean(p.enabled), installPath: p.installPath ?? null, version: p.version ?? null, scope: p.scope ?? null };
  }
  const skills = {};
  for (const c of registry.capabilities) {
    const pr = c.provider;
    if (pr?.kind === 'plugin-skill') {
      const e = plugins[pr.plugin];
      skills[`${pr.plugin.split('@')[0]}:${pr.skill}`] = e?.enabled && e.installPath ? skillMeta(path.join(e.installPath, 'skills', pr.skill, 'SKILL.md')) : null;
    } else if (pr?.kind === 'user-skill') {
      skills[pr.skill] = skillMeta(path.join(profileDir, 'skills', pr.skill, 'SKILL.md')) ?? skillMeta(path.join(ctx.repoDir, '.claude', 'skills', pr.skill, 'SKILL.md'));
    }
  }
  const snapshot = { version: 1, key, takenAt: new Date().toISOString(), profileDir, plugins, skills };
  // Cache only where the factory is set up: a read in another directory
  // leaves no file behind.
  if (!existsSync(ctx.factoryDir)) return { snapshot, cached: false, cacheFile: null };
  writeJsonAtomic(cacheFile, snapshot);
  return { snapshot, cached: false, cacheFile };
}

// ---------------------------------------------------------------------------
// Resolving for one run

function whenState(c, signals, optIns) {
  switch (c.when) {
    case 'always': return 'yes';
    case 'opt-in': return optIns.includes(c.optIn) ? 'yes' : 'no';
    case 'check-failure': return 'conditional';
    case 'revision': return signals.revision ? 'yes' : 'conditional';
    default: return signals[c.when] ? 'yes' : 'no';
  }
}

const CONDITION_TEXT = {
  'check-failure': 'only when a check fails for a reason you have not proved',
  revision: 'only in revision rounds, when you receive review findings',
};

// -> [{ id, role, mode, source, owner, ref, adaptation, inline, condition, reason }]
// mode: preload | skill | read | helper | adaptation | unavailable
export function resolveCapabilities(registry, { profile, roles, signals = {}, optIns = [], snapshot = null }) {
  const out = [];
  for (const c of registry.capabilities) {
    const capRoles = (c.roles?.[profile] ?? []).filter((r) => roles.includes(r));
    if (!capRoles.length) continue;
    const state = whenState(c, signals, optIns);
    if (state === 'no') continue;
    const skillKey = c.provider?.kind === 'plugin-skill' ? providerSkillName(c.provider) : c.provider?.skill;
    const meta = snapshot && skillKey ? snapshot.skills?.[skillKey] : null;
    const pluginOk = Boolean(c.provider?.plugin && snapshot?.plugins?.[c.provider.plugin]?.enabled);
    for (const role of capRoles) {
      const nativeAllowed = c.native !== 'never' && (!c.nativeRoles || c.nativeRoles.includes(role));
      let mode;
      let ref = null;
      let reason;
      if (nativeAllowed && c.native === 'preload') {
        mode = 'preload';
        ref = skillKey;
        reason = snapshot ? (meta || c.provider?.kind === 'bundled' ? 'preloaded by the agent file' : 'preloaded by the agent file, but not installed: Claude Code skips it') : 'preloaded by the agent file';
      } else if (nativeAllowed && c.native === 'on-demand' && meta && meta.modelInvocable && !meta.fork) {
        mode = 'skill';
        ref = skillKey;
        reason = 'installed and model-invocable';
      } else if (nativeAllowed && c.native === 'read' && meta) {
        mode = 'read';
        ref = meta.path;
        reason = 'installed; the Skill tool refuses it, so the role reads its SKILL.md as the upstream adapter instructs';
      } else if (nativeAllowed && c.native === 'helper' && pluginOk) {
        mode = 'helper';
        ref = (c.provider.agents ?? []).map((a) => `${c.provider.plugin.split('@')[0]}:${a}`).join(', ');
        reason = 'installed';
      } else if (c.adaptation) {
        mode = 'adaptation';
        ref = c.adaptation;
        reason = c.native === 'never' ? c.nativeWhyNot
          : !nativeAllowed ? 'this role uses the factory adaptation'
          : meta?.fork ? 'the installed skill runs as a forked subagent (fan-out), so the adaptation is used'
          : meta && !meta.modelInvocable ? 'the installed skill is user-invocable only'
          : snapshot ? 'the upstream is not installed' : 'installs were not checked for this profile';
      } else {
        mode = 'unavailable';
        reason = snapshot ? 'the upstream is not installed and there is no adaptation' : 'installs were not checked';
      }
      out.push({
        id: c.id, title: c.title, role, mode, source: c.source, owner: c.owner, ref,
        adaptation: c.adaptation ?? null, inline: c.inline !== false,
        condition: state === 'conditional' ? CONDITION_TEXT[c.when] : null,
        reason,
      });
    }
  }
  return out;
}

// The never-invoke list for a role that has the Skill or Agent tool.
export const neverInvoke = (registry) => (registry.neverInvoke ?? []).map((n) => n.skill);
