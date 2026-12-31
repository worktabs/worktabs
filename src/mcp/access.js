// Turns access written by Settings ("everything except these folders")
// into the per-folder scopes the tools check. It runs on every read, so a
// worktree or clone opened later is included without saving again.
const crypto = require('node:crypto');
const path = require('node:path');
const { mcpAgents } = require('../agents/providers');
const { parseLinuxPath } = require('../wsl/wsl');
const { excludedFolders, folderKey, realFolder } = require('./excluded-folders');
const { mapLimit, within } = require('../util');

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
 * @param {any} config the result of readGrants
 * @param {Map<string, import('./excluded-folders').Tab>} tabs
 * @param {boolean} [inProgress] whether work in progress may go on, rather than what a client may
 *   see or start: they differ while an exclusion is looked up (excluded-folders.js)
 */
function expandGrants(config, tabs, excluded = excludedFolders, inProgress = false) {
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
    const out = excluded.excludes(client.id, access.exclude, tabs.values(), inProgress);
    return { ...client, workspaces: folders.filter(folder => !out(byFolder.get(folder)))
      .map(folder => ({ folder, alias: names.get(folder), actions: [...actions], conversations: '*', ...providers })) };
  }) };
}

/**
 * Waits a moment for the lookups of these clients' exclusions, which reading the grants only starts.
 * @param {any[] | undefined} clients @param {Map<string, import('./excluded-folders').Tab>} tabs
 */
const settleGrants = (clients = [], tabs, excluded = excludedFolders) =>
  excluded.settle(clients.flatMap(client => client.access?.exclude ?? []), tabs.values());

/**
 * What Settings offers to exclude: known repositories, open folders that are
 * not in one, and anything already excluded, even if it is gone now. `paths`
 * has every spelling known for an item.
 * @param {{ path: string, git?: boolean }[]} known
 * @param {Map<string, import('./excluded-folders').Tab>} tabs
 * @param {string[]} exclude
 */
async function exclusionTargets(known, tabs, exclude, excluded = excludedFolders) {
  /** @typedef {{ path: string, name: string, kind: 'repository' | 'folder' | 'other', open: number, paths: string[] }} Target */
  /** @type {Map<string, Target>} by each name it has */
  const items = new Map();
  /** @param {string} folder @param {Target['kind']} kind @param {Iterable<string>} [keys] */
  const add = (folder, kind, keys = [folderKey(folder)]) => {
    const names = [...keys];
    const item = names.map(name => items.get(name)).find(Boolean) ??
      { path: folder, name: path.basename(folder) || folder, kind, open: 0, paths: [] };
    if (!item.paths.includes(folder)) item.paths.push(folder);
    for (const name of names) if (!items.has(name)) items.set(name, item);
    return item;
  };
  const repositories = known.filter(item => item.git && path.isAbsolute(item.path)).map(item => item.path);
  await excluded.settle(exclude, tabs.values(), 3000);
  // A drive that does not answer leaves the spelling as it is. Folders in WSL and on SSH hosts are
  // not looked up, which could start a distribution or a connection.
  const real = await mapLimit(repositories, 16, folder =>
    parseLinuxPath(folder) ? null : within(realFolder(folder).catch(() => null), 2000, null));
  repositories.forEach((folder, i) => add(folder, 'repository', [...excluded.keysOf(folder), ...(real[i] ? [folderKey(real[i])] : [])]));
  for (const tab of tabs.values()) {
    if (tab.repo) add(tab.repo, 'repository').open++;
    // Worktabs keeps null for a folder outside Git.
    else if (tab.repo !== undefined && path.isAbsolute(tab.folder)) add(tab.folder, 'folder').open++;
  }
  for (const folder of exclude) add(folder, 'other', excluded.keysOf(folder));
  return [...new Set(items.values())].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

module.exports = { expandGrants, exclusionTargets, presetActions, settleGrants };
