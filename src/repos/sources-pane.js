// What the Locations pane in Settings reads and changes (#367): the sources in repoSources
// (this machine's ghq roots, WSL distributions, SSH hosts) and ghq's roots here, and below them
// (#484) the repositories added by hand (repos), the owners hidden from "Repositories not
// cloned" (hiddenGithubOwners), that section itself (unclonedRepos) and githubHosts. The settings
// file stays the storage. The native folder picker, the commands and the reads are injected, so
// the tests run it without Electron.
const fs = require('fs');
const os = require('os');
const { t } = require('../i18n');
const { run: runCommand } = require('../commands');
const { oneLine } = require('../util');
const { readGhqSettings, reposUnder, resolveGhqRoots } = require('./ghq-roots');
const { applyLocationChanges, applySourceChoices, sourcesView } = require('./repo-sources');

// git's exit code for an option it does not know: --fixed-value came with git 2.37.
const UNKNOWN_OPTION = 129;

/**
 * @param {{
 *   config: { repoSources: any[], ignoredRepoSources: string[], repos?: unknown[], hiddenGithubOwners?: string[], unclonedRepos?: boolean, githubHosts?: unknown[] },
 *   saveConfig: (config: any, keys: string[]) => void,
 *   repos: () => { path: string, sources: string[] }[],
 *   listDistros: () => Promise<{ names: string[] | null, error: any }>,
 *   sshHosts: () => string[],
 *   hasGhq: () => Promise<boolean>,
 *   showOpenDialog: (options: any) => Promise<{ canceled: boolean, filePaths: string[] }>,
 *   changed: (keys: string[]) => void,
 *   settings?: () => Promise<import('./ghq-roots').GhqSettings>,
 *   run?: typeof runCommand,
 *   log?: (line: string) => void,
 *   platform?: string,
 *   home?: string,
 *   exists?: (folder: string) => boolean,
 * }} deps
 */
function createSourcesPane({ config, saveConfig, repos, listDistros, sshHosts, hasGhq, showOpenDialog, changed,
  settings = () => readGhqSettings(), run = runCommand, log = () => {}, platform = process.platform, home = os.homedir(), exists = fs.existsSync }) {
  // The names the pane was last offered: a Save takes no other distribution or host.
  /** @type {{ distros: string[], hosts: string[] } | null} */
  let offered = null;
  // The folder last picked with "Add a root…": the only one "Add root" writes.
  let picked = null;
  const key = (p) => (platform === 'win32' ? p.toLowerCase() : p);

  // A root as resolveGhqRoots keeps it (~ expanded, no slash at the end), or null when it is not
  // absolute.
  const rootOf = (value) => {
    const resolved = resolveGhqRoots({ envRoot: '', configRoots: [value], urlRoots: [], home }, platform);
    return resolved.configured ? resolved.primary : null;
  };

  async function readRoots() {
    try {
      const found = await settings();
      const resolved = resolveGhqRoots(found, platform);
      const all = [...resolved.roots, ...resolved.urlRoots];
      const local = repos().filter((repo) => repo.sources.includes('ghq')).map((repo) => repo.path);
      const counts = reposUnder(all, local, platform);
      return {
        from: found.envRoot ? 'env' : resolved.configured ? 'config' : 'default',
        rows: all.map((root, i) => ({ path: root, primary: i === 0, count: counts[i] })),
      };
    } catch (error) {
      log(`ghq.root: ${oneLine(error)}`);
      return { error: t("Could not read ghq.root from git's settings.") };
    }
  }

  // Everything the pane shows. The reads go on at once; none starts a WSL distribution or
  // connects to an SSH host.
  async function state() {
    const [distros, roots, ghq] = await Promise.all([
      platform === 'win32' ? listDistros() : null,
      readRoots(),
      hasGhq().catch(() => false),
    ]);
    let hosts = [];
    try {
      hosts = sshHosts();
    } catch (error) {
      log(`ssh config: ${oneLine(error)}`);
    }
    // Without WSL, wsl.exe fails at once with no names: nothing to list, nothing wrong. Only a
    // wsl.exe that did not answer leaves the distributions unknown.
    const installed = distros ? distros.names : null;
    const view = sourcesView({ ...config, installed, sshHosts: hosts, repos: repos(), platform });
    offered = { distros: view.wsl ? view.wsl.distros.map(({ name }) => name) : [], hosts: view.ssh.map(({ alias }) => alias) };
    const strings = (list) => (Array.isArray(list) ? list.filter((entry) => typeof entry === 'string') : []);
    return {
      platform,
      ghq,
      view,
      roots,
      repos: strings(config.repos),
      hiddenOwners: strings(config.hiddenGithubOwners),
      uncloned: config.unclonedRepos !== false,
      githubHosts: strings(config.githubHosts),
      wslError: distros && !distros.names ? oneLine(distros.error || t('wsl.exe did not answer.')) : null,
    };
  }

  // Save in Settings, with only the rows the user changed (`choices`) and the changes to the
  // lists below them (`lists`, checkedLocationChanges). Writes only the keys that change, in one
  // write, then tells which (`changed`) so that the side bar shows them. A write that fails
  // changes nothing and throws.
  function save(choices, lists = null) {
    /** @type {Record<string, unknown>} */
    const next = {};
    const same = (a, b) => a.length === b.length && a.every((entry, i) => entry === b[i]);
    if (offered && choices) {
      const sources = applySourceChoices(config, choices, offered);
      if (!same(sources.repoSources, config.repoSources) || !same(sources.ignoredRepoSources, config.ignoredRepoSources)) Object.assign(next, sources);
    }
    if (lists) Object.assign(next, applyLocationChanges(config, lists, (host) => new Error(t('{host} is not a host name.', { host }))));
    const keys = Object.keys(next);
    if (!keys.length) return;
    saveConfig({ ...config, ...next }, keys);
    Object.assign(config, next);
    changed(keys);
  }

  // "Add a root…": the folder picker, then the command "Add root" will run, for the pane to show
  // before it runs. GHQ_ROOT replaces ghq.root, so a root added there would change nothing.
  async function browseRoot() {
    const found = await settings();
    if (found.envRoot) return { error: t('GHQ_ROOT is set, so ghq.root is not used.') };
    const result = await showOpenDialog({ title: t('Add a root'), properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const root = rootOf(result.filePaths[0]);
    if (!root) return { canceled: true };
    picked = root;
    return { root, command: `git config --global --add ghq.root ${root}` };
  }

  const getAll = () => run('git', ['config', '--global', '--get-all', 'ghq.root'], 15000, { cwd: home }).catch((error) => {
    if (error.code === 1) return '';
    throw error;
  });

  // "Add root": the picked folder becomes the last ghq.root in git's global settings, so that it
  // is the primary root and new clones go there. The other roots stay; nothing is moved. A root
  // already in the global settings is taken out first (git 2.37 and later), so that it is not
  // listed twice; an older git just adds it again, which ghq reads the same way. With no ghq.root
  // yet, ghq reads ~/ghq; once one is set it no longer does, so an existing ~/ghq is set first to
  // keep its repositories listed. git puts the value in the global file's [ghq] section when it
  // has one, so a ghq.root in a file included after that section still comes last: the reply then
  // says which file keeps the primary root (`warning`), rather than claiming the change.
  async function addRoot(root) {
    if (!picked || typeof root !== 'string' || key(root) !== key(picked)) throw new Error(t('Pick the folder with "Add a root…" first.'));
    const found = await settings();
    if (found.envRoot) throw new Error(t('GHQ_ROOT is set, so ghq.root is not used.'));
    const resolved = resolveGhqRoots(found, platform);
    if (!(resolved.configured && key(resolved.primary) === key(root))) {
      const listed = (await getAll()).split(/\r?\n/).filter((value) => value.trim());
      const same = [...new Set(listed.filter((value) => rootOf(value) && key(rootOf(value)) === key(root)))];
      for (const value of same) {
        try {
          await run('git', ['config', '--global', '--fixed-value', '--unset-all', 'ghq.root', value], 15000, { cwd: home });
        } catch (error) {
          if (error.code !== UNKNOWN_OPTION) throw error;
          log(`ghq.root: git has no --fixed-value; ${value} stays listed twice`);
          break;
        }
      }
      if (!resolved.configured && key(resolved.primary) !== key(root) && exists(resolved.primary)) {
        await run('git', ['config', '--global', '--add', 'ghq.root', resolved.primary], 15000, { cwd: home });
        log(`ghq.root: added ${resolved.primary}, read until now as the default`);
      }
      await run('git', ['config', '--global', '--add', 'ghq.root', root], 15000, { cwd: home });
      log(`ghq.root: added ${root}`);
    }
    picked = null;
    changed([]);
    const next = await state();
    const rows = 'rows' in next.roots ? next.roots.rows : [];
    if (!rows.length || key(rows[0].path) === key(root)) return next;
    return { ...next, warning: t('{path} was added, but ghq.root in {file} comes after it, so new clones still go to {primary}. Change it there.', { path: root, file: await lastRootFile(), primary: rows[0].path }) };
  }

  // The file that sets the last ghq.root git reads (`--show-origin`), for the warning above.
  async function lastRootFile() {
    const out = await run('git', ['config', '--show-origin', '--get-all', 'ghq.root'], 15000, { cwd: home }).catch(() => '');
    const last = String(out).split(/\r?\n/).filter((line) => line.trim()).pop() || '';
    return /^file:(.*?)\t/.exec(last)?.[1] || t("git's settings");
  }

  return { state, save, browseRoot, addRoot };
}

module.exports = { createSourcesPane };
