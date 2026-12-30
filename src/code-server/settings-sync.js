// The VS Code settings that the tabs of one repository's worktrees share. Each tab's
// code-server has a user-data-dir of its own: several code-servers cannot share one, since each
// writes its logs, coder.json and globalStorage there. So the repository keeps its settings in a
// folder of its own, <dataDir>/repos/<id>/: settings.json, keybindings.json, tasks.json,
// mcp.json, snippets/ and prompts/, as they are in a User folder. A tab's User folder gets them
// before its VS Code starts; while it runs, what changes there goes to the repository's folder
// and to the other running tabs of the repository. code-server does not see a change to its
// User folder that it did not make, so a running VS Code sets the settings itself (through the
// helper extension), and takes the other files when it starts again.
//
// settings.json goes key by key: what a tab changed since it was last in step (removed keys
// too) goes to the others, so two tabs changing different settings keep both. The other files
// go whole. The agent settings the app manages are not shared: each tab gets them at every
// start. A repository in WSL shares as well; its tabs'
// folders are in the distribution, reached through its agent (`files`), and its shared folder
// is on Windows with the others.
//
// Runs no Electron code, so the tests can load it.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readSaved } = require('../read-saved');
const { HELD, replaceFile } = require('../replace-file');
const { editJsonc, parseJsonc } = require('./jsonc');
const { sleep } = require('../util');
const { normalizeFolder } = require('../wsl/wsl');

// The files of a User folder that the tabs share, besides settings.json; and its folders whose
// files they share, with the names that count.
const SHARED_FILES = ['keybindings.json', 'tasks.json', 'mcp.json'];
const SHARED_FOLDERS = { snippets: /\.(json|code-snippets)$/i, prompts: /\.md$/i };
const META = 'repo.json';
const THEME_KEYS = ['workbench.colorTheme', 'workbench.preferredDarkColorTheme', 'workbench.preferredLightColorTheme'];
const THEME_CONTROLS = ['worktabs.colorTheme', 'worktabs.colorScheme', 'worktabs.darkTheme', 'worktabs.lightTheme', 'worktabs.themeBackup'];
// The names of the Worktabs themes, and of those before v0.26. Drop the old names after
// 2027-01-20 (about v0.30), with the mapping in editor-defaults.js. See #485.
const PALETTE_THEME = /^Worktabs (Jade|Sapphire|Amethyst|Topaz|Rose Quartz|Midnight|Linen|Mint|Sky|Lilac|Honey|Blossom|(Carbon|Fjord|Paper) (Dark|Light))$/;

// User settings can be observed between any two helper writes. A backup
// still owns the palette during restoration, even after the selector resets.
function hasPalette(settings) {
  return Boolean(settings?.['worktabs.themeBackup'] ||
    (settings?.['worktabs.colorTheme'] && settings['worktabs.colorTheme'] !== 'vscode'));
}

// A previously independent tab may join a repository with a palette
// already active. Seed the repository with its original choices only.
function originalSettings(settings) {
  if (!hasPalette(settings)) return settings;
  const original = { ...settings };
  for (const key of THEME_KEYS) {
    // Launch writes the selectors before a delayed or missing helper
    // can take a backup. Existing unrelated themes are still originals.
    if (!settings['worktabs.themeBackup'] && !PALETTE_THEME.test(settings[key])) continue;
    const value = settings['worktabs.themeBackup']?.[key.slice('workbench.'.length)];
    if (typeof value === 'string') original[key] = value;
    else delete original[key];
  }
  return original;
}

function ignored(tab, current = null) {
  return hasPalette(tab.settings) || hasPalette(current) ? new Set([...tab.ignore, ...THEME_KEYS]) : tab.ignore;
}

// The folder name of a repository's shared settings, from its main worktree.
function repoIdFor(repo) {
  const hash = crypto.createHash('sha1').update(normalizeFolder(repo).toLowerCase()).digest('hex');
  return `r${hash.slice(0, 10)}`;
}

// The settings in the text of a settings.json: {} for a missing or empty file, undefined when it
// does not hold an object.
function settingsObject(text) {
  if (text === null || text === undefined || !String(text).trim()) return {};
  const value = parseJsonc(text);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}

const valueOf = (settings, key) => (Object.hasOwn(settings, key) ? settings[key] : undefined);

// What makes `from` into `to`: key -> value, undefined for a key `to` does not have. Keys in
// `ignore` are left out.
function changedSettings(from, to, ignore = new Set()) {
  const changes = {};
  for (const [key, value] of Object.entries(to)) {
    if (!ignore.has(key) && (!Object.hasOwn(from, key) || !sameValue(from[key], value))) changes[key] = value;
  }
  for (const key of Object.keys(from)) {
    if (!ignore.has(key) && !Object.hasOwn(to, key)) changes[key] = undefined;
  }
  return changes;
}

function applyChanges(settings, changes) {
  const next = { ...settings };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}

const isEmpty = (object) => !Object.keys(object).length;
const isBlank = (/** @type {string | null} */ text) => !text?.trim();

// Runs every job in turn, then throws the first error: one refused file does not keep back the rest.
/** @param {Array<() => Promise<void>>} jobs */
async function runAll(jobs) {
  const errors = [];
  for (const job of jobs) await job().catch((error) => errors.push(error));
  if (errors.length) throw errors[0];
}

// Fills `defaults` into a VS Code settings file and sets `managed` (undefined removes the key).
// The rest of the file, comments included, stays. A file that does not hold an object is left
// alone. Resolves whether the file holds the settings.
async function mergeSettings(files, file, defaults, managed) {
  const text = await files.read(file);
  const current = settingsObject(text);
  if (!current) return false;
  const changes = {};
  for (const [key, value] of Object.entries(defaults)) if (!Object.hasOwn(current, key)) changes[key] = value;
  for (const [key, value] of Object.entries(managed)) if (!sameValue(valueOf(current, key), value)) changes[key] = value;
  if (text === null || !isEmpty(changes)) await files.write(file, editJsonc(text, changes));
  return true;
}

// The text of one settings.json from those of several tabs (see snapshot), each setting from the
// tab that changed its file last; null when none can be read.
function mergedText(sources, ignore) {
  const readable = sources.filter((s) => s.text !== null && s.settings).sort((a, b) => a.time - b.time);
  const merged = {};
  for (const source of readable) Object.assign(merged, originalSettings(source.settings));
  for (const key of ignore) delete merged[key];
  // The comments and layout of the newest file stay.
  const newest = readable[readable.length - 1];
  return newest ? editJsonc(newest.text, changedSettings(newest.settings, merged)) : null;
}

/**
 * What tabs changed and the repository's folder does not have yet, the last change of each key and
 * file: undefined and null stand for removed ones.
 * @typedef {{ settings: Record<string, any>, files: Map<string, string | null> }} Due
 */

class SettingsSync {
  // dir: where the repositories' shared settings go; defaults: the settings every VS Code starts
  // with, where the repository's leave them out; delay: how long a change settles (ms) before
  // it goes to the other tabs; retry: when a round that failed is tried again (ms); startWaits:
  // how long a tab's start waits before each further try while a file it needs is refused;
  // log(line): what went wrong.
  /** @param {{ dir: string, defaults?: object, delay?: number, retry?: number, startWaits?: number[], log?: (line: string) => void }} options */
  constructor({ dir, defaults = {}, delay = 300, retry = 10_000, startWaits = [500, 1000, 1500], log = () => {} }) {
    this.dir = dir;
    this.defaults = defaults;
    this.delay = delay;
    this.retry = retry;
    this.startWaits = startWaits;
    this.log = log;
    // id -> { repo, dir, tabs: Map(tabId -> tab), due, queue, timer, failure: what the last one was about }
    this.repos = new Map();
    this.seq = 0;
  }

  repoState(repo, accountKey) {
    const id = repoIdFor(repo) + (accountKey ? '-' + accountKey : '');
    if (!this.repos.has(id)) {
      this.repos.set(id, { repo, dir: path.join(this.dir, id), tabs: new Map(), due: { settings: {}, files: new Map() }, queue: Promise.resolve(), timer: null, failure: '' });
    }
    return this.repos.get(id);
  }

  // Runs the repository's jobs one at a time. Resolves or rejects as the job does.
  enqueue(state, job) {
    const run = state.queue.then(job);
    state.queue = run.catch(() => {});
    return run;
  }

  // A round that nothing waits for.
  background(state) {
    this.enqueue(state, () => this.round(state)).catch((error) => this.failed(state, error));
  }

  // A round failed, or a part of it. It is tried again, and logged unless the last one failed over
  // the same file. The message of a refused replacement differs each time.
  failed(state, error) {
    state.timer ??= setTimeout(() => this.runNow(state), this.retry);
    const about = error.dest ?? error.path ?? error.message;
    if (about === state.failure) return;
    state.failure = about;
    this.log(`${state.repo}: ${error.message}`);
  }

  runNow(state) {
    clearTimeout(state.timer);
    state.timer = null;
    this.background(state);
  }

  // Brings the User folder of a tab of `repo` (its main worktree), before its VS Code starts, to
  // the settings the repository's tabs share, and keeps them in step while it runs. Resolves a
  // handle whose stop() ends that, when its code-server stops.
  //   files: reads and writes the tab's folders (code-server.js's localFiles, or a WSL
  //     distribution's);
  //   accountKey: the launch's account pair hash, empty for the default accounts;
  //   userDir(tabId): the User folder of a tab of the repository;
  //   managed: the settings the app sets at every start (undefined removes one), not shared;
  //   resume: reconnect watchers to an existing editor without rewriting its files;
  //   unshared: settings kept by each tab, without forcing a value in primary;
  //   worktreeTabs(): the tabs of the repository's worktrees, open or not. The first time, their
  //     settings make the repository's;
  //   apply(changes): has the tab's VS Code set settings (key -> value, undefined removes one):
  //     code-server does not see a change to the settings.json that it did not make itself.
  //     Resolves whether VS Code took them (false: it is not up yet).
  async attach({ tabId, repo, files, userDir, accountKey = '', resume = false, managed = {}, unshared = [], worktreeTabs = async () => [], apply = async () => false }) {
    const state = this.repoState(repo, accountKey);
    const tab = {
      tabId,
      files,
      userDir,
      worktreeTabs,
      dir: userDir(tabId),
      managed,
      apply,
      ignore: new Set([...Object.keys(managed), ...unshared, ...THEME_CONTROLS]),
      // As they were when the tab was last in step: its settings (undefined when they could not
      // be read), and the text of each of its other shared files (null: none).
      settings: undefined,
      // A live SSH editor may have diverged while disconnected. Only send
      // repository changes made after reattaching, even during later rounds.
      resume,
      sharedSnapshot: null,
      texts: new Map(),
      // Whether its VS Code may be up: not while it joins, before it starts.
      running: false,
      dirty: false,
      changedAt: 0,
      stopped: false,
      // Whether taking its changes failed after it stopped.
      late: false,
      unwatch: null,
    };
    try {
      await this.patiently(() => this.enqueue(state, () => this.round(state, tab)));
      if (!resume) await this.patiently(() => mergeSettings(files, files.join(tab.dir, 'settings.json'), {}, managed));
      const folders = [tab.dir, ...Object.keys(SHARED_FOLDERS).map((folder) => files.join(tab.dir, folder))];
      tab.unwatch = await files.watch(folders, (folder, name) => this.changed(state, tab, folder, name));
      tab.running = true;
    } catch (error) {
      this.log(`${repo}: ${tabId}: ${error.message}`);
      tab.stopped = true;
      tab.unwatch?.();
      if (state.tabs.get(tabId) === tab) state.tabs.delete(tabId);
      // It starts with settings of its own, as a folder outside git does.
      if (!resume) await mergeSettings(files, files.join(tab.dir, 'settings.json'), this.defaults, managed).catch(() => {});
      return { stop() {} };
    }
    return { stop: () => this.detach(state, tab) };
  }

  // A tab's code-server has stopped. What it changed just before still goes to the others.
  detach(state, tab) {
    if (tab.stopped) return;
    tab.stopped = true;
    tab.unwatch?.();
    tab.dirty = true;
    tab.changedAt = ++this.seq;
    this.background(state);
  }

  changed(state, tab, folder, name) {
    if (tab.stopped) return;
    if (name && folder === tab.dir && name !== 'settings.json' && !SHARED_FILES.includes(name)) return;
    tab.dirty = true;
    tab.changedAt = ++this.seq;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => this.runNow(state), this.delay);
  }

  // Does a part of a tab's start, again while a file is refused. Its VS Code waits for it, so it
  // does not try for long.
  /** @template T @param {() => Promise<T>} job @returns {Promise<T>} */
  async patiently(job) {
    for (const ms of this.startWaits) {
      try {
        return await job();
      } catch (error) {
        if (!HELD.has(error.code)) throw error;
      }
      await sleep(ms);
    }
    return job();
  }

  // Resolves once the changes seen so far have gone everywhere, or were tried once more.
  async settled() {
    for (const state of this.repos.values()) if (state.timer) this.runNow(state);
    await Promise.all([...this.repos.values()].map((state) => state.queue));
  }

  // One step of keeping the repository's tabs in step: what the tabs changed goes to the
  // repository's folder (the tab that changed last winning), then what they lack goes to each.
  // `joining`: a tab that starts, and joins in between. Until the folder has a change, it is due,
  // so a failed round cannot have a later one set it back (#774).
  async round(state, joining = null) {
    let failure = null;
    for (const tab of [...state.tabs.values()].filter((t) => t.dirty).sort((a, b) => a.changedAt - b.changedAt)) {
      try {
        await this.take(tab, state.due);
      } catch (error) {
        tab.dirty = true;
        tab.late = tab.stopped;
        failure ??= error;
      }
    }
    // Joining would drop a change from the tab's last run that could not be taken.
    if (failure && state.tabs.get(joining?.tabId)?.dirty) throw failure;
    const store = await this.load(state);
    const saved = { settings: store.settings, files: new Map(store.files), meta: JSON.stringify(store.meta) };
    if (store.meta && isBlank(store.settings)) store.settings = await this.recover(state, store, joining);
    const broken = !settingsObject(store.settings);
    if (!broken && !isEmpty(state.due.settings)) store.settings = editJsonc(store.settings, state.due.settings);
    for (const [rel, text] of state.due.files) {
      if (text === null) store.files.delete(rel);
      else store.files.set(rel, text);
    }
    if (joining) await this.join(state, store, joining);
    await this.save(state, store, saved);
    state.due = { settings: broken ? state.due.settings : {}, files: new Map() };
    if (joining) {
      const previous = state.tabs.get(joining.tabId);
      if (previous) {
        previous.stopped = true;
        previous.unwatch?.();
      }
      state.tabs.set(joining.tabId, joining);
    }
    for (const tab of state.tabs.values()) {
      if (tab.stopped && !tab.dirty) state.tabs.delete(tab.tabId);
      else await this.give(tab, store).catch((error) => { failure ??= error; });
    }
    if (failure) this.failed(state, failure);
    else state.failure = '';
  }

  // A tab starting: the repository's folder is made from its worktrees' tabs the first time,
  // and takes what a tab new to it has that it does not. The defaults fill what it leaves out.
  async join(state, store, tab) {
    if (!store.meta) await this.migrate(state, store, tab);
    else if (!store.meta.tabs.includes(tab.tabId)) await this.welcome(store, tab);
    const shared = settingsObject(store.settings);
    if (shared) {
      const missing = {};
      for (const [key, value] of Object.entries(this.defaults)) if (!Object.hasOwn(shared, key)) missing[key] = value;
      if (!isEmpty(missing)) store.settings = editJsonc(store.settings, missing);
    }
    if (!store.meta.tabs.includes(tab.tabId)) store.meta.tabs.push(tab.tabId);
    // The tab as it is: whatever it has that the repository's settings do not is dropped, since
    // the repository's are newer (it has had them before, or took its own just now).
    const snapshot = await this.snapshot(tab.files, tab.dir);
    tab.settings = snapshot.settings;
    tab.texts = new Map([...snapshot.files].map(([rel, file]) => [rel, file.text]));
  }

  // The repository's settings the first time: those of its worktrees' tabs (made before tabs
  // shared them), each setting and each file from the tab that changed it last.
  async migrate(state, store, tab) {
    const ids = [...new Set([...await tab.worktreeTabs(), tab.tabId])];
    const sources = [];
    for (const id of ids) sources.push(await this.snapshot(tab.files, tab.userDir(id), { times: true }));
    store.settings = mergedText(sources, tab.ignore);
    store.files = new Map();
    const times = new Map();
    for (const source of sources) {
      for (const [rel, file] of source.files) {
        if (file.text === null || times.get(rel) > file.time) continue;
        store.files.set(rel, file.text);
        times.set(rel, file.time);
      }
    }
    store.meta = { repo: state.repo, tabs: ids };
  }

  // The text of a shared settings.json that has been lost, from the tabs kept in step with it, or
  // else from those of the worktrees.
  async recover(state, store, joining) {
    const tabs = [...state.tabs.values()];
    const sources = [];
    for (const tab of tabs) sources.push(await this.snapshot(tab.files, tab.dir, { times: true }));
    if (!tabs.length && joining) {
      const ids = [...new Set([...await joining.worktreeTabs(), joining.tabId])].filter((id) => store.meta.tabs.includes(id));
      for (const id of ids) sources.push(await this.snapshot(joining.files, joining.userDir(id), { times: true }));
    }
    return mergedText(sources, (joining ?? tabs[0])?.ignore ?? new Set());
  }

  // A tab new to the repository's settings (a folder inside a worktree, say) adds the settings
  // and files they do not have. Where both have one, the repository's stays.
  async welcome(store, tab) {
    const snapshot = await this.snapshot(tab.files, tab.dir);
    const shared = settingsObject(store.settings);
    if (snapshot.settings && shared) {
      const extra = {};
      for (const [key, value] of Object.entries(originalSettings(snapshot.settings))) {
        if (!tab.ignore.has(key) && !Object.hasOwn(shared, key)) extra[key] = value;
      }
      if (!isEmpty(extra)) store.settings = editJsonc(store.settings, extra);
    }
    for (const [rel, file] of snapshot.files) if (file.text !== null && !store.files.has(rel)) store.files.set(rel, file.text);
  }

  // What changed in the tab since it was last in step becomes due.
  /** @param {any} tab @param {Due} due */
  async take(tab, due) {
    tab.dirty = false;
    const text = await tab.files.read(tab.files.join(tab.dir, 'settings.json'));
    // A folder without settings.json is being removed with its worktree: its files are not
    // taken for removed ones. An empty file is taken for one being written, not for every setting
    // removed.
    if (text === null) return;
    const current = text.trim() ? settingsObject(text) : undefined;
    if (current) {
      // Settings that could not be read before: all it has go, and none is removed.
      Object.assign(due.settings, changedSettings(tab.settings ?? {}, current, ignored(tab, current)));
      tab.settings = current;
    }
    const names = new Set([...(await this.sharedNames(tab.files, tab.dir)), ...tab.texts.keys()]);
    await runAll([...names].map((rel) => async () => {
      const file = await tab.files.read(this.fileIn(tab, rel));
      if (file === (tab.texts.get(rel) ?? null)) return;
      // Its worktree may be being removed by now, with settings.json last as it is held.
      if (file === null && tab.late) return;
      due.files.set(rel, file);
      tab.texts.set(rel, file);
    }));
  }

  // What the repository's settings have that the tab lacks goes to it: through its VS Code
  // while that runs, else into its settings.json, which VS Code reads when it starts. What the
  // tab changed meanwhile stays: it goes to the others in the next round.
  async give(tab, store) {
    // A stopped tab gets them when it starts again (its folder may be going with its worktree).
    if (tab.stopped) return;
    const shared = settingsObject(store.settings);
    const previous = tab.sharedSnapshot;
    if (tab.resume && !previous) {
      tab.sharedSnapshot = { settings: shared, files: new Map(store.files) };
      return;
    }
    const wanted = shared && tab.settings ? changedSettings(tab.settings, shared, ignored(tab)) : {};
    if (previous?.settings) {
      for (const key of Object.keys(wanted)) if (sameValue(wanted[key], valueOf(previous.settings, key))) delete wanted[key];
    }
    // The other files only go to its folder: a running VS Code takes them when it starts again.
    const others = [...new Set([...store.files.keys(), ...tab.texts.keys()])].map((rel) => async () => {
      const want = store.files.get(rel) ?? null;
      const had = tab.texts.get(rel) ?? null;
      if (want === had || (previous && want === (previous.files.get(rel) ?? null))) return;
      const file = this.fileIn(tab, rel);
      if ((await tab.files.read(file)) !== had) return;
      if (want === null) await tab.files.remove(file);
      else await tab.files.write(file, want);
      tab.texts.set(rel, want);
    });
    await runAll([async () => { if (!isEmpty(wanted)) await this.giveSettings(tab, store, wanted); }, ...others]);
    if (tab.resume) tab.sharedSnapshot = { settings: shared, files: new Map(store.files) };
  }

  async giveSettings(tab, store, wanted) {
    const file = tab.files.join(tab.dir, 'settings.json');
    const text = await tab.files.read(file);
    if ((text === null || !text.trim()) && isEmpty(tab.settings)) {
      if (tab.resume) {
        await tab.files.write(file, editJsonc(text, wanted));
        tab.settings = applyChanges(tab.settings, wanted);
        return;
      }
      // A new tab starts from the repository's file as it is, comments included.
      await tab.files.write(file, editJsonc(store.settings, Object.fromEntries([...ignored(tab)].map((key) => [key, undefined]))));
      tab.settings = applyChanges(tab.settings, wanted);
      return;
    }
    const current = text !== null && text.trim() ? settingsObject(text) : undefined;
    if (!current) return;
    // Save may have enabled a palette after the last watcher snapshot.
    if (hasPalette(current)) for (const key of THEME_KEYS) delete wanted[key];
    for (const key of Object.keys(changedSettings(tab.settings, current, tab.ignore))) delete wanted[key];
    if (isEmpty(wanted)) return;
    // Its VS Code writes what it sets. What is not in the file then (it refused a setting, or
    // is not up) goes in as the file is now.
    const latest = tab.running && !tab.stopped && (await tab.apply(wanted)) ? await tab.files.read(file) : text;
    const settings = latest !== null && latest.trim() ? settingsObject(latest) : undefined;
    if (!settings) return;
    if (hasPalette(settings)) for (const key of THEME_KEYS) delete wanted[key];
    const rest = {};
    for (const [key, value] of Object.entries(wanted)) if (!sameValue(valueOf(settings, key), value)) rest[key] = value;
    if (!isEmpty(rest)) await tab.files.write(file, editJsonc(latest, rest));
    tab.settings = applyChanges(tab.settings, wanted);
  }

  fileIn(tab, rel) {
    return tab.files.join(tab.dir, ...rel.split('/'));
  }

  // The shared files that a User folder may have, as paths relative to it ('snippets/x.json').
  async sharedNames(files, dir) {
    const names = [...SHARED_FILES];
    for (const [folder, pattern] of Object.entries(SHARED_FOLDERS)) {
      // Lists can come from Linux over SSH. A single name there can
      // contain a Windows separator or stream name on the local machine.
      for (const name of await files.list(files.join(dir, folder))) {
        if (typeof name === 'string' && !/[\\/:\0]/.test(name) && pattern.test(name)) names.push(`${folder}/${name}`);
      }
    }
    return names;
  }

  // What a User folder holds: { text (of settings.json, null when there is none), settings,
  // time, files: Map(relative path -> { text, time }) }, with the times only when asked.
  async snapshot(files, dir, { times = false } = {}) {
    const read = async (file) => ({ text: await files.read(file), time: times ? await files.mtime(file) : 0 });
    const main = await read(files.join(dir, 'settings.json'));
    const found = new Map();
    for (const rel of await this.sharedNames(files, dir)) {
      const file = await read(files.join(dir, ...rel.split('/')));
      if (file.text !== null) found.set(rel, file);
    }
    return { text: main.text, settings: settingsObject(main.text), time: main.time, files: found };
  }

  // The repository's folder: { settings (the text of settings.json, or null), files: Map
  // (relative path -> text), meta: { repo, tabs } or null before it has been made }. Rejects when
  // a part of it cannot be read.
  async load(state) {
    const read = (rel) => readSaved(() => fs.promises.readFile(path.join(state.dir, ...rel.split('/')), 'utf8'), null);
    const files = new Map();
    for (const rel of SHARED_FILES) {
      const text = await read(rel);
      if (text !== null) files.set(rel, text);
    }
    for (const [folder, pattern] of Object.entries(SHARED_FOLDERS)) {
      const entries = await readSaved(() => fs.promises.readdir(path.join(state.dir, folder), { withFileTypes: true }), []);
      for (const { name } of entries.filter((e) => e.isFile() && pattern.test(e.name))) {
        const rel = `${folder}/${name}`;
        const text = await read(rel);
        if (text !== null) files.set(rel, text);
      }
    }
    const made = await read(META);
    let meta = null;
    try {
      meta = JSON.parse(made);
    } catch {
      // Damaged. It counts as not made yet, so the tabs' settings make it again.
    }
    if (!meta || !Array.isArray(meta.tabs)) meta = null;
    return { settings: await read('settings.json'), files, meta };
  }

  // Writes what changed in the repository's folder. repo.json, which says the folder has been
  // made, goes last.
  async save(state, store, saved) {
    const file = (rel) => path.join(state.dir, ...rel.split('/'));
    const write = async (rel, text) => {
      await fs.promises.mkdir(path.dirname(file(rel)), { recursive: true });
      await replaceFile(file(rel), text).catch((error) => {
        // The temporary file has another name each time, and failed() compares them.
        error.dest ??= file(rel);
        throw error;
      });
    };
    if (store.settings !== null && store.settings !== saved.settings) await write('settings.json', store.settings);
    for (const [rel, text] of store.files) if (saved.files.get(rel) !== text) await write(rel, text);
    for (const rel of saved.files.keys()) if (!store.files.has(rel)) await fs.promises.rm(file(rel), { force: true });
    if (store.meta && JSON.stringify(store.meta) !== saved.meta) await write(META, `${JSON.stringify(store.meta, null, 2)}\n`);
  }
}

module.exports = { SettingsSync, changedSettings, mergeSettings, repoIdFor, settingsObject };
