// Turns access written by Settings ("everything except these folders")
// into the per-folder scopes the tools check. It runs on every read, so a
// worktree or clone opened later is included without saving again.
const crypto = require('node:crypto');
const path = require('node:path');
const { mcpAgents } = require('../agents/providers');

const presetActions = {
  view: ['list_workspaces', 'list_conversations'],
  send: ['list_workspaces', 'list_conversations', 'send_message'],
  // Starts a conversation in any granted folder, with either provider, and gets its report back.
  // Creates a branch and worktree, named by the agent, from a granted repository. Only for the
  // agents Worktabs launched, whose parent conversation it knows (grants.js).
  delegate: ['list_workspaces', 'list_conversations', 'send_message', 'start_conversation', 'return_events', 'create_worktree'],
};

/** @param {string} folder */
function baseAlias(folder) {
  const base = folder.split(/[\\/]+/).filter(Boolean).pop() || 'workspace';
  return base.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'workspace';
}

/**
 * Aliases depend only on a folder and the folders open with it. Two open
 * folders with the same name both get a suffix from their path, so neither
 * borrows the other's alias.
 * @param {string[]} folders
 */
function aliases(folders) {
  const counts = new Map();
  for (const folder of folders) counts.set(baseAlias(folder), (counts.get(baseAlias(folder)) || 0) + 1);
  return new Map(folders.map(folder => {
    const base = baseAlias(folder);
    if (counts.get(base) === 1) return [folder, base];
    return [folder, base + '-' + crypto.createHash('sha256').update(folder).digest('hex').slice(0, 8)];
  }));
}

/**
 * A tab is shown unless its folder or its repository is excluded. While there
 * are exclusions, a tab whose repository is unknown stays out: one not looked
 * up yet, or one with no repository unless Git said it is in none (a failed
 * lookup could hide a worktree of an excluded repository).
 * @param {{ folder: string, repo?: string | null, outsideGit?: boolean }} tab
 * @param {string[]} exclude
 */
function excluded(tab, exclude) {
  if (!exclude.length) return false;
  if (exclude.includes(tab.folder)) return true;
  if (tab.repo) return exclude.includes(tab.repo);
  return tab.outsideGit !== true;
}

/**
 * @param {any} config the result of readGrants
 * @param {Map<string, { folder: string, repo?: string | null, outsideGit?: boolean }>} tabs
 */
function expandGrants(config, tabs) {
  if (!config || !config.clients.some(client => client.access)) return config;
  const folders = [...new Set([...tabs.values()].map(tab => tab.folder))]
    .filter(folder => typeof folder === 'string' && path.isAbsolute(folder)).sort();
  const names = aliases(folders);
  const byFolder = new Map([...tabs.values()].map(tab => [tab.folder, tab]));
  return { ...config, clients: config.clients.map(client => {
    if (!client.access) return client;
    // `access` stays on the client: its tools must not depend on which tabs are open when a
    // client first lists them.
    const { access } = client;
    const actions = presetActions[/** @type {keyof typeof presetActions} */ (access.preset)];
    const providers = actions.includes('start_conversation') ? { providers: mcpAgents() } : {};
    return { ...client, workspaces: folders.filter(folder => !excluded(byFolder.get(folder), access.exclude))
      .map(folder => ({ folder, alias: names.get(folder), actions: [...actions], conversations: '*', ...providers })) };
  }) };
}

/**
 * What Settings offers to exclude: known repositories, open folders that are
 * not in one, and anything already excluded, even if it is gone now.
 * @param {{ path: string, git?: boolean }[]} known
 * @param {Map<string, { folder: string, repo?: string | null, outsideGit?: boolean }>} tabs
 * @param {string[]} exclude
 */
function exclusionTargets(known, tabs, exclude) {
  /** @type {Map<string, { path: string, name: string, kind: 'repository' | 'folder' | 'other', open: number }>} */
  const items = new Map();
  const add = (/** @type {string} */ folder, /** @type {'repository' | 'folder' | 'other'} */ kind) => {
    if (!items.has(folder)) items.set(folder, { path: folder, name: path.basename(folder) || folder, kind, open: 0 });
    return /** @type {{ open: number }} */ (items.get(folder));
  };
  for (const item of known) if (item.git && path.isAbsolute(item.path)) add(item.path, 'repository');
  for (const tab of tabs.values()) {
    if (tab.repo) add(tab.repo, 'repository').open++;
    // Worktabs keeps null for a folder outside Git.
    else if (tab.repo !== undefined && path.isAbsolute(tab.folder)) add(tab.folder, 'folder').open++;
  }
  for (const folder of exclude) add(folder, 'other');
  return [...items.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

module.exports = { expandGrants, exclusionTargets, presetActions, excluded };
