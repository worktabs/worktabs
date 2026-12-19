// Cloning the account's repositories, apart from Electron: where a repository can be cloned,
// cloning it (ghq, or git into ghq's layout), the dialog that asks for the root the first time,
// and putting the new repository in the list. Menus and the native folder picker stay in main.js
// and come in as `pickFolder`.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { t } = require('../i18n');
const { checkRoot, cloneDestination, cloneFailure, cloneRoots, firstRoot, hiddenOwnerName, isHiddenOwner, linuxPathOf, pathApi, placeOf, repoKey, rootChoices } = require('./clone');
const { gitMessage, runAt: runCommandAt } = require('../commands');
const { ghqRootsAt: readRootsAt } = require('./ghq-roots');
const { saveRepository } = require('./save-repository');
const { saveSourceChoice } = require('./repo-sources');
const { oneLine } = require('../util');
const { normalizeFolder, parseWslPath } = require('../wsl/wsl');
const { usableSources } = require('./worktrees');

function createCloneCoordinator({ config, saveConfig, repositories, cloning, dialogs, messageBox, pushState,
  sendRepos, refreshRepos, cloned, log, pickFolder, windowOpen, hasGhq, gitProtocol, cloneRepo, placeFolder,
  listDistros = async () => ({ names: [] }), platform = process.platform, exists = fs.existsSync, homedir = os.homedir,
  ghqRootsAt = readRootsAt, runAt = runCommandAt, makeFolder = (folder) => fs.promises.mkdir(folder, { recursive: true }),
  isFolder = undefined }) {
  // The repository of the accounts at `url` (an entry of ownedList), or null: the side bar names
  // it by its address, and only those GitHub listed are cloned.
  function ownedRepo(url) {
    const key = repoKey(url);
    return (key && repositories.owned.find((repo) => repoKey(repo.url) === key)) || null;
  }

  const isCloning = (repo) => cloning.has(repoKey(repo.url));

  // The WSL distributions installed (listDistros in wsl.js, without Docker Desktop's), as last
  // read by refreshDistros; empty until then and outside Windows.
  let installed = [];
  let distrosRead = null;

  // Reads the WSL distributions installed again, for clonePlaces. `wsl.exe -l -q` does not start
  // WSL. When wsl.exe does not answer in time, the last list is kept.
  function refreshDistros() {
    if (platform !== 'win32') return Promise.resolve(installed);
    if (!distrosRead) {
      distrosRead = listDistros()
        .then(({ names }) => { if (names) installed = names; })
        .catch((error) => log(`wsl: ${oneLine(error)}`))
        .then(() => { distrosRead = null; return installed; });
    }
    return distrosRead;
  }

  // Where a repository can be cloned: here, and on Windows every WSL distribution installed, and
  // those the list has repositories or ghq in (when wsl.exe could not be read). ghq and
  // repoSources do not decide it: without ghq a distribution must still be offered, and cloning
  // into a distribution not chosen chooses it (addClonedRepo).
  // [{ label, distro }], distro null for here.
  function clonePlaces() {
    const here = { label: platform === 'win32' ? 'Windows' : '', distro: null };
    if (platform !== 'win32') return [here];
    const distros = new Map(repositories.ghqDistros);
    for (const name of installed) if (!distros.has(name.toLowerCase())) distros.set(name.toLowerCase(), name);
    for (const repo of repositories.list || []) {
      const wsl = parseWslPath(repo.path);
      if (wsl && !distros.has(wsl.distro.toLowerCase())) distros.set(wsl.distro.toLowerCase(), wsl.distro);
    }
    const wsl = [...distros.values()].sort((a, b) => a.localeCompare(b));
    return [here, ...wsl.map((distro) => ({ label: `WSL: ${distro}`, distro }))];
  }

  // Leaves the owner's repositories out of the section (hiddenGithubOwners in config.json, where it
  // can be taken back).
  function hideOwner(host, owner) {
    if (!isHiddenOwner(config.hiddenGithubOwners, host, owner)) {
      config.hiddenGithubOwners.push(hiddenOwnerName(host, owner));
      // Only that key: see addRepository in main.js.
      saveConfig(config, ['hiddenGithubOwners']);
    }
    sendRepos();
  }

  // The listed repository whose remote is `repo`'s (by its address now, for one GitHub renamed or
  // moved), or null: a second clone of it would only be a duplicate to tell apart.
  function listedClone(repo) {
    const key = repoKey(repo.url);
    return (repositories.list || []).find((entry) => {
      const remote = repositories.remotes.get(entry.path.toLowerCase());
      return remote && [remote.url, remote.current].some((url) => url && repoKey(url) === key);
    }) || null;
  }

  // Clones `repo` at `place` (clonePlaces): with ghq where it is installed (ghq decides where),
  // else with git into ghq's layout under the root ghq would use there. Without a root chosen
  // there yet (no GHQ_ROOT or ghq.root), the dialog asks for one first.
  async function startClone(repo, place) {
    const key = repoKey(repo.url);
    if (cloning.has(key) || dialogs.has((dialog) => dialog.kind === 'clone')) return;
    const listed = listedClone(repo);
    if (listed) {
      messageBox({ type: 'info', message: t('{repo} is already cloned.', { repo: `${repo.owner}/${repo.name}` }), detail: listed.path });
      return;
    }
    const folder = placeFolder(place.distro);
    // At once: asking for ghq takes a moment for a distribution that is not running.
    cloning.add(key);
    pushState();
    if (await hasGhq(folder)) {
      cloneNow(repo, { folder, ghq: true });
      return;
    }
    const roots = await readRoots(repo, place.distro);
    if (roots && roots.configured) {
      cloneInto(repo, cloneDestination(roots.forUrl, true, repo), place.distro);
      return;
    }
    cloning.delete(key);
    pushState();
    if (roots) openCloneDialog(repo, place.distro, roots);
  }

  // The roots ghq would use where `distro` is (ghqRootsAt in ghq-roots.js), or null after saying
  // why they could not be read: taking a failed read for "no root" would ask for one again.
  async function readRoots(repo, distro) {
    try {
      return await ghqRootsAt(distro, repo.url);
    } catch (error) {
      log(`ghq.root${distro ? ` (WSL: ${distro})` : ''}: ${oneLine(error.message)}`);
      messageBox({ type: 'error', message: t("Could not read ghq.root from git's settings."), detail: oneLine(gitMessage(error)) });
      return null;
    }
  }

  // Clones `repo` into `dest` with git where `distro` is (null here). A git repository already
  // there joins the list as it is, as `ghq get` says "exists" and goes on; any other folder there
  // stops it.
  function cloneInto(repo, dest, distro) {
    const key = repoKey(repo.url);
    if (!exists(dest)) {
      cloneNow(repo, { dest, distro });
      return;
    }
    if (exists(pathApi(dest).join(dest, '.git'))) {
      addClonedRepo(normalizeFolder(dest), repo, { distro }).finally(() => {
        cloning.delete(key);
        pushState();
      });
      return;
    }
    cloning.delete(key);
    pushState();
    messageBox({ type: 'error', message: t('Could not clone {repo}.', { repo: `${repo.owner}/${repo.name}` }), detail: t('{path} already exists and is not a git repository', { path: dest }) });
  }

  // Clones `repo`, marked as being cloned meanwhile: with ghq where `folder` is, or with git into
  // `dest` where `distro` is (null here), over SSH or https as gh is set up there (gitProtocol in
  // github.js). The new repository joins the list at once (addClonedRepo). A failure shows what
  // ghq or git said.
  async function cloneNow(repo, { folder = null, ghq = false, dest = null, distro = null }) {
    const key = repoKey(repo.url);
    cloning.add(key);
    pushState();
    const place = ghq ? parseWslPath(folder)?.distro || null : distro;
    const at = ghq ? folder : placeFolder(distro);
    let ssh = false;
    let clonedFolder;
    try {
      ssh = (await gitProtocol(at, repo.host)) === 'ssh';
      clonedFolder = normalizeFolder(await cloneRepo(repo, { folder, ghq, ssh, dest, distro }));
    } catch (error) {
      cloning.delete(key);
      pushState();
      log(`clone ${repo.url}: ${oneLine(error.message)}`);
      messageBox(cloneFailure(error, repo, { ssh, ghq }));
      return;
    }
    try {
      await addClonedRepo(clonedFolder, repo, { distro: place });
    } finally {
      cloning.delete(key);
      pushState();
    }
  }

  // Puts a repository just cloned into the list, as one of the other repositories: shown at once,
  // with its remote known, so that its row goes from the section of those not cloned. The list
  // reads it when it reads ghq's roots there (repoSources), with ghq or without, which the clone
  // went under. A clone into a WSL distribution not chosen yet chooses it ("wsl:<distribution>",
  // saveSourceChoice), so that the repository keeps showing; when that cannot be saved, or here
  // without "ghq" in repoSources, it is added to config.repos, as "Add repository" does.
  // `distro`: where it was cloned (null here), as a folder of a distribution under /mnt is kept
  // as a Windows path. The side bar expands it to show its primary; the sources are read again
  // behind it.
  async function addClonedRepo(folder, repo, { distro = null }) {
    const sources = usableSources(config.repoSources || [], platform).map((source) => source.toLowerCase());
    let source = distro ? `wsl:${distro}` : 'ghq';
    if (distro && !sources.includes(source.toLowerCase())) {
      try {
        saveSourceChoice({ config, saveConfig }, source, true);
      } catch (error) {
        log(`repoSources: ${oneLine(error)}`);
        source = 'config';
      }
    } else if (!distro && !sources.includes('ghq')) source = 'config';
    if (source === 'config' && !await saveRepository(folder, { config, saveConfig, messageBox, cloned: true })) return;
    repositories.add(folder, source, { provider: 'github', url: repo.url, visibility: repo.visibility, current: null });
    cloned(folder);
    refreshRepos();
  }

  // The listed git repositories at a place ('' here, else a distribution's lowercase name), with
  // their remotes, as cloneRoots in clone.js takes them.
  function reposAt(place) {
    return (repositories.list || [])
      .filter((repo) => repo.git && placeOf(repo.path) === place)
      .map((repo) => ({ path: repo.path, url: repositories.remotes.get(repo.path.toLowerCase())?.url || null }));
  }

  // The distribution the clone dialog was opened for (null here), by the repository's address: the
  // dialog's options keep only what its page shows.
  let dialogDistro = { url: '', distro: null };

  // Asks for the root to clone `repo` under, in the distribution `distro` or here (null), in the
  // dialog for it (src/dialog/clone.js), once per place: the answer goes into git's ghq.root there.
  // It starts from the folder cloned into last before roots were asked for when that is a root in
  // ghq's layout (cloneRoot in config.json), else ~/ghq there; the roots the listed repositories
  // there are in can be picked. `roots`: ghqRootsAt's answer, read here when not given. The page
  // starts the clone (clone:start).
  async function openCloneDialog(repo, distro, roots = null) {
    if (!windowOpen() || dialogs.has((dialog) => dialog.kind === 'clone')) return;
    const read = roots || (await readRoots(repo, distro));
    if (!read || !windowOpen() || dialogs.has((dialog) => dialog.kind === 'clone')) return;
    const place = distro ? distro.toLowerCase() : '';
    dialogDistro = { url: repo.url, distro };
    const listed = cloneRoots(reposAt(place));
    const remembered = config.cloneRoot && placeOf(config.cloneRoot) === place ? config.cloneRoot : null;
    dialogs.open({
      kind: 'clone',
      url: repo.url,
      slug: `${repo.owner}/${repo.name}`,
      place: placeLabel(distro),
      root: read.configured ? read.forUrl : firstRoot(remembered, listed, read.primary),
      choices: rootChoices(listed, read.primary).slice(0, 10),
    });
  }

  const placeLabel = (distro) => (distro ? `WSL: ${distro}` : platform === 'win32' ? 'Windows' : '');

  // The dialog that asks for the root, when it is in front: what its page asks is done for it only.
  function cloneDialogInFront() {
    const current = dialogs.current;
    return current && current.kind === 'clone' ? current : null;
  }

  // The distribution the dialog in front was opened for (null here).
  function shownDistro(shown) {
    return dialogDistro.url === shown.url ? dialogDistro.distro : null;
  }

  // Whether the root written in the dialog can take the repository (checkRoot in clone.js):
  // { root and dest: as the app keeps them, distro: the WSL distribution the dialog is for (else
  // null), linux and rootLinux: their paths as git there sees them (else null), error }. The root
  // must be where the dialog was opened for, as its ghq.root goes into git's settings there: for
  // a distribution, a folder in it or on a Windows drive, which it sees under /mnt (the app keeps
  // \\wsl.localhost\<distro>\mnt\c as C:\, see windowsPath in wsl.js); here, not a folder in WSL.
  function checkCloneRoot(text) {
    const shown = cloneDialogInFront();
    const repo = shown && ownedRepo(shown.url);
    const none = { distro: null, linux: null, rootLinux: null };
    if (!repo) return { root: '', dest: '', ...none, error: t('This repository is no longer in the list') };
    const checked = checkRoot(text, repo, { exists, platform, ...(isFolder ? { isFolder } : {}) });
    if (checked.error) return { ...checked, ...none };
    const root = normalizeFolder(checked.root);
    const wsl = parseWslPath(root);
    const distro = shownDistro(shown);
    // A network share (\\server\share) has no path in a distribution to save or clone into.
    const elsewhere = distro ? (wsl ? wsl.distro.toLowerCase() !== distro.toLowerCase() : !/^[a-z]:[\\/]/i.test(root)) : wsl;
    if (elsewhere) {
      return { root, dest: checked.dest, ...none, error: t('Choose a folder in {place}', { place: placeLabel(distro) }) };
    }
    const dest = cloneDestination(root, true, repo);
    if (!distro) return { root, dest, ...none, error: null };
    return { root, dest, distro, linux: linuxPathOf(dest), rootLinux: linuxPathOf(root), error: null };
  }

  // The nearest folder above `p` (or `p` itself) that is there, for the folder picker to open in;
  // `fallback` when there is none.
  function existingFolder(p, fallback = homedir()) {
    let folder = p;
    for (let i = 0; i < 32 && folder; i += 1) {
      if (exists(folder)) return folder;
      const up = path.dirname(folder);
      if (up === folder) break;
      folder = up;
    }
    return fallback;
  }

  // "Browse…" in the dialog: picks the root: { root }, null when none was picked.
  async function browseCloneRoot(current) {
    const shown = cloneDialogInFront();
    const repo = shown && ownedRepo(shown.url);
    if (!repo) return { root: null };
    const text = typeof current === 'string' ? current.trim() : '';
    // With no folder written, a dialog for WSL starts in that distribution's /home, not here.
    const distro = shownDistro(shown);
    const start = distro ? existingFolder(path.win32.join(placeFolder(distro), 'home'), placeFolder(distro)) : homedir();
    const picked = await pickFolder({
      title: t('Root folder for repositories (ghq.root)'),
      defaultPath: text ? existingFolder(text, start) : start,
    });
    if (!picked || cloneDialogInFront() !== shown) return { root: null };
    return { root: normalizeFolder(picked) };
  }

  // "Save and clone" in the dialog: makes the root, adds it to ghq.root in git's global settings
  // where it is (git in the distribution for WSL), then clones into it. The root is made first so
  // that a folder that cannot be made is not left in git's settings. Resolves { error } when it
  // cannot, with nothing cloned; the page closes once the clone has started, and the row says it
  // is being cloned.
  async function cloneFromDialog(text) {
    const shown = cloneDialogInFront();
    const repo = shown && ownedRepo(shown.url);
    if (!repo) return { error: t('This repository is no longer in the list') };
    if (isCloning(repo)) return { error: t('This repository is being cloned') };
    const checked = checkCloneRoot(text);
    if (checked.error) return checked;
    const key = repoKey(repo.url);
    const at = placeFolder(checked.distro);
    cloning.add(key);
    pushState();
    const stop = (error) => {
      cloning.delete(key);
      pushState();
      return { error };
    };
    try {
      if (checked.rootLinux) await runAt(at, 'mkdir', ['-p', '--', checked.rootLinux]);
      else await makeFolder(checked.root);
    } catch (error) {
      return stop(t('Could not create {path}: {message}', { path: checked.root, message: oneLine(gitMessage(error)) }));
    }
    try {
      await runAt(at, 'git', ['config', '--global', '--add', 'ghq.root', checked.rootLinux || checked.root]);
    } catch (error) {
      return stop(t('Could not save ghq.root: {message}', { message: oneLine(gitMessage(error)) }));
    }
    log(`ghq.root${checked.distro ? ` (WSL: ${checked.distro})` : ''}: added ${checked.rootLinux || checked.root}`);
    cloneInto(repo, checked.dest, checked.distro);
    return {};
  }

  // What the dialog's page asks (clone:check, clone:browse, clone:start), done only while it is in
  // front. Each resolves { error } when it cannot be done.
  const notCloning = () => ({ error: t('The dialog that asks where to clone is closed') });
  const fromDialog = (request) => (text) => (cloneDialogInFront() ? request(text) : notCloning());
  const dialogRequests = {
    check: fromDialog(checkCloneRoot),
    browse: fromDialog(browseCloneRoot),
    start: fromDialog(cloneFromDialog),
  };

  return { ownedRepo, isCloning, clonePlaces, refreshDistros, hideOwner, startClone, openCloneDialog, dialogRequests };
}

module.exports = { createCloneCoordinator };
