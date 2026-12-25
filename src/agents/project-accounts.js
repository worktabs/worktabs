const fs = require('node:fs');
const path = require('node:path');
const { t } = require('../i18n');
const { AGENTS } = require('./agents');
const { resolveAgentCli } = require('./agent-cli');
const { projectKey } = require('./account-profiles');
const { runAt, runGit, hostPath } = require('../commands');
const { repositoryOf, repoRoot } = require('../repos/worktrees');
const { parseSshPath } = require('../wsl/ssh');
const { parseWslPath, wslDistro } = require('../wsl/wsl');

const PROVIDERS = {
  claude: { home: 'CLAUDE_CONFIG_DIR', conflicts: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL'] },
  codex: { home: 'CODEX_HOME', conflicts: ['CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL'] },
};

function conflict() {
  return new Error(t('An authentication setting in the environment conflicts with the selected account. Clear it and restart before continuing.'));
}

// Check both the WSL agent environment and the login shell used by suggestions.
// The shell returns only a directory or a marker, never the variable values.
async function wslHome(name, keys) {
  const distro = wslDistro(name);
  const flags = keys.map(key => '${' + key + ':+set}').join('');
  const script = 'if [ -n "' + flags + '" ]; then printf conflict; else printf %s "$HOME"; fi';
  const homes = await Promise.all([false, true].map(shellEnv =>
    distro.exec('sh', ['-c', script], { shellEnv, timeout: 10000 })));
  if (homes.includes('conflict')) throw conflict();
  if (homes[0] !== homes[1] || !homes[0].startsWith('/') || /[\r\n]/.test(homes[0])) {
    throw new Error(t('Could not confirm the WSL home for this account.'));
  }
  return homes[0];
}

// A folder's Git metadata can point at another repository. Verify the root
// against that repository's own list before exposing a named client home.
async function registeredWorktree(repo, folder) {
  const wsl = parseWslPath(repo);
  if (wsl?.distro.toLowerCase() !== parseWslPath(folder)?.distro.toLowerCase()) return false;
  const paths = wsl ? path.posix : path;
  const canonical = async dir => wsl
    ? (await runAt(repo, 'realpath', ['-e', '--', dir])).replace(/\n$/, '')
    : fs.promises.realpath(dir);
  const [root, list] = await Promise.all([repoRoot(folder), runGit(repo, ['worktree', 'list', '--porcelain', '-z'])]);
  if (!root || wsl?.distro.toLowerCase() !== parseWslPath(root)?.distro.toLowerCase()) return false;
  const [main, top, opened] = await Promise.all([repo, root, folder].map(dir => canonical(hostPath(dir))));
  const relative = paths.relative(top, opened);
  if (paths.isAbsolute(relative) || relative.split(paths.sep)[0] === '..') return false;
  const roots = list.split('\0\0').map(block => {
    const [first, ...fields] = block.split('\0');
    if (!first.startsWith('worktree ') || fields.includes('bare') || fields.some(key => key.startsWith('prunable'))) return '';
    return paths.normalize(first.slice('worktree '.length));
  });
  return roots[0] === main && roots.includes(top);
}

async function signedIn(folder, agent, env, extensionsDir) {
  const binary = await resolveAgentCli(folder, agent, { extensionsDir });
  const args = agent === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'];
  const output = await runAt(folder, binary, args, 15000, { shellEnv: true, input: '', env });
  // Codex reports status on stderr and uses a nonzero exit when signed out.
  return agent === 'codex' || JSON.parse(output).loggedIn === true;
}

function createProjectAccounts({ dataDir, profiles, openTabs, busy, warn, extensionsDir = '',
  env = process.env, linuxHome = wslHome, checkLogin = signedIn, member = registeredWorktree,
  makeLinuxDir = (distro, dir) => wslDistro(distro).exec('mkdir', ['-p', '-m', '700', '--', dir]) }) {
  const providers = Object.keys(PROVIDERS);

  async function environment(repo, folder, selected) {
    if (!await member(repo, folder).catch(() => false)) {
      throw new Error(t('Could not verify this worktree. Open a registered worktree of the project to use its account.'));
    }
    const wsl = parseWslPath(folder);
    const keys = selected.flatMap(p => PROVIDERS[p.agent].conflicts);
    let root;
    if (wsl) {
      const home = await linuxHome(wsl.distro, keys);
      root = path.posix.join(home, '.worktabs', 'agent-profiles');
    } else {
      if (Object.keys(env).some(k => env[k] && keys.includes(k.toUpperCase()))) throw conflict();
      root = path.join(dataDir, 'agent-profiles');
    }
    const overrides = {};
    for (const profile of selected) {
      const home = (wsl ? path.posix : path).join(root, profile.id);
      if (wsl) await makeLinuxDir(wsl.distro, home);
      else await fs.promises.mkdir(home, { recursive: true, mode: 0o700 });
      overrides[PROVIDERS[profile.agent].home] = home;
    }
    return overrides;
  }

  function label(repo, agent = '') {
    const names = profiles.labels(repo);
    if (!Object.keys(names).length) return '';
    if (agent) return AGENTS[agent].label + ' · ' + (names[agent] || t('Default'));
    return providers.filter(a => names[a]).map(a => AGENTS[a].short + ' · ' + names[a]).join('   /   ');
  }

  async function tabOptions(tab) {
    if (parseSshPath(tab.folder) || !profiles.hasAssignments()) return {};
    if (!tab.repo) {
      if (tab.outsideGit && !Object.values(profiles.selection(tab.folder)).some(Boolean)) return {};
      throw new Error(t('Could not identify the repository. Check its account assignment before opening this tab.'));
    }
    const selected = providers.map(a => profiles.resolve(tab.repo, a)).filter(Boolean);
    if (!selected.length) return {};
    const accountLabel = label(tab.repo);
    const accountEnv = await environment(tab.repo, tab.folder, selected);
    return {
      accountEnv, accountLabel,
      accountIds: Object.fromEntries(providers.map(a => [a, selected.find(p => p.agent === a)?.id || ''])),
      accountNames: Object.fromEntries(selected.map(p => [p.agent, p.name])),
    };
  }

  async function suggestionEnv(folder, agent) {
    if (parseSshPath(folder) || !profiles.hasAssignments()) return;
    const { repo } = await repositoryOf(folder);
    if (!repo || projectKey(repo) !== projectKey(folder)) {
      throw new Error(t('Could not confirm the project for this suggestion. Enter a branch name manually.'));
    }
    const profile = profiles.resolve(repo, agent);
    if (!profile) return;
    const overrides = await environment(repo, folder, [profile]);
    const ready = await checkLogin(folder, agent, overrides, extensionsDir).catch(() => false);
    if (!ready || profiles.resolve(repo, agent)?.id !== profile.id) {
      throw new Error(t('Sign in to {agent} in a tab using “{name}” or enter a branch name manually.',
        { agent: AGENTS[agent].label, name: profile.name }));
    }
    return overrides;
  }

  function requireClosed(matches) {
    // Until Git answers, the opening tab could belong to the affected project.
    const affected = tab => !parseSshPath(tab.folder) && (tab.repo ? matches(tab.repo) : !tab.outsideGit);
    if (busy() || [...openTabs()].some(affected)) {
      throw new Error(t('Close the affected project tabs and worktree dialog before changing accounts. Reopen the project to sign in.'));
    }
  }

  function edit(change) {
    try {
      if (change?.action === 'rename' || change?.action === 'remove') {
        requireClosed(repo => Object.values(profiles.selection(repo)).includes(change.id));
      }
      return { profiles: profiles.edit(change) };
    } catch (error) {
      return { error: error.message };
    }
  }

  function menu(repo) {
    if (parseSshPath(repo)) return [];
    let all, selection;
    try {
      all = profiles.list();
      selection = profiles.selection(repo);
    } catch (error) {
      return [{ label: t('Project accounts'), click: () => warn(error.message) }];
    }
    const submenu = [];
    for (const agent of providers) {
      const items = all.filter(p => p.agent === agent);
      const current = selection[agent];
      if (!items.length && !current) continue;
      /** @type {Array<{ type: string, label: string, checked: boolean, enabled?: boolean, click?: Function }>} */
      const choices = [{ id: '', name: t('Default') }, ...items].map(({ id, name }) => ({
        type: 'radio', label: name.replaceAll('&', '&&'), checked: current === id,
        click: async () => {
          if (current === id) return;
          try {
            const result = await repositoryOf(repo);
            if (projectKey(result.repo) !== projectKey(repo)) {
              throw new Error(t('Choose the main repository in Projects to change accounts.'));
            }
            requireClosed(other => projectKey(other) === projectKey(repo));
            profiles.assign(repo, agent, id);
          } catch (error) {
            warn(error.message);
          }
        },
      }));
      if (current && !items.some(p => p.id === current)) {
        choices.unshift({ type: 'radio', label: t('Choose an account'), checked: true, enabled: false });
      }
      submenu.push({ label: AGENTS[agent].label, submenu: choices });
    }
    return submenu.length ? [{ label: t('Project accounts'), submenu }] : [];
  }

  return { tabOptions, suggestionEnv, label, menu, edit };
}

module.exports = { createProjectAccounts };
