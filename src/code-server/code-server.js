// Starts and stops one code-server process per tab.
const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { t } = require('../i18n');
const { INSTALL_TIMEOUT, cleanEnv, firstErrorLine, DEFAULT_SETTINGS, folderUrl, folderFromUrl, httpStatus, localFiles, pickPort,
  serverFolderFromUrl, serverFolderUrl, unproxiedUrl, writeLanguagePacks, writeSettings,
  launchArgs, launchRuntime, stopSettings, waitReady } = require('./code-server-launch');
const { InstanceManager } = require('./code-server-instances');
const { matchesManifest, installWithRepair } = require('./obsolete');
const { parseExtensionIndex, pendingExtensions } = require('./extension-index');

// The node binary of an extracted code-server release, which every instance runs and which
// says whether the release is there at all.
function serverNode(dir, platform = process.platform) {
  return path.join(dir, 'lib', platform === 'win32' ? 'node.exe' : 'node');
}

function killTree(pid) {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    } catch {
      // Already gone.
    }
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
}

async function isInstalled(dir, entries, id, version) {
  for (const entry of entries) {
    if (!entry.validLocation || entry.id !== id) continue;
    if (version !== undefined && entry.version !== version) continue;
    try {
      const file = path.join(dir, entry.relativeLocation, 'package.json');
      if (matchesManifest(entry, JSON.parse(await fs.promises.readFile(file, 'utf8')))) return true;
    } catch { /* A missing or unreadable manifest needs repair. */ }
  }
  return false;
}

// The entries of the active index of `dir` (none when it has no extensions.json yet).
async function indexEntries(dir) {
  let text;
  try { text = await fs.promises.readFile(path.join(dir, 'extensions.json'), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return parseExtensionIndex(text).entries;
}

// The lowercase IDs in `entries` whose folder holds their manifest: an entry left by an
// interrupted install is not one, and is planned again.
async function workingIds(dir, entries) {
  const ids = new Set();
  for (const entry of entries) if (entry.id && !ids.has(entry.id) && await isInstalled(dir, entries, entry.id, undefined)) ids.add(entry.id);
  return ids;
}

// Installs `spec` (a VSIX, an ID, or <id>@<version>) by its gallery plan where the manager has
// one: what the extension needs first, then the extension, each pinned to a release past the
// minimum release age and without code-server's own dependency installs, which would take the
// latest. What it needs and has already (in `entries`, the active index) is kept. Resolves false
// when a release is not old enough yet, and nothing was installed.
/** @param {{ extensionsDir: string, installExtension: Function, galleryInstallPlan?: (id: string, version?: string, installed?: Set<string>) => Promise<string[] | null> }} manager
 * @param {string} spec @param {any[]} entries @returns {Promise<boolean>} */
async function installByPlan(manager, spec, entries) {
  const gallery = !spec.toLowerCase().endsWith('.vsix');
  const [id, version = ''] = gallery ? spec.split('@') : [spec];
  const plan = gallery && manager.galleryInstallPlan ? await manager.galleryInstallPlan(id, version, await workingIds(manager.extensionsDir, entries)) : null;
  if (!plan) { await manager.installExtension(spec); return true; }
  if (!plan.length) return false;
  for (const [index, each] of plan.entries()) {
    if (index < plan.length - 1 && await isInstalled(manager.extensionsDir, entries, each.split('@')[0], undefined)) continue;
    await manager.installExtension(each, { dependencies: false });
  }
  return true;
}

class CodeServerManager extends InstanceManager {
  // options: codeServerDir, extensionsDir, dataDir, env (extra environment for every
  // instance), managedSettings (claudeCode.* settings forced into every instance), locale
  // (VS Code display language; '' leaves it to code-server), galleryInstallPlan(id, version)
  // (the pinned specs that install a gallery extension past its minimum release age, its
  // dependencies first; null to install it as it is: extension-management.js)
  /**
   * @param {{ codeServerDir?: string, extensionsDir: string, dataDir: string, env?: Record<string, string>,
   *   managedSettings?: Record<string, any>, locale?: string, codexLauncher?: string, deliveryKey?: (tabId: string) => string | undefined, runtime?: object, gallerySpecs?: () => import('./extension-index').ExtensionSpec[],
   *   galleryInstallPlan?: (id: string, version?: string, installed?: Set<string>) => Promise<string[] | null> }} options
   */
  constructor(options) {
    super();
    this.codeServerDir = options.codeServerDir;
    this.extensionsDir = options.extensionsDir;
    this.dataDir = options.dataDir;
    this.env = options.env;
    this.gallerySpecs = options.gallerySpecs;
    this.galleryInstallPlan = options.galleryInstallPlan;
    this.managedSettings = options.managedSettings;
    this.locale = options.locale;
    this.codexLauncher = options.codexLauncher;
    this.deliveryKey = options.deliveryKey;
    this.runtime = launchRuntime({ spawn, kill: killTree, ...options.runtime });
    fs.mkdirSync(path.join(this.dataDir, 'logs'), { recursive: true });
  }

  get nodeExe() {
    return serverNode(this.codeServerDir);
  }

  // A human-readable problem with the code-server install, or null.
  checkInstall() {
    if (!fs.existsSync(this.nodeExe)) return t('code-server is not found: {path}', { path: this.nodeExe });
    return null;
  }

  baseArgs(userDataDir) {
    return [
      this.codeServerDir,
      '--config', path.join(this.dataDir, 'code-server.yaml'),
      '--user-data-dir', userDataDir,
      '--extensions-dir', this.extensionsDir,
    ];
  }

  // Check only requested manifests. A snapshot may be hundreds of MiB.
  /** @param {import('./extension-index').ExtensionSpec[]} extensions */
  async ensureExtensions(extensions) {
    await fs.promises.mkdir(this.extensionsDir, { recursive: true });
    // Leave temporary directories alone. An installer may still own them after a crash.
    this.interruptedFolders = (await fs.promises.readdir(this.extensionsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(entry.name))
      .map((entry) => entry.name);
    const entries = await indexEntries(this.extensionsDir);
    const pending = await pendingExtensions(extensions, (id, version) => isInstalled(this.extensionsDir, entries, id, version));
    // Read again after an install: it can have installed what the next one needs.
    for (const [index, spec] of pending.entries()) await installByPlan(this, spec, index ? await indexEntries(this.extensionsDir) : entries);
  }

  // Installs `spec` (a VSIX, an ID, or <id>@<version>) by its gallery plan (installByPlan).
  /** @param {string} spec @returns {Promise<boolean>} */
  async installGallery(spec) {
    return installByPlan(this, spec, await indexEntries(this.extensionsDir));
  }

  // Installs an extension into extensionsDir: an id, <id>@<version> (also to go back to an
  // older version), or a VSIX path. A version it replaces is marked obsolete, and the next
  // code-server that serves a page deletes its folder.
  // `dependencies: false` leaves out the extension's pack members and dependencies, which the
  // caller installs itself at pinned versions (a VSIX always leaves them out).
  /** @param {string} extension @param {{ dependencies?: boolean }} [options] @returns {Promise<void>} */
  installExtension(extension, { dependencies = true } = {}) {
    const id = extension.toLowerCase().endsWith('.vsix')
      ? path.basename(extension).replace(/-\d+\.\d+\.\d+.*\.vsix$/i, '')
      : extension.split('@')[0];
    return this.trackInstall(() => installWithRepair(this.extensionsDir, id.toLowerCase(), () => this.runInstall(extension, { dependencies })));
  }

  /** @param {string} extension @param {{ dependencies?: boolean }} [options] @returns {Promise<void>} */
  runInstall(extension, { dependencies = true } = {}) {
    // Worktabs selects snapshot pack members itself, including unsupported exclusions.
    const name = extension.toLowerCase().endsWith('.vsix') ? path.basename(extension) : extension;
    return new Promise((resolve, reject) => {
      execFile(
        this.nodeExe,
        [...this.baseArgs(path.join(this.dataDir, 'install')), '--install-extension', extension, '--force',
          ...(!dependencies || extension.toLowerCase().endsWith('.vsix') ? ['--vscode-option', 'do-not-include-pack-dependencies'] : [])],
        { env: cleanEnv({ EXTENSIONS_GALLERY: undefined }), windowsHide: true, timeout: INSTALL_TIMEOUT },
        (error, _stdout, stderr) => {
          if (!error) return resolve();
          reject(new Error(`${name}: ${firstErrorLine(stderr, error.message)}`));
        },
      );
    });
  }

  /** @returns {Promise<void>} */
  uninstallExtension(id) {
    return new Promise((resolve, reject) => execFile(this.nodeExe,
      [...this.baseArgs(path.join(this.dataDir, 'install')), '--uninstall-extension', id],
      { env: cleanEnv({ EXTENSIONS_GALLERY: undefined }), windowsHide: true, timeout: 5 * 60 * 1000 },
      (error) => error ? reject(error) : resolve()));
  }

  // Extension activations in the extension host log of the instance's start at or after
  // `since` (ms): { activated: Set, failed: Set } of lowercase extension ids.
  async extensionActivation(tabId, since) {
    const result = { activated: new Set(), failed: new Set() };
    const logs = path.join(this.dataDir, 'instances', tabId, 'logs');
    let latest;
    let hosts;
    try {
      // One folder per start, named by its local time (20260927T222921).
      latest = (await fs.promises.readdir(logs)).sort().pop();
      if (!latest || (await fs.promises.stat(path.join(logs, latest))).mtimeMs < since - 1000) return result;
      hosts = await fs.promises.readdir(path.join(logs, latest));
    } catch {
      return result;
    }
    for (const dir of hosts.filter((d) => d.startsWith('exthost'))) {
      let text;
      try {
        text = await fs.promises.readFile(path.join(logs, latest, dir, 'remoteexthost.log'), 'utf8');
      } catch {
        continue;
      }
      for (const [, id] of text.matchAll(/_doActivateExtension ([\w.-]+)/g)) result.activated.add(id.toLowerCase());
      for (const [, id] of text.matchAll(/Activating extension '?([\w.-]+?)'? failed/g)) result.failed.add(id.toLowerCase());
    }
    return result;
  }

  userDataDir(tabId) {
    return path.join(this.dataDir, 'instances', tabId);
  }

  // `preferredPort` should be the port this tab used before: VS Code web keeps its workbench
  // state (open editors, including Claude conversation tabs) in browser storage per origin,
  // so a new port starts from an empty workbench. `avoid`: the ports other tabs keep, which a
  // new port must not be (tab-ports.js). `shareSettings`: see writeSettings. `settings`: managed
  // settings of this start only, over managedSettings. `owner` is returned with exit events so
  // the tab lifecycle can ignore events from an earlier start of this ID.
  async start(tabId, folder, preferredPort = 0, { shareSettings = null, avoid = new Set(), owner = null, settings = {}, onStage = (_stage) => {} } = {}) {
    this.stop(tabId);
    onStage({ phase: 'server' });
    const port = await this.runtime.pickPort(preferredPort, avoid);
    const userDataDir = this.userDataDir(tabId);
    const shared = await this.runtime.prepare({
      files: localFiles, extensionsDir: this.extensionsDir, userDataDir, gallerySpecs: this.gallerySpecs,
      userDir: (id) => path.join(this.userDataDir(id), 'User'),
      managed: { ...this.managedSettings, ...settings }, shareSettings,
      wrapperOptions: { node: this.nodeExe, nativeLauncher: this.codexLauncher, deliveryKey: this.deliveryKey?.(tabId) },
    });
    let instance;
    try {
      const { sessionKey, cookie } = this.runtime.authentication(tabId);
      const log = await fs.promises.open(path.join(this.dataDir, 'logs', `code-server-${tabId}.log`), 'a');
      let proc;
      try {
        if (this.shuttingDown) throw new Error(t('code-server was stopped while starting'));
        proc = this.runtime.spawn(this.nodeExe, launchArgs({ baseArgs: this.baseArgs(userDataDir), port, tabId, locale: this.locale, folder }), {
          env: cleanEnv({ ...this.env, WORKTABS_TAB_ID: tabId, HASHED_PASSWORD: sessionKey }),
          stdio: ['ignore', log.fd, log.fd], windowsHide: true, detached: process.platform !== 'win32',
        });
      } finally {
        // Attach the exit and error listeners before yielding to the child.
        log.close().catch(() => {});
      }
      instance = { proc, port, started: false, stopping: false, shared, owner };
      this.instances.set(tabId, instance);
      proc.on('exit', (code) => this.instanceEnded(tabId, instance, code));
      proc.on('error', (error) => {
        instance.error = error;
        this.instanceFailed(tabId, instance);
      });
      await waitReady({ port, runtime: this.runtime, current: () => this.isCurrent(tabId, instance),
        error: () => instance.error ? new Error(t('Could not start code-server: {error}', { error: instance.error.message }))
          : proc.exitCode !== null ? new Error(t('code-server ended (code {code})', { code: proc.exitCode })) : null });
      instance.started = true;
      return { port, cookie };
    } catch (error) {
      if (instance) this.stop(tabId, instance);
      else stopSettings({ shared });
      throw error;
    }
  }

  // Ends the instance's process tree (InstanceManager.stop): stopping only the node process would
  // leave its children (extension host, claude processes) running on Windows.
  endInstance(instance) {
    if (instance.proc.pid && instance.proc.exitCode === null) this.runtime.kill(instance.proc.pid);
  }

  folderUrl(port, folder) {
    return folderUrl(port, folder);
  }

  // The folder that a URL of one of this manager's instances points at, or null.
  folderFromUrl(url) {
    return folderFromUrl(url, this.ports());
  }

  // Deletes what the tab's VS Code kept (open editors, Claude tabs), when its folder is gone.
  // The settings it shared stay with its repository.
  removeInstanceData(tabId) {
    fs.rm(this.userDataDir(tabId), { recursive: true, force: true, maxRetries: 5 }, () => {});
  }
}

module.exports = {
  CodeServerManager,
  DEFAULT_SETTINGS,
  folderUrl,
  httpStatus,
  localFiles,
  pickPort,
  serverFolderFromUrl,
  serverFolderUrl,
  serverNode,
  unproxiedUrl,
  writeLanguagePacks,
  writeSettings,
};
