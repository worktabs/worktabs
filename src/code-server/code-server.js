// Starts and stops one code-server process per tab.
const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { t } = require('../i18n');
const { checkedAccountEnv } = require('../agents/account-env');
const { INSTALL_TIMEOUT, cleanEnv, firstErrorLine, DEFAULT_SETTINGS, folderUrl, folderFromUrl, httpStatus, localFiles, pickPort,
  serverFolderFromUrl, serverFolderUrl, unproxiedUrl, writeLanguagePacks, writeSettings,
  launchArgs, launchRuntime, launchStorage, stopSettings, waitReady } = require('./code-server-launch');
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

class CodeServerManager extends InstanceManager {
  // options: codeServerDir, extensionsDir, dataDir, env (extra environment for every
  // instance), managedSettings (claudeCode.* settings forced into every instance), locale
  // (VS Code display language; '' leaves it to code-server), galleryInstallSpec(id) (what
  // installs a missing gallery extension: its ID pinned to a release past the minimum release
  // age, or null to leave it out for now: extension-management.js), galleryInstalled(id) and
  // galleryFailed(id, version, error) (told how the install of a gallery extension went)
  /**
   * @param {{ codeServerDir?: string, extensionsDir: string, dataDir: string, env?: Record<string, string>,
   *   managedSettings?: Record<string, any>, locale?: string, codexLauncher?: string, deliveryKey?: (tabId: string) => string | undefined, runtime?: object, gallerySpecs?: () => import('./extension-index').ExtensionSpec[],
   *   galleryInstallSpec?: (id: string) => Promise<string | null>, galleryInstalled?: (id: string) => void,
   *   galleryFailed?: (id: string, version: string | null, error: Error) => void,
   *   outbound?: (tabId: string, base: Record<string, string | undefined>) => Promise<{ env: Record<string, string>, watch: (pid: number) => void, close: () => void } | null> }} options
   */
  constructor(options) {
    super();
    this.codeServerDir = options.codeServerDir;
    this.extensionsDir = options.extensionsDir;
    this.dataDir = options.dataDir;
    this.env = options.env;
    // Outbound recording (core-service.js): the proxy variables of a scope for one launch of a
    // tab, given the environment it would otherwise get, and how to close that scope when the
    // launch ends. Null while recording is off, so tabs start with the environment they always had.
    this.outbound = options.outbound;
    this.gallerySpecs = options.gallerySpecs;
    this.galleryInstallSpec = options.galleryInstallSpec;
    this.galleryInstalled = options.galleryInstalled;
    this.galleryFailed = options.galleryFailed;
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
    let text;
    try { text = await fs.promises.readFile(path.join(this.extensionsDir, 'extensions.json'), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const { entries } = parseExtensionIndex(text);
    const pending = await pendingExtensions(extensions, (id, version) => isInstalled(this.extensionsDir, entries, id, version));
    // A gallery extension from `extensions` that fails is told to galleryFailed, and the start goes
    // on without it (#400). Any other failure (a VSIX, a snapshot, the helper) stops the start,
    // once the rest are tried.
    const blocking = [];
    for (const spec of pending) {
      const gallery = Boolean(this.galleryFailed) && !spec.toLowerCase().endsWith('.vsix');
      let install = spec;
      try {
        if (this.galleryInstallSpec) install = await this.galleryInstallSpec(spec);
        if (!install) continue;
        await this.installExtension(install);
        if (gallery) this.galleryInstalled?.(spec.split('@')[0]);
      } catch (error) {
        if (gallery) this.galleryFailed(spec.split('@')[0], install?.split('@')[1] || null, error);
        else blocking.push(error);
      }
    }
    if (blocking.length) throw new Error(blocking.map((error) => error.message).join('\n'), { cause: blocking[0] });
  }

  // Installs an extension into extensionsDir: an id, <id>@<version> (also to go back to an
  // older version), or a VSIX path. A version it replaces is marked obsolete, and the next
  // code-server that serves a page deletes its folder.
  /** @returns {Promise<void>} */
  installExtension(extension) {
    const id = extension.toLowerCase().endsWith('.vsix')
      ? path.basename(extension).replace(/-\d+\.\d+\.\d+.*\.vsix$/i, '')
      : extension.split('@')[0];
    return this.trackInstall(() => installWithRepair(this.extensionsDir, id.toLowerCase(), () => this.runInstall(extension)));
  }

  /** @returns {Promise<void>} */
  runInstall(extension) {
    // Worktabs selects snapshot pack members itself, including unsupported exclusions.
    const name = extension.toLowerCase().endsWith('.vsix') ? path.basename(extension) : extension;
    return new Promise((resolve, reject) => {
      execFile(
        this.nodeExe,
        [...this.baseArgs(path.join(this.dataDir, 'install')), '--install-extension', extension, '--force',
          ...(extension.toLowerCase().endsWith('.vsix') ? ['--vscode-option', 'do-not-include-pack-dependencies'] : [])],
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
  async start(tabId, folder, preferredPort = 0, { shareSettings = null, avoid = new Set(), owner = null, settings = {}, onStage = (_stage) => {}, accountEnv = undefined } = {}) {
    const accounts = checkedAccountEnv(accountEnv, false);
    this.stop(tabId);
    onStage({ phase: 'server' });
    const port = await this.runtime.pickPort(preferredPort, avoid);
    const storage = launchStorage(localFiles, tabId, (id) => this.userDataDir(id), accounts);
    const shared = await this.runtime.prepare({
      files: localFiles, extensionsDir: this.extensionsDir, ...storage, gallerySpecs: this.gallerySpecs,
      managed: { ...this.managedSettings, ...settings }, shareSettings,
      wrapperOptions: { node: this.nodeExe, nativeLauncher: this.codexLauncher, deliveryKey: this.deliveryKey?.(tabId) },
    });
    let instance;
    try {
      const { sessionKey, cookie } = this.runtime.authentication(tabId);
      const outbound = this.outbound ? await this.outbound(tabId, cleanEnv({ ...this.env })) : null;
      let proc;
      try {
        const log = await fs.promises.open(path.join(this.dataDir, 'logs', `code-server-${tabId}.log`), 'a');
        try {
          if (this.shuttingDown) throw new Error(t('code-server was stopped while starting'));
          proc = this.runtime.spawn(this.nodeExe, launchArgs({ baseArgs: this.baseArgs(storage.userDataDir), port, tabId, locale: this.locale, folder }), {
            env: cleanEnv({ ...this.env, ...outbound?.env, ...accounts, WORKTABS_TAB_ID: tabId, HASHED_PASSWORD: sessionKey }),
            stdio: ['ignore', log.fd, log.fd], windowsHide: true, detached: process.platform !== 'win32',
          });
        } finally {
          // Attach the exit and error listeners before yielding to the child.
          log.close().catch(() => {});
        }
      } catch (error) {
        outbound?.close();
        throw error;
      }
      if (proc.pid) outbound?.watch(proc.pid);
      instance = { proc, port, started: false, stopping: false, shared, owner };
      this.instances.set(tabId, instance);
      // The scope lives as long as this launch's process: its children (extension host, agents,
      // terminals) end with it.
      proc.on('exit', (code) => {
        outbound?.close();
        this.instanceEnded(tabId, instance, code);
      });
      proc.on('error', (error) => {
        outbound?.close();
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
