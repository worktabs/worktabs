const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { t } = require('../i18n');
const { replaceFileSync } = require('../replace-file');
const { parseLinuxPath, windowsPath } = require('../wsl/wsl');
const { PROVIDERS, providerOf } = require('./providers');

/** @typedef {{id: string, agent: string, name: string}} Profile */
/** @typedef {{enabled?: boolean, profiles: Profile[], assignments: Record<string, Record<string, string>>}} Accounts */

function projectKey(repo) {
  if (!repo) return '';
  const linux = parseLinuxPath(repo);
  if (linux) {
    const distro = linux.distro.toLowerCase();
    if (distro.startsWith('ssh:')) return windowsPath(distro, linux.path);
    // Only the distribution is case insensitive. The path belongs to Linux.
    return '//wsl.localhost/' + distro + linux.path;
  }
  if (process.platform === 'win32' || /^[a-z]:[\\/]/i.test(repo)) return path.win32.resolve(repo).toLowerCase();
  return path.resolve(repo);
}

// Whether the agent has accounts to choose from.
const isAgent = (agent) => Boolean(providerOf(agent)?.accounts);
const isId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
const isName = (name) => typeof name === 'string' && name.trim() && name.length <= 40 && !/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(name);

function validAccounts({ profiles, assignments, enabled }) {
  if (enabled !== undefined && typeof enabled !== 'boolean') return false;
  if (!Array.isArray(profiles) || !assignments || typeof assignments !== 'object' || Array.isArray(assignments)) return false;
  const agents = new Map();
  const aliases = new Set();
  for (const profile of profiles) {
    if (Object.keys(profile).length !== 3) return false;
    const { id, name, agent } = profile;
    if (!isId(id) || !isAgent(agent) || !isName(name) || name !== name.trim() || agents.has(id)) return false;
    const alias = agent + '/' + name.toLowerCase();
    if (aliases.has(alias)) return false;
    aliases.add(alias);
    agents.set(id, agent);
  }
  for (const [repo, selection] of Object.entries(assignments)) {
    if (!repo || repo !== projectKey(repo) || !Object.keys(selection).length) return false;
    for (const [agent, id] of Object.entries(selection)) {
      if (!isAgent(agent) || !isId(id) || (agents.has(id) && agents.get(id) !== agent)) return false;
    }
  }
  return true;
}

/** @param {{ dataDir: string }} options */
function createAccountProfiles({ dataDir }) {
  const dir = path.join(dataDir, 'account-assignments');
  const file = path.join(dir, 'profiles.json');
  let initialized = false;

  // The directory marks first use. A lost or unreadable file after that must
  // never make work projects silently start with the default sign-in.
  /** @returns {Accounts} */
  function read() {
    try {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat && !initialized) return { enabled: false, profiles: [], assignments: {} };
      initialized = true;
      if (stat?.isDirectory() && fs.lstatSync(file).isFile()) {
        const state = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (validAccounts(state)) return state;
      }
    } catch {}
    throw new Error(t('Cannot read account assignments. Restore profiles.json before using agents.'));
  }

  function save(state) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      replaceFileSync(file, JSON.stringify(state, null, 2) + '\n');
      initialized = true;
    } catch {
      throw new Error(t('Cannot save account assignments.'));
    }
  }

  // The first development builds had no switch. Keep their existing sign-ins.
  function enabled() {
    const state = read();
    return state.enabled !== false || Object.keys(state.assignments).length > 0;
  }

  function setEnabled(value) {
    if (typeof value !== 'boolean') throw new Error(t('Invalid setting.'));
    const state = read();
    if (!value && Object.keys(state.assignments).length) {
      throw new Error(t('Choose Default for all projects before turning off multiple accounts.'));
    }
    if (value !== state.enabled) save({ ...state, enabled: value });
    return value ? state.profiles : undefined;
  }

  function edit(change) {
    const state = read();
    const { profiles } = state;
    const { action, id } = change || {};
    const profile = profiles.find((item) => item.id === id);
    if (action === 'remove' && profile) {
      // Keep references to the old ID so even reusing the name requires an explicit choice.
      state.profiles = profiles.filter((item) => item.id !== id);
    } else if (action === 'add' || (action === 'rename' && profile)) {
      const agent = action === 'add' ? change.agent : profile.agent;
      const name = typeof change.name === 'string' ? change.name.trim() : '';
      if (!isAgent(agent) || !isName(name)) throw new Error(t('Enter an account name between 1 and 40 characters.'));
      const reserved = ['Default', t('Default'), 'Choose an account', t('Choose an account')];
      if (reserved.some((item) => item.toLowerCase() === name.toLowerCase()) ||
          profiles.some((item) => item.agent === agent && item.name.toLowerCase() === name.toLowerCase() &&
            (action === 'add' || item.id !== id))) {
        throw new Error(t('Choose another account name. This name is already in use.'));
      }
      if (action === 'add') profiles.push({ id: randomUUID(), agent, name });
      else profile.name = name;
    } else {
      throw new Error(t('Choose an account'));
    }
    save(state);
    return state.profiles;
  }

  /** @param {Accounts} state @param {string} repo */
  function selected(state, repo) {
    const defaults = Object.fromEntries(Object.keys(PROVIDERS).filter(isAgent).map((agent) => [agent, '']));
    return { ...defaults, ...state.assignments[projectKey(repo)] };
  }

  function assign(repo, agent, id) {
    const state = read();
    if (typeof repo !== 'string' || (!path.isAbsolute(repo) && !path.win32.isAbsolute(repo) && !parseLinuxPath(repo)) ||
        !isAgent(agent) || (id !== '' && !state.profiles.some((item) => item.id === id && item.agent === agent))) {
      throw new Error(t('Choose an account'));
    }
    const key = projectKey(repo);
    const current = state.assignments[key] || {};
    if ((current[agent] || '') !== id) {
      if (id) current[agent] = id;
      else delete current[agent];
      if (Object.keys(current).length) state.assignments[key] = current;
      else delete state.assignments[key];
      save(state);
    }
    return selected(state, repo);
  }

  function resolve(repo, agent) {
    if (!isAgent(agent)) throw new Error(t('Choose an account'));
    const state = read();
    const id = selected(state, repo)[agent];
    if (!id) return null;
    const profile = state.profiles.find((item) => item.id === id && item.agent === agent);
    if (!profile) throw new Error(t('Choose an account for this project before starting the agent.'));
    return profile;
  }

  function labels(repo) {
    const { profiles, assignments } = read();
    /** @type {Record<string, string>} */
    const result = {};
    for (const [agent, id] of Object.entries(assignments[projectKey(repo)] || {})) {
      result[agent] = profiles.find((item) => item.id === id)?.name ?? t('Choose an account');
    }
    return result;
  }

  return {
    enabled, setEnabled,
    list: () => read().profiles,
    selection: (repo) => selected(read(), repo),
    hasAssignments: () => Object.keys(read().assignments).length > 0,
    edit, assign, labels, resolve,
  };
}

module.exports = { createAccountProfiles, projectKey };
