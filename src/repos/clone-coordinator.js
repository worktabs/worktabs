// Cloning repositories, apart from Electron: the account's, and any by its URL ("Clone
// repository…"). Where a repository can be cloned, cloning it (ghq, or git into ghq's layout),
// the dialog that asks for the URL and, the first time at a place, for the root, and putting the
// new repository in the list. Menus and the native folder picker stay in main.js and come in as
// `pickFolder`.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { t } = require('../i18n');
const { checkRoot, cloneDestination, cloneFailure, cloneKey, cloneRoots, firstRoot, hiddenOwnerName, isHiddenOwner, linuxPathOf, pathApi, placeOf, repoKey, repoSlug, rootChoices } = require('./clone');
const { cloneUrlKey, parseCloneUrl } = require('./clone-url');
const { gitMessage, runAt: runCommandAt } = require('../commands');
const { SCAN_DEPTH, ghqRootsAt: readRootsAt } = require('./ghq-roots');
const { saveRepository } = require('./save-repository');
const { saveSourceChoice } = require('./repo-sources');
const { oneLine } = require('../util');
const { normalizeFolder, parseWslPath } = require('../wsl/wsl');
const { usableSources } = require('./worktrees');

function createCloneCoordinator({ config, saveConfig, repositories, cloning, dialogs, messageBox, pushState,
  sendRepos, refreshRepos, cloned, log, pickFolder, windowOpen, hasGhq, gitProtocol, cloneRepo, placeFolder,
  listDistros = async () => ({ names: [] }), platform = process.platform, exists = fs.existsSync, homedir = os.homedir,
  ghqRootsAt = readRootsAt, runAt = runCommandAt, makeFolder = (folder) => fs.promises.mkdir(folder, { recursive: true }),
  isFolder = undefined, sshHostname = async (_folder, _host) => null, githubHosts = () => [] }) {
  // The repository of the accounts at `url` (an entry of ownedList), or null: the side bar names
  // it by its address, and only those GitHub listed are cloned.
  function ownedRepo(url) {
    const key = repoKey(url);
    return (key && repositories.owned.find((repo) => repoKey(repo.url) === key)) || null;
  }

  const isCloning = (repo) => cloning.has(cloneKey(repo));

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
  // moved, or by its key, remoteKey in github-remote.js), or null: a second clone of it would only
  // be a duplicate to tell apart. `keys`: what `repo` is told by (its own, and for a URL over SSH
  // the one with the host its SSH host stands for). `folders`: also a repository whose remote is
  // not read yet, when its folder ends as ghq would name it (host/path).
  function listedClone(repo, keys = [cloneKey(repo)], { folders = false } = {}) {
    const told = new Set(keys);
    return (repositories.list || []).find((entry) => {
      const remote = repositories.remotes.get(entry.path.toLowerCase());
      if (!remote) return folders && entry.git && told.has(tailKey(entry.path, cloneKey(repo)));
      return [remote.url, remote.current].some((url) => url && told.has(repoKey(url))) || (remote.key && told.has(remote.key));
    }) || null;
  }

  // The last folders of `folder`, as many as `key` has names, joined as a key.
  function tailKey(folder, key) {
    return folder.split(/[\\/]/).filter(Boolean).slice(-key.split('/').length).join('/').toLowerCase();
  }

  // Clones `repo` at `place` (clonePlaces): with ghq where it is installed (ghq decides where),
  // else with git into ghq's layout under the root ghq would use there. Without a root chosen
  // there yet (no GHQ_ROOT or ghq.root), the dialog asks for one first.
  async function startClone(repo, place) {
    const key = cloneKey(repo);
    if (cloning.has(key) || dialogs.has((dialog) => dialog.kind === 'clone')) return;
    const listed = listedClone(repo);
    if (listed) {
      messageBox({ type: 'info', message: t('{repo} is already cloned.', { repo: repoSlug(repo) }), detail: listed.path });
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
      return await ghqRootsAt(distro, repo.matchUrl || repo.url);
    } catch (error) {
      log(`ghq.root${distro ? ` (WSL: ${distro})` : ''}: ${oneLine(error.message)}`);
      messageBox({ type: 'error', message: t("Could not read ghq.root from git's settings."), detail: oneLine(gitMessage(error)) });
      return null;
    }
  }

  // Clones `repo` into `dest` with git where `distro` is (null here). A git repository already
  // there joins the list as it is, as `ghq get` says "exists" and goes on; any other folder there
  // stops it. Resolves whether the repository is there (joinList).
  async function cloneInto(repo, dest, distro) {
    if (!exists(dest)) return cloneNow(repo, { dest, distro });
    if (exists(pathApi(dest).join(dest, '.git'))) {
      joinList(normalizeFolder(dest), repo, { distro, ghq: false });
      return true;
    }
    const key = cloneKey(repo);
    cloning.delete(key);
    pushState();
    messageBox({ type: 'error', message: t('Could not clone {repo}.', { repo: repoSlug(repo) }), detail: t('{path} already exists and is not a git repository', { path: dest }) });
    return false;
  }

  // Clones `repo`, marked as being cloned meanwhile: with ghq where `folder` is, or with git into
  // `dest` where `distro` is (null here), over SSH or https as gh is set up there (gitProtocol in
  // github.js), or for a repository from a URL over the protocol the URL names. The new
  // repository joins the list at once (joinList). A failure shows what ghq or git said.
  // Resolves whether it was cloned.
  async function cloneNow(repo, { folder = null, ghq = false, dest = null, distro = null }) {
    const key = cloneKey(repo);
    cloning.add(key);
    pushState();
    const place = ghq ? parseWslPath(folder)?.distro || null : distro;
    const at = ghq ? folder : placeFolder(distro);
    let ssh = Boolean(repo.remote && repo.ssh);
    let clonedFolder;
    try {
      if (!repo.remote) ssh = (await gitProtocol(at, repo.host)) === 'ssh';
      clonedFolder = normalizeFolder(await cloneRepo(repo, { folder, ghq, ssh, dest, distro }));
    } catch (error) {
      cloning.delete(key);
      pushState();
      log(`clone ${repo.remote || repo.url}: ${oneLine(error.message)}`);
      messageBox(cloneFailure(error, repo, { ssh, ghq }));
      return false;
    }
    joinList(clonedFolder, repo, { distro: place, ghq });
    return true;
  }

  // Puts a repository cloned into the list (addClonedRepo), still marked as being cloned until it
  // is. The clone does not wait for it: the URL dialog closes when the clone has ended, and a
  // message that its location could not be saved (saveRepository) would wait behind the dialog.
  function joinList(folder, repo, options) {
    const key = cloneKey(repo);
    addClonedRepo(folder, repo, options)
      .catch((error) => log(`clone ${repo.remote || repo.url}: ${oneLine(error.message)}`))
      .finally(() => {
        cloning.delete(key);
        pushState();
      });
  }

  // Puts a repository just cloned into the list, as one of the other repositories: shown at once,
  // with its remote known, so that its row goes from the section of those not cloned. The list
  // reads it when it reads ghq's roots there (repoSources), with ghq or without, which the clone
  // went under. A clone into a WSL distribution not chosen yet chooses it ("wsl:<distribution>",
  // saveSourceChoice), so that the repository keeps showing; when that cannot be saved, or here
  // without "ghq" in repoSources, it is added to config.repos, as "Add repository" does. So is
  // one cloned with git deeper than the scan without ghq looks (a URL's long GitLab subgroups):
  // the next read would not find it. `distro`: where it was cloned (null here), as a folder of a
  // distribution under /mnt is kept as a Windows path. `ghq`: whether ghq cloned it, so that
  // ghq lists it. The side bar expands it to show its primary; the sources are read again behind
  // it.
  async function addClonedRepo(folder, repo, { distro = null, ghq = false }) {
    const sources = usableSources(config.repoSources || [], platform).map((source) => source.toLowerCase());
    let source = distro ? `wsl:${distro}` : 'ghq';
    // The host is the first level under the root, and the scan finds repositories down to SCAN_DEPTH.
    if (!ghq && repo.path && repo.path.length + 1 > SCAN_DEPTH) source = 'config';
    else if (distro && !sources.includes(source.toLowerCase())) {
      try {
        saveSourceChoice({ config, saveConfig }, source, true);
      } catch (error) {
        log(`repoSources: ${oneLine(error)}`);
        source = 'config';
      }
    } else if (!distro && !sources.includes('ghq')) source = 'config';
    if (source === 'config' && !await saveRepository(folder, { config, saveConfig, messageBox, cloned: true })) return;
    // A repository from a URL shows at once with what its URL says, but without a key, so that the
    // next read of the remotes (readRemotes) tells what it is and keeps that: the host an SSH Host
    // of ~/.ssh/config stands for, or a GitHub host gh is signed in to that the URL did not tell.
    // Until then, a URL for it finds it by its folder (listedClone).
    const remote = repo.remote
      ? { provider: repo.provider, url: repo.github, owner: { host: repo.key.split('/')[0], owner: repo.owner }, visibility: null, current: null }
      : { provider: 'github', url: repo.url, visibility: repo.visibility, current: null };
    repositories.add(folder, source, remote);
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

  // The clone dialog the coordinator opened last (null before): { mode: 'root', url, distro } for
  // the one that asks for the root to clone a repository of the accounts under, in the
  // distribution `distro` (null here), told by the repository's address; { mode: 'url', places,
  // ghq, roots } for "Clone repository…", with the places it offers (clonePlaces) and what was
  // read of each place while it is up (ghq: distro key -> Promise<boolean>, roots: distro key and
  // address -> Promise<GhqRoots | { error }>). The dialog's options keep only what its page shows.
  /** @type {null | { mode: 'root', url: string, distro: string | null } | { mode: 'url', places: { label: string, distro: string | null }[], ghq: Map<string, Promise<boolean>>, roots: Map<string, Promise<any>> }} */
  let opened = null;

  // The root the root part starts with at `distro`'s place, and the roots offered under it: the
  // folder cloned into last before roots were asked for when that is a root in ghq's layout
  // (cloneRoot in config.json), else ~/ghq there; and the roots the listed repositories there are in.
  function rootStart(distro, read) {
    const place = distro ? distro.toLowerCase() : '';
    const listed = cloneRoots(reposAt(place));
    const remembered = config.cloneRoot && placeOf(config.cloneRoot) === place ? config.cloneRoot : null;
    return {
      root: read.configured ? read.forUrl : firstRoot(remembered, listed, read.primary),
      choices: rootChoices(listed, read.primary).slice(0, 10),
    };
  }

  // Asks for the root to clone `repo` under, in the distribution `distro` or here (null), in the
  // dialog for it (src/dialog/clone.js), once per place: the answer goes into git's ghq.root there.
  // `roots`: ghqRootsAt's answer, read here when not given. The page starts the clone
  // (clone:start).
  async function openCloneDialog(repo, distro, roots = null) {
    if (!windowOpen() || dialogs.has((dialog) => dialog.kind === 'clone')) return;
    const read = roots || (await readRoots(repo, distro));
    if (!read || !windowOpen() || dialogs.has((dialog) => dialog.kind === 'clone')) return;
    opened = { mode: 'root', url: repo.url, distro };
    dialogs.open({ kind: 'clone', url: repo.url, slug: repoSlug(repo), place: placeLabel(distro), ...rootStart(distro, read) });
  }

  // "Clone repository…" in the "+" menu: the dialog that asks for a repository's URL and the place
  // to clone it at, says where it goes, and the first time at a place without ghq asks for the
  // root there too. The distributions installed are read first, as for the menus.
  async function openUrlDialog() {
    if (!windowOpen() || dialogs.has((dialog) => dialog.kind === 'clone')) return;
    await refreshDistros();
    if (!windowOpen() || dialogs.has((dialog) => dialog.kind === 'clone')) return;
    const places = clonePlaces();
    opened = { mode: 'url', places, ghq: new Map(), roots: new Map() };
    dialogs.open({ kind: 'clone', mode: 'url', places: places.map((place) => place.label) });
  }

  const placeLabel = (distro) => (distro ? `WSL: ${distro}` : platform === 'win32' ? 'Windows' : '');

  // The clone dialog in front, when it is the one the coordinator opened last: what its page asks
  // is done for it only. null otherwise.
  function cloneDialogInFront() {
    const current = dialogs.current;
    if (!current || current.kind !== 'clone' || !opened) return null;
    const mode = current.mode === 'url' ? 'url' : 'root';
    if (mode !== opened.mode || (opened.mode === 'root' && opened.url !== current.url)) return null;
    return { dialog: current, opened };
  }

  // Whether the root written can take `repo` at the place of `distro` (checkRoot in clone.js):
  // { root and dest: as the app keeps them, distro, linux and rootLinux: their paths as git there
  // sees them (else null), error }. The root must be at that place, as its ghq.root goes into git's
  // settings there: for a distribution, a folder in it or on a Windows drive, which it sees under
  // /mnt (the app keeps \\wsl.localhost\<distro>\mnt\c as C:\, see windowsPath in wsl.js); here,
  // not a folder in WSL.
  function checkRootFor(text, repo, distro) {
    const none = { distro: null, linux: null, rootLinux: null };
    const checked = checkRoot(text, repo, { exists, platform, ...(isFolder ? { isFolder } : {}) });
    if (checked.error) return { ...checked, ...none };
    const root = normalizeFolder(checked.root);
    const wsl = parseWslPath(root);
    // A network share (\\server\share) has no path in a distribution to save or clone into.
    const elsewhere = distro ? (wsl ? wsl.distro.toLowerCase() !== distro.toLowerCase() : !/^[a-z]:[\\/]/i.test(root)) : wsl;
    if (elsewhere) {
      return { root, dest: checked.dest, ...none, error: t('Choose a folder in {place}', { place: placeLabel(distro) }) };
    }
    const dest = cloneDestination(root, true, repo);
    if (!distro) return { root, dest, ...none, error: null };
    return { root, dest, distro, linux: linuxPathOf(dest), rootLinux: linuxPathOf(root), error: null };
  }

  // The root dialog's check of the root written (checkRootFor), for the repository of the accounts
  // it was opened for.
  function checkCloneRoot(text) {
    const front = cloneDialogInFront();
    const repo = front && ownedRepo(front.dialog.url);
    if (!repo || front.opened.mode !== 'root') return { root: '', dest: '', distro: null, linux: null, rootLinux: null, error: t('This repository is no longer in the list') };
    return checkRootFor(typeof text === 'string' ? text : '', repo, front.opened.distro);
  }

  // ---- Cloning by URL ------------------------------------------------------------------------

  // The repository a parsed URL (parseCloneUrl in clone-url.js) clones, as the clone functions
  // take it: `remote` is the URL cloned from, `path` every folder under the host.
  function urlRepo(parsed) {
    return {
      remote: parsed.url,
      matchUrl: parsed.matchUrl,
      url: parsed.github || parsed.matchUrl,
      key: parsed.key,
      host: parsed.host,
      path: parsed.path,
      owner: parsed.owner,
      name: parsed.name,
      ssh: parsed.ssh,
      provider: parsed.provider,
      github: parsed.github,
      visibility: null,
    };
  }

  // The hosts GitHub is on besides those its names tell: githubHosts in config.json, and the hosts
  // of the accounts' repositories.
  function knownGithubHosts() {
    const hosts = [...(githubHosts() || []), ...(repositories.owned || []).map((repo) => repo.host)];
    return [...new Set(hosts.filter((host) => typeof host === 'string').map((host) => host.trim().toLowerCase()))];
  }

  const placeKey = (distro) => (distro ? distro.toLowerCase() : '');

  // Whether ghq is at the place of `distro`, asked once while the dialog is up.
  function ghqAt(state, distro) {
    const key = placeKey(distro);
    if (!state.ghq.has(key)) state.ghq.set(key, hasGhq(placeFolder(distro)).catch(() => false));
    return state.ghq.get(key);
  }

  // The roots ghq would use at the place of `distro` for `url` ('' for none), asked once while the
  // dialog is up: GhqRoots, or { error } when they could not be read.
  function rootsAt(state, distro, url) {
    const key = `${placeKey(distro)}\n${url}`;
    if (!state.roots.has(key)) {
      state.roots.set(key, ghqRootsAt(distro, url).catch((error) => {
        log(`ghq.root${distro ? ` (WSL: ${distro})` : ''}: ${oneLine(error.message)}`);
        return { error: t("Could not read ghq.root from git's settings.") };
      }));
    }
    return state.roots.get(key);
  }

  // The form of the URL dialog as its page sends it: { url, place: an index of its places, root:
  // the root written, or null before the root part is shown for that place }.
  function readForm(form) {
    const value = form && typeof form === 'object' ? form : {};
    return {
      url: typeof value.url === 'string' ? value.url : '',
      place: Number.isInteger(value.place) && value.place >= 0 ? value.place : 0,
      root: typeof value.root === 'string' ? value.root : null,
    };
  }

  // What the URL dialog's form comes to, for its page, with what starting the clone needs (repo,
  // distro, check: the root's checkRootFor):
  //   { empty: true, pattern: where repositories go at the place (<root>/<host>/<owner>/<name>),
  //     else '', distro } with no URL written
  //   { urlError } for a URL it does not take
  //   { slug, listed: the folder } when a listed repository has its remote
  //   { slug, error } when the roots there could not be read
  //   { slug, ghq, dest, distro, linux: dest as git in WSL sees it, else null } when it goes
  //     straight under the root (ghq there, or a root chosen)
  //   { slug, needsRoot: true, root, choices, check } when the root must be chosen first: `root`
  //     is the one written, else the one to start with (rootStart)
  async function urlForm(state, form) {
    const { url, place, root } = readForm(form);
    const at = state.places[place] || state.places[0];
    const distro = at ? at.distro : null;
    const parsed = parseCloneUrl(url, { githubHosts: knownGithubHosts() });
    if ('error' in parsed) {
      if (url.trim()) return { view: { urlError: parsed.error } };
      return { view: { empty: true, pattern: await layoutPattern(state, distro), distro } };
    }
    const repo = urlRepo(parsed);
    const slug = repoSlug(repo);
    const keys = [repo.key];
    if (repo.ssh) {
      const hostname = await sshHostname(placeFolder(distro), repo.host).catch(() => null);
      if (hostname) keys.push(cloneUrlKey(parsed, hostname));
    }
    const listed = listedClone(repo, keys, { folders: true });
    if (listed) return { view: { slug, listed: listed.path }, repo, distro, listed };
    const [ghq, roots] = await Promise.all([ghqAt(state, distro), rootsAt(state, distro, repo.matchUrl)]);
    if (roots.error) return { view: { slug, error: roots.error }, repo, distro };
    if (ghq || roots.configured) {
      const dest = cloneDestination(roots.forUrl, true, repo);
      return { view: { slug, ghq, dest, distro, linux: distro ? linuxPathOf(dest) : null }, repo, distro, ghq, dest };
    }
    const start = rootStart(distro, roots);
    const written = root === null ? start.root : root;
    const check = checkRootFor(written, repo, distro);
    return { view: { slug, needsRoot: true, root: written, choices: start.choices, check }, repo, distro, check };
  }

  // Where repositories go at the place of `distro` when ghq is there or a root is chosen, for the
  // dialog with no URL yet: <root>/<host>/<owner>/<name>, as git there sees it; '' otherwise.
  async function layoutPattern(state, distro) {
    const [ghq, roots] = await Promise.all([ghqAt(state, distro), rootsAt(state, distro, '')]);
    if (roots.error || !(ghq || roots.configured)) return '';
    const root = distro ? linuxPathOf(roots.forUrl) : roots.forUrl;
    const api = distro ? path.posix : pathApi(root);
    return api.join(root, t('<host>'), t('<owner>'), t('<name>'));
  }

  // clone:check for the URL dialog: what its form comes to (urlForm).
  async function checkUrlForm(form) {
    const front = cloneDialogInFront();
    if (!front || front.opened.mode !== 'url') return notCloning();
    return (await urlForm(front.opened, form)).view;
  }

  // clone:start for the URL dialog. A repository already listed is shown in the side bar instead
  // ({ shown: true }). Otherwise it is cloned as the form says: with ghq there, else with git
  // under the root, which is first made and saved as ghq.root when the form asked for it. Resolves
  // once the clone has ended: {} when it is in the list, { failed: true } when it could not be
  // cloned (a message says why, behind the dialog), { error } when it did not start.
  async function startUrlForm(form) {
    const front = cloneDialogInFront();
    if (!front || front.opened.mode !== 'url') return notCloning();
    const found = await urlForm(front.opened, form);
    const { view, repo, distro } = found;
    if (view.empty) return { error: t('Enter the URL of the repository') };
    if (view.urlError || view.error) return { error: view.urlError || view.error };
    if (found.listed) {
      cloned(found.listed.path);
      return { shown: true };
    }
    if (isCloning(repo)) return { error: t('This repository is being cloned') };
    if (view.needsRoot && found.check.error) return { error: found.check.error };
    const key = cloneKey(repo);
    cloning.add(key);
    pushState();
    let done;
    if (view.needsRoot) {
      const error = await saveRoot(found.check);
      if (error) return stopCloning(key, error);
      done = await cloneInto(repo, found.check.dest, found.check.distro);
    } else if (found.ghq) {
      done = await cloneNow(repo, { folder: placeFolder(distro), ghq: true });
    } else {
      done = await cloneInto(repo, found.dest, distro);
    }
    return done ? {} : { failed: true };
  }

  function stopCloning(key, error) {
    cloning.delete(key);
    pushState();
    return { error };
  }

  // Makes the root checked (checkRootFor) and adds it to ghq.root in git's global settings where it
  // is (git in the distribution for WSL). The root is made first so that a folder that cannot be
  // made is not left in git's settings. Resolves what went wrong, or null.
  async function saveRoot(checked) {
    const at = placeFolder(checked.distro);
    try {
      if (checked.rootLinux) await runAt(at, 'mkdir', ['-p', '--', checked.rootLinux]);
      else await makeFolder(checked.root);
    } catch (error) {
      return t('Could not create {path}: {message}', { path: checked.root, message: oneLine(gitMessage(error)) });
    }
    try {
      await runAt(at, 'git', ['config', '--global', '--add', 'ghq.root', checked.rootLinux || checked.root]);
    } catch (error) {
      return t('Could not save ghq.root: {message}', { message: oneLine(gitMessage(error)) });
    }
    log(`ghq.root${checked.distro ? ` (WSL: ${checked.distro})` : ''}: added ${checked.rootLinux || checked.root}`);
    return null;
  }

  // ---- The dialog's folder picker and start --------------------------------------------------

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

  // "Browse…" in the dialog: picks the root: { root }, null when none was picked. The root dialog
  // sends the root written; the URL dialog its form (readForm), whose place it is for.
  async function browseCloneRoot(sent) {
    const front = cloneDialogInFront();
    if (!front) return { root: null };
    let current = sent;
    let distro;
    if (front.opened.mode === 'url') {
      const form = readForm(sent);
      const at = front.opened.places[form.place] || front.opened.places[0];
      current = form.root;
      distro = at ? at.distro : null;
    } else {
      if (!ownedRepo(front.dialog.url)) return { root: null };
      distro = front.opened.distro;
    }
    const text = typeof current === 'string' ? current.trim() : '';
    // With no folder written, a dialog for WSL starts in that distribution's /home, not here.
    const start = distro ? existingFolder(path.win32.join(placeFolder(distro), 'home'), placeFolder(distro)) : homedir();
    const picked = await pickFolder({
      title: t('Root folder for repositories (ghq.root)'),
      defaultPath: text ? existingFolder(text, start) : start,
    });
    if (!picked || cloneDialogInFront()?.dialog !== front.dialog) return { root: null };
    return { root: normalizeFolder(picked) };
  }

  // "Save and clone" in the root dialog: makes the root and adds it to ghq.root (saveRoot), then
  // clones into it. Resolves { error } when it cannot, with nothing cloned; the page closes once
  // the clone has started, and the row says it is being cloned.
  async function cloneFromDialog(text) {
    const front = cloneDialogInFront();
    const repo = front && ownedRepo(front.dialog.url);
    if (!repo) return { error: t('This repository is no longer in the list') };
    if (isCloning(repo)) return { error: t('This repository is being cloned') };
    const checked = checkCloneRoot(text);
    if (checked.error) return checked;
    const key = cloneKey(repo);
    cloning.add(key);
    pushState();
    const error = await saveRoot(checked);
    if (error) return stopCloning(key, error);
    cloneInto(repo, checked.dest, checked.distro);
    return {};
  }

  // What the dialog's page asks (clone:check, clone:browse, clone:start), done only while it is in
  // front, for the dialog it is (the root dialog sends the root written, the URL dialog its form).
  // Each resolves { error } when it cannot be done.
  function notCloning() {
    return { error: t('The dialog that asks where to clone is closed') };
  }
  const byMode = (root, url) => (sent) => {
    const front = cloneDialogInFront();
    if (!front) return notCloning();
    return front.opened.mode === 'url' ? url(sent) : root(sent);
  };
  const dialogRequests = {
    check: byMode(checkCloneRoot, checkUrlForm),
    browse: byMode(browseCloneRoot, browseCloneRoot),
    start: byMode(cloneFromDialog, startUrlForm),
  };

  return { ownedRepo, isCloning, clonePlaces, refreshDistros, hideOwner, startClone, openCloneDialog, openUrlDialog, dialogRequests };
}

module.exports = { createCloneCoordinator };
