// Starts and stops the code-server instances of the tabs whose folders are in one WSL
// distribution, the way VS Code's WSL extension runs its server: only the window stays on
// Windows. The Linux build of code-server runs in the distribution with an extensions folder of
// its own (the extensions need their Linux builds), so the terminal, git, tasks, language
// servers and the claude that the Claude Code extension starts all run there. code-server starts
// without the shell's start-up files; like VS Code's server, it resolves the user's shell
// environment for its extension host itself.
//
// The work in the distribution goes through its agent (wsl-agent.js), which the app writes into
// ~/.worktabs/bin and runs with code-server's node. The agent also takes the hooks, which cannot
// reach the app's endpoint on Windows.
const { forward, prepareSshState, sshHost } = require('../wsl/ssh');
const { InstanceManager } = require('./code-server-instances');
const { APPEARANCE_DEFAULTS } = require('./editor-defaults');
const { parseExtensionIndex, pendingExtensions, readExtensionIndex, vsixIdentity } = require('./extension-index');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const semver = require('semver');
const { pipeline, Readable } = require('stream');
const { browserRelease } = require('../wsl/ssh-browser');
const {
  firstErrorLine, sanitizedError, SYSTEM_CA_ENV, INSTALL_TIMEOUT,
  serverFolderFromUrl,
  serverFolderUrl,
  launchArgs, launchAuthentication, launchRuntime, launchStorage, waitReady,
} = require('./code-server-launch');
const { hookSettings } = require('../conversations/hooks');
const { t } = require('../i18n');
const { checkedAccountEnv } = require('../agents/account-env');
const { countingStream, progressReporter } = require('../util');
const { parseLinuxPath, shellQuote, windowsPath, wslDistro } = require('../wsl/wsl');

// `uname -m` -> the architecture in code-server's release names.
const ARCHS = { x86_64: 'amd64', aarch64: 'arm64' };
const AGENT_SOURCE = path.join(__dirname, '..', 'wsl', 'wsl-agent.js');
const WRAP_SOURCE = path.join(__dirname, '..', 'wsl', 'wsl-claude-wrap.sh');

// The extensions an extensions.json lists: lowercase id -> version.
function installedVersions(text) {
  try { return parseExtensionIndex(text).versions; } catch { return new Map(); }
}

// What unpinned-extensions.json records: lowercase id -> the Windows tabs' version when the
// distribution last took the latest release of that extension.
function takenVersions(text) {
  let value = null;
  try { value = JSON.parse(text); } catch { /* none recorded yet */ }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Map();
  return new Map(Object.entries(value).filter(([, version]) => typeof version === 'string'));
}

// Whether an installed version is older than the Windows tabs' one.
function olderThan(version, windows) {
  return Boolean(semver.valid(version) && semver.valid(windows) && semver.lt(version, windows));
}

// What went wrong in a failed command: its first error line, else its first line.
function firstError(error) {
  return firstErrorLine(error.stderr, error.message);
}

/** @typedef {{ phase: 'prepare'|'sync-wait'|'compare'|'server' } |
 *   { phase: 'transfer'|'install', queue: string[], index: number, bytes?: number, total?: number }} StartupStage */

class WslCodeServerManager extends InstanceManager {
  // options: distro (its name), dataDir (the app's, on Windows: downloads and logs), version()
  // (the code-server version the tabs run), download({ version, name, onProgress })
  // (resolves the archive's path on Windows), extensions (ids, and VSIX files on Windows),
  // windowsExtensionsDir (the extension versions to install: those the Windows tabs have),
  // hooks (the HookServer), locale, managedSettings (as for CodeServerManager, without the
  // claude wrapper, which is this distribution's), log(line) (what went wrong without stopping
  // a tab), agentEnv (each agent's local MCP launch key, by its variable: given to WSL tabs, whose
  // wrappers ask for a token through the WSL agent, and not to SSH tabs), deliveryKey(tabId)
  // (the Codex wrapper's delivery key for a WSL tab, as CodeServerManager has it; SSH tabs get none)
  /**
   * @param {{ distro: string, dataDir: string, version?: () => string,
   *   download?: (options: { version: string, name: string, onProgress: (mb: number, totalMb: number) => void }) => Promise<string>,
   *   extensions?: string[], extensionSpecs?: (target: string) => import('./extension-index').ExtensionSpec[], unpinnedExtensions?: string[],
   *   beforeSync?: (target: string, onProgress: (text: string) => void) => Promise<void> | void,
   *   galleryInstallSpec?: (id: string, target: string) => Promise<string | null>, galleryInstalled?: (id: string, target: string, distro: string) => void,
   *   galleryFailed?: (id: string, target: string, version: string | null, error: Error, distro: string) => void,
   *   windowsExtensionsDir?: string, hooks: { token: string },
   *   locale?: string, managedSettings?: Record<string, any>, log?: (line: string) => void,
   *   browserFetch?: (url: string, options: { signal: AbortSignal }) => Promise<Response>,
   *   persistent?: boolean, hosted?: boolean, runtime?: object, wsl?: any, agentEnv?: Record<string, string>, deliveryKey?: (tabId: string) => string | undefined }} options
   */
  constructor(options) {
    super();
    this.distro = options.distro;
    this.host = sshHost(this.distro);
    this.persistent = !!this.host && options.persistent === true;
    this.hosted = this.persistent && options.hosted === true;
    this.browserFetch = options.browserFetch;
    this.dataDir = options.dataDir;
    this.version = options.version;
    this.download = options.download;
    this.extensions = options.extensions;
    this.extensionSpecs = options.extensionSpecs;
    // Readies the snapshots of the distribution's target (agents from Open VSX) before the
    // extensions are synced. Known only once the distribution has said its architecture.
    this.beforeSync = options.beforeSync;
    // What installs a gallery extension that Windows has no version of: its ID pinned to a
    // release past the minimum release age, or null to leave it out for now.
    this.galleryInstallSpec = options.galleryInstallSpec;
    // Told of each gallery extension installed, also at the Windows version, so that Settings no
    // longer says why it is missing.
    this.galleryInstalled = options.galleryInstalled;
    // Told of each gallery extension whose lookup or install failed: the sync goes on (#400).
    this.galleryFailed = options.galleryFailed;
    this.unpinnedExtensions = options.unpinnedExtensions;
    this.windowsExtensionsDir = options.windowsExtensionsDir;
    this.hooks = options.hooks;
    this.locale = options.locale;
    this.managedSettings = options.managedSettings;
    this.log = options.log;
    this.agentEnv = options.agentEnv || null;
    this.deliveryKey = this.host ? undefined : options.deliveryKey;
    // The Codex wrappers' delivery streams the agent holds for the app (deliveryStream), by link
    // number: what to run when one ends.
    /** @type {Map<number, () => void>} */
    this.links = new Map();
    // The port the agent keeps bound for each WSL tab, also while it is suspended (wsl-agent.js
    // openPort).
    /** @type {Map<string, number>} */
    this.boundPorts = new Map();
    this.runtime = { forward, ...launchRuntime(options.runtime) };
    this.wsl = options.wsl || wslDistro(this.distro);
    this.seq = 0;
    this.home = null; // the distribution's $HOME, once read
    this.codeServerDir = null; // the code-server the tabs start on, once prepared
    this.preparing = null;
    this.syncing = null; // the extension sync running, see syncExtensions
    // The instances' files, as code-server.js's localFiles has them on Windows.
    this.files = {
      join: path.posix.join,
      read: (file) => this.wsl.readFile(file),
      write: (file, text, mode) => this.wsl.writeFile(file, text, mode),
      chmod: (file, mode) => this.wsl.exec('chmod', [mode.toString(8), file]),
      remove: (file) => this.wsl.removeFile(file),
      list: (dir) => this.wsl.listFiles(dir),
      mtime: (file) => this.wsl.mtime(file),
      watch: (folders, onChange) => this.wsl.watch(folders, onChange),
    };
    this.wsl.on('instance-exit', (key, code) => this.onExit(key, code));
    this.wsl.on('link-close', (link) => this.endLink(link));
    this.wsl.on('agent-exit', () => {
      // Its links ended with it, and their numbers start again.
      for (const link of [...this.links.keys()]) this.endLink(link);
      this.boundPorts.clear();
      for (const instance of [...this.instances.values()]) this.onExit(instance.key, this.host ? t('SSH connection ended') : t('The WSL agent ended'));
    });
    this.wsl.on('output', (key, text) => {
      const [tabId, instance] = this.byKey(key);
      if (!tabId) return;
      instance.output = (instance.output + text).slice(-4000);
      fs.appendFile(this.logFile(tabId), text, () => {});
    });
    // A Claude Code session's inbox stays with the agent, which posts to it (wsl-agent.js inboxPost).
    this.wsl.on('request', (route, tabId, pid, raw, handle) => this.emit('request', route, tabId, pid ? this.procId(pid) : null, raw,
      handle && pid ? { socket: `wsl:${handle}`, token: '', post: (/** @type {string} */ text) => this.wsl.request({ op: 'inboxPost', handle, text }, 10000) } : null));
    this.wsl.on('proc-exit', (pid) => this.emit('proc-exit', this.procId(pid)));
    // A request that needs the app's answer (wsl-agent.js ask): route, tab, the wrapper's process
    // as the app names it, and the rest as the agent sent it; reply({ status, type, body }) answers.
    this.wsl.on('ask', (/** @type {any} */ message) => {
      const { ask, event: _event, proc, ...request } = message;
      this.emit('ask', { ...request, proc: proc ? this.procId(proc) : null },
        (/** @type {{ status: number, type?: string, body?: string }} */ reply) => this.wsl.answer(ask, reply));
    });
  }

  get base() {
    return this.host ? `${this.home}/.worktabs/ssh/${this.host}` : `${this.home}/.worktabs`;
  }

  // The extension target of the distribution's architecture (known after prepare).
  get target() {
    return `linux-${this.arch === 'arm64' ? 'arm64' : 'x64'}`;
  }

  get extensionsDir() {
    return `${this.base}/extensions`;
  }

  get hookSettingsFile() {
    return `${this.base}/hook-settings.json`;
  }

  // Where the agents in the distribution reach local MCP: the WSL agent relays it to the app's
  // listener, which this machine's 127.0.0.1 is not from there.
  get mcpUrl() {
    return this.hookUrl ? new URL('/mcp', this.hookUrl).href : null;
  }

  get nodeExe() {
    return `${this.codeServerDir}/lib/node`;
  }

  // Claude Code's settings folder in this distribution: CLAUDE_CONFIG_DIR as the user's shell
  // sets it, since the extension host, and so claude, starts with that environment; else
  // ~/.claude. Null without a running agent or a known home, and for SSH hosts, which get no
  // delivery: the caller keeps the review flow.
  async claudeConfigDir() {
    if (this.host || !this.home || !this.wsl.agent) return null;
    const value = (await this.wsl.exec(this.nodeExe, ['-p', 'process.env.CLAUDE_CONFIG_DIR || ""'], { shellEnv: true, timeout: 5000 })).trim();
    return value ? path.posix.resolve(this.home, value) : path.posix.join(this.home, '.claude');
  }

  /**
   * The delivery stream of a Codex wrapper in this distribution, which the agent holds as `link`
   * (wsl-agent.js relayDelivery), for DeliveryLinks.open. onClose(fn) runs fn once it ends: when
   * the wrapper goes, the agent ends, or a write finds it gone.
   * @param {number} link
   */
  deliveryStream(link) {
    const agent = this.wsl.agent;
    let open = true;
    let closing = () => {};
    const close = () => {
      if (!open) return;
      open = false;
      this.links.delete(link);
      closing();
    };
    return {
      /** @param {{ until: number, [key: string]: unknown }} command */
      write: ({ until, ...command }) => {
        if (!open) return;
        this.wsl.request({ op: 'linkWrite', link, command, ttl: until - Date.now() }, 10000).catch(close);
      },
      end: () => {
        if (!open) return;
        close();
        this.wsl.request({ op: 'linkClose', link }, 10000).catch(() => {});
      },
      closed: () => !open || this.wsl.agent !== agent,
      /** @param {() => void} fn */
      onClose: (fn) => {
        closing = fn;
        if (!open || this.wsl.agent !== agent) close();
        else this.links.set(link, close);
      },
    };
  }

  endLink(link) {
    const close = this.links.get(link);
    this.links.delete(link);
    close?.();
  }

  // A claude process in this distribution, as the SessionTracker names it: its pid alone
  // could be a process of Windows or of another distribution.
  procId(pid) {
    return `wsl:${this.distro}:${pid}`;
  }

  logFile(tabId) {
    return path.join(this.dataDir, 'logs', `code-server-${tabId}.log`);
  }

  byKey(key) {
    return [...this.instances].find(([, instance]) => instance.key === key) || [];
  }

  // The code-server the tabs are to start on: the app's release.
  wantedDir() {
    return `${this.base}/code-server/code-server-${this.version()}-linux-${this.arch}`;
  }

  // Whether the agent runs and the tabs can start on the wanted code-server.
  ready() {
    return Boolean(this.home && this.wsl.agent && this.codeServerDir === this.wantedDir());
  }

  exists(file) {
    return this.wsl.exec('test', ['-e', file]).then(() => true, () => false);
  }

  // Gets the distribution ready for the tabs: code-server there (downloaded first when
  // `install`; without it, resolves false when code-server is missing), the agent running, and
  // the claude wrapper and the hook settings written. onProgress(text, progress) tells what takes
  // long, with the part done of a download whose size is known.
  /** @param {{ install?: boolean, existingOnly?: boolean, onProgress?: (text: string, progress?: number | null) => void }} [options] */
  async prepare({ install = true, existingOnly = false, onProgress = () => {} } = {}) {
    while (this.preparing) await this.preparing.catch(() => {});
    if (this.ready()) return true;
    this.preparing = this.doPrepare(install, onProgress, existingOnly);
    try {
      return await this.preparing;
    } finally {
      this.preparing = null;
    }
  }

  async doPrepare(install, onProgress, existingOnly) {
    if (!this.home) {
      let out;
      try {
        // The first command starts the distribution, which takes a few seconds when it was stopped.
        out = await this.wsl.execDirect('sh', ['-c', 'printf "%s\\n%s\\n" "$HOME" "$(uname -m)"'], { timeout: 60000 });
      } catch (error) {
        if (this.host) throw new Error(t('Could not connect to SSH host {host}: {error}', { host: this.host, error: firstError(error) }), { cause: error });
        throw new Error(t('Could not start WSL {distro}: {error}', { distro: this.distro, error: firstError(error) }), { cause: error });
      }
      const [home, machine] = out.split('\n');
      if (this.host && (!home.startsWith('/') || !Object.hasOwn(ARCHS, machine))) {
        throw new Error(t('Expected a Linux SSH host with a quiet login shell and an x64 or arm64 CPU.'));
      }
      if (!ARCHS[machine]) throw new Error(t('There is no code-server for WSL {distro} ({machine})', { distro: this.distro, machine }));
      this.home = home;
      this.arch = ARCHS[machine];
    }
    if (this.host) await prepareSshState(this.wsl, this.base);
    if (existingOnly) return this.attachForStop();
    const dir = this.wantedDir();
    if (!(await this.exists(`${dir}/lib/node`))) {
      if (!install) return false;
      await this.installCodeServer(onProgress);
    }
    const node = `${dir}/lib/node`;
    // The agent runs on the node of the code-server in use; one on an older release is replaced
    // once nothing runs on it.
    if (this.wsl.agent && this.wsl.agent.node !== node && !this.instances.size) await this.wsl.stopAgent();
    if (!this.wsl.agent) await this.startAgent(node);
    // code-server's command for its terminals (and the extension host's programs, such as
    // claude) opens files and folders in the window it runs in, but is named code-server; `code`
    // would find the Windows VS Code at the end of PATH instead. VS Code's server names it code.
    const cli = `${dir}/lib/vscode/bin/remote-cli`;
    await this.wsl.exec('sh', ['-c', '[ -e "$1/code" ] || ln -s code-server "$1/code"', 'sh', cli]).catch(() => {});
    this.codeServerDir = dir;
    if (!this.host && this.wsl.agent.node === node) {
      const root = `${this.base}/code-server`;
      await this.wsl.exec('sh', ['-c', 'for d in "$1"/code-server-*-linux-*; do [ "$d" = "$2" ] || rm -rf "$d"; done', 'sh', root, dir]).catch(() => {});
    }
    return true;
  }

  // Downloads the Linux release on Windows, where the system's proxy settings apply, and
  // extracts it in the distribution.
  async installCodeServer(onProgress) {
    const version = this.version();
    const name = `code-server-${version}-linux-${this.arch}`;
    const archive = await this.download({
      version,
      name,
      onProgress: progressReporter((size, progress) => onProgress(this.host ? t('Downloading code-server {version} for SSH… {progress}', { version, progress: size }) : t('Downloading code-server {version} for WSL… {progress}', { version, progress: size }), progress, size)),
    });
    // The part of the archive tar has read is how far it has gone: it reads only as fast as it
    // writes the files.
    const extracting = this.host ? t('Extracting code-server {version} on {host}…', { version, host: this.host }) : t('Extracting code-server {version} in WSL {distro}…', { version, distro: this.distro });
    onProgress(extracting, 0);
    const { size } = await fs.promises.stat(archive);
    const input = pipeline(fs.createReadStream(archive),
      countingStream(size, progressReporter((_size, progress) => onProgress(extracting, progress))),
      // A tar that stops reading closes the pipe; its own error says why.
      () => {});
    // Extracted beside its place first, so a release cut short never looks installed.
    const script = 'set -e; mkdir -p "$1"; tmp=$(mktemp -d "$1/.extract-XXXXXX"); trap \'rm -rf "$tmp"\' EXIT; tar -xzf - -C "$tmp"; [ -e "$1/$2" ] || mv "$tmp/$2" "$1/$2"';
    try {
      await this.wsl.execDirect('sh', ['-c', script, 'sh', `${this.base}/code-server`, name], {
        input,
        timeout: 10 * 60 * 1000,
      });
    } catch (error) {
      if (this.host) throw new Error(t('Could not extract code-server on {host}: {error}', { host: this.host, error: firstError(error) }), { cause: error });
      throw new Error(t('Could not extract code-server in WSL: {error}', { error: firstError(error) }), { cause: error });
    }
    await fs.promises.rm(archive, { force: true });
  }

  // Check inside the shared operation. A second tab can still be preparing
  // its profile when the first tab finishes installing the browser.
  async ensureBrowser(onProgress) {
    const pin = browserRelease(this.arch);
    const browser = await this.wsl.request({ op: 'hostedBrowser' }, 15000);
    if (browser.sha256 !== pin.sha256) throw new Error(t('Stop the running SSH editors and restart Worktabs to update the SSH service.'));
    if (browser.installed) return;
    const { version, platform } = pin;
    const url = `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-headless-shell-${platform}.zip`;
    const timeout = 10 * 60 * 1000;
    onProgress(t('Downloading headless Chromium {version} for SSH…', { version }), 0);
    try {
      const fetch = this.browserFetch || ((url, options) => require('electron').net.fetch(url, options));
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error('HTTP ' + response.status);
      }
      const progress = progressReporter((_size, fraction) => {
        onProgress(t('Transferring Chromium to {host}…', { host: this.host }), fraction);
      }, { finished: () => onProgress(t('Verifying and extracting Chromium on {host}…', { host: this.host })) });
      const input = pipeline(Readable.fromWeb(response.body), countingStream(pin.size, progress), () => {});
      try {
        await this.wsl.execDirect('flock', ['-x', `${this.base}/browser-install.lock`,
          this.nodeExe, `${this.base}/bin/ssh-browser.js`], { input, timeout });
      } finally {
        input.destroy();
      }
    } catch (error) {
      throw new Error(t('Could not install headless Chromium on {host}: {error}', { host: this.host, error: firstError(error) }), { cause: error });
    }
  }

  // This capability is private to one app data directory and one SSH alias.
  // Never send an installation-wide key or put the capability in ssh argv.
  sshOwner() {
    const dir = path.join(this.dataDir, 'ssh-owners');
    const file = path.join(dir, crypto.createHash('sha256').update(this.host).digest('hex'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const owner = fs.readFileSync(file, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error('Invalid SSH owner file');
    return owner;
  }

  async startAgent(node) {
    const agentFile = `${this.base}/bin/wsl-agent.js`;
    await this.wsl.writeDirect(agentFile, await fs.promises.readFile(AGENT_SOURCE));
    if (this.persistent) {
      for (const file of ['ssh-terminals.js', 'ssh-codex.js', 'ssh-browser.js', 'ssh-hosted.js']) {
        const source = path.join(__dirname, '..', 'wsl', file);
        await this.wsl.writeDirect(`${this.base}/bin/${file}`, await fs.promises.readFile(source));
      }
    }
    if (this.hosted) {
      const { hostedChatScripts } = require('../conversations/immersive-chat');
      const { THEME_SCRIPT } = require('../window/theme');
      await this.wsl.writeDirect(`${this.base}/bin/ssh-chat.json`, JSON.stringify({ ...hostedChatScripts, theme: THEME_SCRIPT }));
    }
    const hookPort = await this.wsl.startAgent(node, agentFile, this.hooks.token, this.persistent ? this.sshOwner() : undefined);
    if (this.persistent) this.hooks.token = this.wsl.agent.hookToken;
    await this.wsl.writeFile(`${this.base}/bin/claude-wrap`, await fs.promises.readFile(WRAP_SOURCE), 0o755);
    this.hookUrl = `http://127.0.0.1:${hookPort}/hook`;
    const settings = hookSettings(this.hookUrl, `${shellQuote(node)} ${shellQuote(agentFile)} hook`);
    await this.wsl.writeFile(this.hookSettingsFile, `${JSON.stringify(settings, null, 2)}\n`);
  }

  // Installs in the distribution the extensions the Windows tabs have, at their versions (the
  // tested ones, or those an update brought): each one missing, and each at another version
  // with `force` (an update) or while no tab runs here. Installing marks the version it replaces
  // obsolete, and the next code-server that serves a page deletes it, even while another tab
  // still runs it. The helper extension goes in at the app's version.
  //
  // Unpinned gallery extensions take the latest release from Open VSX instead: when
  // missing, and with `force`. An update skips a distribution not used in its run, so while no
  // tab runs here, one older than the Windows tabs' version also takes the latest (#88). That
  // happens once for each Windows version (unpinned-extensions.json), so a distribution whose
  // newest release is still older does not take it again at every start. If it fails, the tab
  // starts with the version it has, and the next start tries again.
  //
  // One sync runs at a time, as prepare does. The tabs that waited on prepare reach this all at
  // once, and an update's forced sync can come with them. Each would install the same missing
  // extension into the shared extensions folder, where code-server extracts it beside its place
  // and renames it in, and all but the first fail with ENOTEMPTY (#69). A sync that waited reads
  // extensions.json again, so it skips what the one before installed, and a forced one still
  // replaces what it would have. A failed sync does not stop the next: that one tries again.
  /** @param {{ force?: boolean, staging?: boolean, onStage?: (stage: StartupStage) => void }} [options] */
  async syncExtensions({ force = false, staging = false, onStage = () => {} } = {}) {
    if (this.syncing) onStage({ phase: 'sync-wait' });
    while (this.syncing) await this.syncing.catch(() => {});
    this.syncing = this.doSyncExtensions({ force, staging, onStage });
    try {
      return await this.syncing;
    } finally {
      this.syncing = null;
    }
  }

  // Use only an already connected, idle WSL manager. A new start waits on
  // the same sync and rechecks the installed versions even after failure.
  /** @param {string} target @param {(stage: StartupStage) => void} [onStage] */
  async stageSnapshots(target, onStage = () => {}) {
    if (this.host || this.shuttingDown || !this.ready() || target !== this.target ||
        this.instances.size || this.starting || this.syncing || this.preparing) return;
    await this.syncExtensions({ staging: true, onStage });
  }

  /** @param {{ force?: boolean, staging?: boolean, onStage?: (stage: StartupStage) => void }} [options] */
  async doSyncExtensions({ force = false, staging = false, onStage = () => {} } = {}) {
    // Detached editors still use their extensions, even across app upgrades.
    const service = this.persistent ? await this.wsl.request({ op: 'hasEditors' }, 15000) : null;
    if (service?.active) return;
    const agent = this.wsl.agent;
    const connected = () => !staging || (!this.shuttingDown && agent === this.wsl.agent && this.ready());
    onStage({ phase: 'compare' });
    let windowsList = null;
    try {
      windowsList = await fs.promises.readFile(path.join(this.windowsExtensionsDir, 'extensions.json'), 'utf8');
    } catch {
      // Nothing installed on Windows yet: the latest versions.
    }
    const wanted = installedVersions(windowsList);
    const have = installedVersions(await this.wsl.readFile(`${this.extensionsDir}/extensions.json`));
    const takenFile = `${this.base}/unpinned-extensions.json`;
    const taken = takenVersions(await this.wsl.readFile(takenFile));
    const replace = force || !this.instances.size;
    const specs = this.extensionSpecs ? this.extensionSpecs(this.target) : this.extensions;
    // Leave gallery lookups and arbitrary configured VSIX files to an actual start.
    const extensions = staging ? specs.filter((spec) => typeof spec !== 'string' ||
      vsixIdentity(spec)?.id === 'worktabs.worktabs-helper') : specs;
    const pending = await pendingExtensions(extensions, (id, version) =>
      version !== undefined && (have.get(id) === version || (have.has(id) && !replace)));
    const plan = pending.filter((extension) => {
      if (extension.toLowerCase().endsWith('.vsix')) return true;
      const id = extension.toLowerCase();
      const current = have.get(id);
      if (!current) return true;
      if (!replace) return false;
      if (this.unpinnedExtensions?.includes(id)) {
        return force || (olderThan(current, wanted.get(id)) && taken.get(id) !== wanted.get(id));
      }
      return wanted.has(id) ? wanted.get(id) !== current : force;
    });
    const queue = plan.map((file) => vsixIdentity(file)?.id || path.basename(file));
    // A VSIX that fails (a snapshot, the helper, one from `extensions`) fails the sync, once the
    // rest are tried. A gallery extension that fails is recorded for Settings instead (#400); SSH
    // hosts only log it, as Settings shows WSL distributions alone.
    const blocking = [];
    for (const [index, extension] of plan.entries()) {
      if (!connected()) return;
      const item = { index, queue };
      if (extension.toLowerCase().endsWith('.vsix')) {
        try {
          const copy = `${this.base}/vsix/${path.basename(extension)}`;
          // Streamed through wsl.exe rather than sent to the agent: a request is one JSON line, and
          // a VSIX over ~384 MiB (Codex's Linux build) is longer than V8's longest string in base64.
          const { size: total } = await fs.promises.stat(extension);
          if (!connected()) return;
          const input = fs.createReadStream(extension);
          let bytes = 0;
          onStage({ phase: 'transfer', ...item, bytes, total });
          // Observe the stream without switching it into flowing mode before the writer attaches.
          const timer = setInterval(() => {
            if (input.bytesRead === bytes) return;
            bytes = input.bytesRead;
            onStage({ phase: 'transfer', ...item, bytes, total });
          }, 500);
          try {
            await this.wsl.writeDirect(copy, input);
          } finally {
            clearInterval(timer);
            input.destroy();
          }
          if (!connected()) return;
          onStage({ phase: 'install', ...item, total });
          await this.installExtension(copy);
        } catch (error) {
          blocking.push(error);
        }
        continue;
      }
      const id = extension.toLowerCase();
      const unpinned = Boolean(this.unpinnedExtensions?.includes(id));
      const version = unpinned ? null : wanted.get(id);
      const behind = unpinned && have.has(id) && !force;
      // Without a version from Windows, code-server would take the latest release. A failed
      // lookup or install leaves this extension out of this sync, not the ones after it.
      let spec = version ? `${extension}@${version}` : extension;
      try {
        if (!version && this.galleryInstallSpec) spec = await this.galleryInstallSpec(extension, this.target);
        if (!spec) continue;
        onStage({ phase: 'install', ...item });
        await this.installExtension(spec);
      } catch (error) {
        if (behind) this.log?.(`WSL ${this.distro}: ${extension} not updated: ${sanitizedError(error.message)}`);
        else if (this.host) this.log?.(`WSL ${this.distro}: ${extension} not installed: ${sanitizedError(error.message)}`);
        else if (this.galleryFailed) this.galleryFailed(id, this.target, spec?.split('@')[1] || null, error, this.distro);
        else blocking.push(error);
        continue;
      }
      if (!this.host) this.galleryInstalled?.(id, this.target, this.distro);
      if (unpinned && wanted.has(id)) {
        taken.set(id, wanted.get(id));
        await this.wsl.writeFile(takenFile, `${JSON.stringify(Object.fromEntries(taken), null, 2)}\n`);
      }
    }
    if (blocking.length) throw new Error(blocking.map((error) => error.message).join('\n'), { cause: blocking[0] });
    if (this.host && !this.instances.size) await this.syncTerminalProfile(!!service?.terminalProfile);
  }

  // VS Code always lists profiles contributed by the installed manifest.
  // Enable ours only in this host's private copy of the bundled helper.
  // writeLanguagePacks fingerprints this file to invalidate every tab's scan.
  async syncTerminalProfile(enabled) {
    const index = await readExtensionIndex(this.files, this.extensionsDir);
    const helper = index.byId.get('worktabs.worktabs-helper');
    if (!helper?.validLocation || helper.relativeLocation !== helper.id + '-' + helper.version) return;
    const file = this.files.join(this.extensionsDir, helper.relativeLocation, 'package.json');
    const text = await this.files.read(file);
    if (!text) return;
    const manifest = JSON.parse(text);
    const profile = manifest.worktabsSshProfile;
    if (profile?.id !== 'worktabs.ssh' || !!manifest.contributes.terminal === enabled) return;
    if (enabled) manifest.contributes.terminal = { profiles: [profile] };
    else delete manifest.contributes.terminal;
    await this.files.write(file, JSON.stringify(manifest, null, 2) + '\n');
  }

  // Installs an extension into the distribution's extensions folder: an id, <id>@<version>, or
  // the path of a VSIX in the distribution. With the user's shell environment, which may set a
  // proxy, and with Node trusting the distribution's CA store (cleanEnv in code-server-launch.js).
  installExtension(extension) {
    return this.trackInstall(() => this.runInstall(extension));
  }

  async runInstall(extension) {
    const args = [
      ...Object.entries(SYSTEM_CA_ENV).map(([key, value]) => `${key}=${value}`),
      this.nodeExe,
      this.codeServerDir,
      '--config', `${this.base}/code-server.yaml`,
      '--user-data-dir', `${this.base}/install`,
      '--extensions-dir', this.extensionsDir,
      '--install-extension', extension,
      '--force',
      // Snapshot pack members are selected by Worktabs, rather than the gallery.
      ...(extension.toLowerCase().endsWith('.vsix') ? ['--vscode-option', 'do-not-include-pack-dependencies'] : []),
    ];
    try {
      await this.wsl.exec('env', args, { timeout: INSTALL_TIMEOUT, shellEnv: true });
    } catch (error) {
      throw new Error(`${path.posix.basename(extension)}: ${firstError(error)}`, { cause: error });
    }
  }

  // Brings the distribution to what an update installed on Windows: the code-server release and
  // the extension versions. Only for a distribution in use in this run. Its sync waits for that of
  // a tab starting meanwhile (syncExtensions). onProgress as for prepare.
  /** @param {(text: string, progress?: number | null) => void} onProgress */
  async applyUpdate(onProgress) {
    if (!this.home || this.persistent) return;
    await this.prepare({ install: true, onProgress });
    await this.syncExtensions({ force: true });
  }

  userDataDir(tabId) {
    return `${this.base}/instances/${tabId}`;
  }

  // As CodeServerManager.start, for a folder in this distribution (its UNC path).
  // onProgress(text, progress) tells what takes long: downloading code-server (with the part
  // done), installing extensions.
  // `owner` follows the start through a port retry and back with its exit event.
  /**
   * @param {string} tabId
   * @param {string} folder
   * @param {number} [preferredPort]
   * @param {{ onProgress?: (text: string, progress?: number | null) => void, onStage?: (stage: StartupStage) => void, shareSettings?: Function, avoid?: Set<number>, owner?: any, accountEnv?: Record<string, string> }} [options]
   */
  async start(tabId, folder, preferredPort = 0, { onProgress = () => {}, onStage = () => {}, shareSettings = null, avoid = new Set(), owner = null, accountEnv } = {}) {
    const accounts = checkedAccountEnv(accountEnv, true);
    this.stop(tabId);
    const linuxFolder = parseLinuxPath(folder).path;
    // A start can be between sync and registering its instance during port
    // selection. Keep an update from replacing its extensions in that gap.
    this.starting = (this.starting || 0) + 1;
    try {
      onStage({ phase: 'prepare' });
      await this.prepare({ install: true, onProgress });
      if (this.host) await this.wsl.exec('test', ['-d', linuxFolder]).catch((error) => {
        if (error.code !== 1) throw error;
        throw new Error(t('Folder not found on {host}: {folder}', { host: this.host, folder: linuxFolder }));
      });
      if (this.beforeSync) await this.beforeSync(this.target, onProgress);
      await this.syncExtensions({ onStage });
      onStage({ phase: 'server' });
      try {
        return await this.launch(tabId, linuxFolder, preferredPort, shareSettings, avoid, owner, accounts, onProgress);
      } catch (error) {
        if (!preferredPort || !error.portTaken) throw error;
        return await this.launch(tabId, linuxFolder, 0, shareSettings, new Set([...avoid, preferredPort]), owner, accounts, onProgress);
      }
    } finally {
      this.starting--;
    }
  }

  /** @param {(text: string, progress?: number | null) => void} [onProgress] */
  async launch(tabId, linuxFolder, preferredPort, shareSettings, avoid, owner, accounts, onProgress = () => {}) {
    // On Windows, a port the agent keeps bound looks taken: by this tab.
    const port = preferredPort && this.boundPorts.get(tabId) === preferredPort ? preferredPort
      : await this.runtime.pickPort(preferredPort, avoid);
    const storage = launchStorage(this.files, tabId, (id) => this.userDataDir(id), accounts);
    const remote = this.persistent ? await this.wsl.request({
      op: 'findEditor', tabId, folder: linuxFolder, dir: storage.userDataDir,
    }, 15000) : null;
    // A service from an earlier release may still have live editors.
    const existing = remote?.editor;
    if (this.hosted && (!remote?.hostedSupported || (!existing && !remote.browserInstaller))) {
      throw new Error(t('Stop the running SSH editors and restart Worktabs to update the SSH service.'));
    }
    if (existing && (existing.hosted === true) !== this.hosted) {
      throw new Error(t('Stop and close this SSH tab before changing its hosted editor setting.'));
    }
    const terminals = remote?.terminalProfile === true;
    const key = existing?.name ?? `${tabId}:${this.persistent ? crypto.randomUUID() : ++this.seq}`;
    // A disconnected agent may still have an editor writing to this profile.
    if (this.host && !existing) {
      try {
        await this.wsl.request({ op: 'reserveEditor', name: key, dir: storage.userDataDir });
      } catch (error) {
        if (error.code === 'EBUSY') throw new Error(t('This SSH tab is already in use. Close the previous session or wait for it to end, then restart the tab.'), { cause: error });
        if (error.code === 'ENOENT') throw new Error(t('Install flock on the SSH host to open this tab.'), { cause: error });
        throw error;
      }
    }
    let instance;
    let reserved = !!this.host && !existing;
    try {
      const managed = { ...this.managedSettings, 'claudeCode.claudeProcessWrapper': `${this.base}/bin/claude-wrap` };
      // The old bridge released its watchers. Resume them without preparing
      // the live profile. Launch-only managed keys still stay out of sync.
      const shared = existing ? await shareSettings?.({
        files: this.files, userDir: storage.userDir, accountKey: storage.accountKey, resume: true,
        managed: { ...APPEARANCE_DEFAULTS, ...managed, 'chatgpt.cliExecutable': undefined, 'extensions.allowed': undefined,
          ...(terminals && { 'terminal.integrated.defaultProfile.linux': 'Worktabs SSH' }) },
      }) : await this.runtime.prepare({
        files: this.files, extensionsDir: this.extensionsDir, ...storage,
        gallerySpecs: () => this.extensionSpecs?.(this.target) || this.extensions || [],
        managed, shareSettings, sshTerminal: this.host ? terminals : undefined,
        wrapperOptions: { node: this.nodeExe, platform: 'linux', arch: this.arch === 'amd64' ? 'x64' : 'arm64', deliveryKey: this.deliveryKey?.(tabId) },
      });
      instance = { key, port, tunnel: null, started: false, stopping: false, output: '', shared, owner,
        hostedInteractions: this.hosted && remote?.hostedInteractions === true };
      this.instances.set(tabId, instance);
      const { sessionKey, cookie } = existing ? launchAuthentication(tabId, existing.sessionKey) : this.runtime.authentication(tabId);
      await fs.promises.mkdir(path.dirname(this.logFile(tabId)), { recursive: true });
      await fs.promises.appendFile(this.logFile(tabId), `--- ${new Date().toISOString()} WSL ${this.distro} ${linuxFolder}\n`);
      if (this.shuttingDown || !this.isCurrent(tabId, instance)) throw new Error(t('code-server was stopped while starting'));
      if (this.hosted && !existing) {
        this.browserInstall ??= this.ensureBrowser(onProgress).finally(() => { this.browserInstall = null; });
        await this.browserInstall;
        if (this.shuttingDown || !this.isCurrent(tabId, instance)) throw new Error(t('code-server was stopped while starting'));
      }
      const { socket } = existing || await this.wsl.request({ op: 'editorSocket' }, 15000);
      if (!this.isCurrent(tabId, instance)) throw new Error(t('code-server was stopped while starting'));
      if (this.host) {
        const tunnel = this.runtime.forward(this.host, port, socket, () => {
          if (!this.isCurrent(tabId, instance)) return;
          if (this.persistent) return this.onExit(instance.key, t('SSH connection ended'));
          this.stop(tabId, instance);
          if (instance.started) this.emit('exit', tabId, t('SSH connection ended'), owner);
        });
        instance.tunnel = tunnel;
        await tunnel.started;
      } else {
        await this.bindPort(tabId, port, socket);
      }
      if (!this.isCurrent(tabId, instance)) throw new Error(t('code-server was stopped while starting'));
      if (!existing) await this.wsl.request({ op: 'start', name: instance.key, command: this.nodeExe,
        editor: this.persistent ? { tabId, folder: linuxFolder, socket, terminals, hosted: this.hosted } : undefined,
        editorDir: this.host ? storage.userDataDir : undefined,
        args: launchArgs({ baseArgs: [this.codeServerDir, '--config', `${this.base}/code-server.yaml`,
          '--user-data-dir', storage.userDataDir, '--extensions-dir', this.extensionsDir], socket, tabId, locale: this.locale, folder: linuxFolder }),
        env: {
          WORKTABS_TAB_ID: tabId, WORKTABS_HOOK_URL: this.hookUrl, WORKTABS_HOOK_TOKEN: this.hooks.token,
          WORKTABS_CLAUDE_SETTINGS: this.hookSettingsFile, HASHED_PASSWORD: sessionKey, ...SYSTEM_CA_ENV,
          EXTENSIONS_GALLERY: undefined,
          // The claude wrapper runs wsl-agent.js with this node to ask for its token.
          ...(this.agentEnv ? { ...this.agentEnv, WORKTABS_NODE: this.nodeExe } : {}),
          ...accounts,
        },
      });
      reserved = false; // The editor now holds the lock.
      // Probe the actual editor through the tunnel with just this tab's
      // cookie before exposing the host's browser session to the listener.
      const runtime = this.host ? {
        ...this.runtime,
        health: () => this.runtime.health(serverFolderUrl(port, linuxFolder), { Cookie: cookie.name + '=' + cookie.value }),
      } : this.runtime;
      await waitReady({ port, runtime, current: () => this.isCurrent(tabId, instance),
        error: () => (instance.exit === undefined ? null : new Error(t('code-server ended ({reason})', { reason: instance.exit }))) });
      if (this.hosted) {
        try {
          await this.wsl.request({ op: 'hosted', tabId, name: key }, 45000);
        } catch (error) {
          // An unsuccessful first browser launch leaves no usable editor.
          // Never terminate another session because its viewer failed to reconnect.
          if (!existing && this.isCurrent(tabId, instance) && !this.shuttingDown) {
            await this.wsl.request({ op: 'stop', name: key }, 10000).catch(() => {});
          }
          throw error;
        }
        if (this.shuttingDown || !this.isCurrent(tabId, instance)) throw new Error(t('SSH connection ended'));
      }
      instance.started = true;
      if (!existing || !terminals) return { port, cookie };
      // The app accepts a helper registration only after the tab is running.
      return { port, cookie, connected: () => {
        if (this.isCurrent(tabId, instance)) this.wsl.request({ op: 'announceHelper', tabId, name: key }).catch(() => {});
      } };
    } catch (error) {
      if (reserved) await this.wsl.request({ op: 'releaseEditor', name: key }).catch(() => {});
      if (!instance) throw error;
      // Nothing answered: another program may have the port on Windows, so the next start picks
      // one again. A start that was stopped, or whose code-server ended, says nothing about the port.
      if (this.isCurrent(tabId, instance) && instance.exit === undefined) this.unbindPort(tabId);
      if (this.persistent) instance.exit = 'detached';
      this.stop(tabId, instance);
      throw error;
    }
  }

  // Has the agent bind the tab's port, or keep it bound, for the code-server at `socket`.
  /** @param {string} tabId @param {number} port @param {string} socket */
  async bindPort(tabId, port, socket) {
    try {
      await this.wsl.request({ op: 'openPort', tab: tabId, port, socket }, 15000);
    } catch (error) {
      this.boundPorts.delete(tabId);
      throw Object.assign(error, { portTaken: error.code === 'EADDRINUSE' });
    }
    this.boundPorts.set(tabId, port);
  }

  /** @param {string} tabId */
  unbindPort(tabId) {
    if (this.boundPorts.delete(tabId)) this.wsl.request({ op: 'closePort', tab: tabId }).catch(() => {});
  }

  onExit(key, code) {
    const [tabId, instance] = this.byKey(key);
    if (!tabId) return;
    instance.tunnel?.stop();
    instance.exit = code;
    this.instanceEnded(tabId, instance, code);
  }

  // Ends the instance and everything under it (InstanceManager.stop): the agent stops it in the
  // distribution, unless it has ended already.
  endInstance(instance) {
    instance.tunnel?.stop();
    if (this.persistent && this.shuttingDown) return;
    if (instance.exit === undefined) this.wsl.request({ op: 'stop', name: instance.key }).catch(() => {});
  }

  // Stop ordinary agents and their instances. Persistent SSH only closes the bridge on quit.
  stopAll() {
    super.stopAll();
    this.wsl.stopAgent();
  }

  async hostedRequest(tabId, message) {
    const instance = this.instances.get(tabId);
    if (!this.hosted || !instance?.started || instance.stopping || !message) throw new Error(t('Hosted editor unavailable'));
    const result = await this.wsl.request({ op: 'hosted', tabId, name: instance.key, message }, 30000);
    if (!this.isCurrent(tabId, instance)) throw new Error(t('SSH connection ended'));
    return result.data;
  }

  folderUrl(port, folder) {
    return serverFolderUrl(port, parseLinuxPath(folder).path);
  }

  folderFromUrl(url) {
    const folder = serverFolderFromUrl(url, this.ports());
    return folder && folder.startsWith('/') ? windowsPath(this.distro, folder) : null;
  }

  // Closing a sleeping tab must also work after an upgrade or a failed first
  // start. Probe using an installed node without installing or starting a service.
  async attachForStop() {
    if (this.wsl.agent) return true;
    const script = `for node in "$1"/code-server/code-server-*-linux-*/lib/node; do
  if test -x "$node"; then printf %s "$node"; exit 0; fi
done
test ! -e "$1/bin/wsl-agent.js" && printf unused`;
    const node = await this.wsl.execDirect('sh', ['-c', script, 'sh', this.base]);
    if (node === 'unused') return false;
    const file = `${this.base}/bin/wsl-agent.js`;
    await this.wsl.writeDirect(file, await fs.promises.readFile(AGENT_SOURCE));
    const state = await this.wsl.execDirect(node, [file, 'probe-supervisor']);
    if (state === 'inactive') return false;
    if (state !== 'active') throw new Error(t('SSH supervisor unavailable'));
    await this.startAgent(node);
    return true;
  }

  async stopPersistentTab(tabId, folder) {
    if (!this.persistent) return;
    if (!this.wsl.agent && !await this.prepare({ install: false, existingOnly: true })) return;
    await this.wsl.request({ op: 'stopEditor', tabId, folder: parseLinuxPath(folder).path }, 15000);
  }

  removeInstanceData(tabId) {
    this.unbindPort(tabId);
    if (this.home) this.wsl.exec('rm', ['-rf', '--', this.userDataDir(tabId)]).catch(() => {});
  }
}

module.exports = { WslCodeServerManager, installedVersions, vsixIdentity };
