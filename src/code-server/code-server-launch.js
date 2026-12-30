// Shared instance policy and neutral helpers; transport and platform preparation stay in
// the local and WSL managers. Legacy exports in code-server.js remain for callers.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const semver = require('semver');
const { t } = require('../i18n');
const { mergeSettings, settingsObject } = require('./settings-sync');
const { APPEARANCE_DEFAULTS } = require('./editor-defaults');
const { prepareCodex } = require('../codex/codex-launch');
const { AGENTS } = require('../agents/agents');
const { vsixIdentity, readExtensionIndex } = require('./extension-index');
const { readSaved } = require('../read-saved');
const { sleep } = require('../util');

// Variables that a VS Code terminal or a Claude session leaks into child processes. Passed on,
// they reach code-server's extension host and the claude it starts (CLAUDECODE, for one, makes
// claude behave as a nested session), so they are dropped. A deliberate OAuth token is kept.
// CODE_SERVER_PARENT_PID, from a code-server terminal, makes code-server exit with "not spawned
// with IPC".
const LEAKY_ENV = /^(ELECTRON_|VSCODE_|CLAUDE|CODE_SERVER_)/i;
const KEEP_ENV = new Set(['CLAUDE_CODE_OAUTH_TOKEN']);
// code-server reads these as its own login secret; the app sets HASHED_PASSWORD itself.
const DROP_ENV = new Set(['MCP_CONNECTION_NONBLOCKING', 'PASSWORD', 'HASHED_PASSWORD']);

// code-server's Node trusts only its own CA list unless told to also trust the OS store. A proxy
// that inspects HTTPS re-signs certificates with a root CA that only the OS store has, so the
// extension gallery fails with "self-signed certificate in certificate chain" (Electron itself
// trusts the store). Node versions without the option ignore it. Locally, a value the user set
// is kept; WSL sets it for code-server (code-server-wsl.js).
const SYSTEM_CA_ENV = { NODE_USE_SYSTEM_CA: '1' };

// A large VSIX can expand to over a gigabyte while antivirus scans the extracted files.
const INSTALL_TIMEOUT = 15 * 60 * 1000;

function cleanEnv(extra = {}) {
  const env = { ...SYSTEM_CA_ENV };
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV.test(key) && !KEEP_ENV.has(key.toUpperCase())) continue;
    if (DROP_ENV.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

// Node's own warnings on stderr: "(node:123) [DEP0169] DeprecationWarning: ... prone to errors ..."
// and the "(Use `node --trace-deprecation ...` ...)" line after it. They say nothing about what
// failed, and the first one would pass for the error line.
const NODE_WARNING = /^\(node:\d+\) |^\(Use `node --trace-/;

// What went wrong in a failed command's stderr (which may hold a whole stack trace): its first
// error line, else its first line, else `fallback`.
function firstErrorLine(stderr, fallback) {
  const lines = String(stderr || '').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !NODE_WARNING.test(line));
  return lines.find((line) => /error/i.test(line)) || lines[0] || fallback;
}

const MAX_ERROR_LENGTH = 200;

// An install error as Settings, the side bar and the log show it (#400): one line, at most 200
// characters, without paths (they name the user), the credentials, query and fragment of URLs,
// or values that look like secrets.
function sanitizedError(text) {
  let line = String(text ?? '').split(/\r?\n/).map((each) => each.trim()).filter(Boolean).join(' ');
  // Punctuation after a URL ("…?id=x: HTTP 503") belongs to the sentence.
  line = line.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]*[^\s'"<>:.,;)]/gi, (url) => {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'file:' ? '<path>' : `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return '<url>';
    }
  });
  line = line
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\b(?:gh[pousr]_|github_pat_)\w+/g, '***')
    .replace(/([\w-]*(?:token|secret|password|auth|key|sig)[\w-]*["']?\s*[=:]\s*)["']?[^\s"'&,;]+["']?/gi, '$1***')
    // Windows paths (C:\…, \\server\share, \\wsl.localhost\…), then what a space in one left.
    .replace(/(?:\b[a-z]:[\\/]|\\\\)[^\s'"]*/gi, '<path>')
    .replace(/[^\s'"]*\\[^\s'"]*/g, '<path>')
    .replace(/(?<![\w:/.~<>+-])~?\/[^\s'"]+/g, '<path>')
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '***');
  return line.length > MAX_ERROR_LENGTH ? `${line.slice(0, MAX_ERROR_LENGTH - 1)}…` : line;
}

// Resolves `preferred` when it can be bound, otherwise a free port chosen by the OS that is not
// one of `avoid` (those other tabs keep, see tab-ports.js).
async function pickPort(preferred = 0, avoid = new Set()) {
  if (preferred) {
    const server = await listen(preferred).catch(() => null);
    if (server) {
      await closeServer(server);
      return preferred;
    }
  }
  // Each port the OS gives stays bound until one to take turns up, so that it is not given again.
  const held = [];
  try {
    for (;;) {
      const server = await listen(0);
      held.push(server);
      const { port } = server.address();
      if (!avoid.has(port)) return port;
    }
  } finally {
    await Promise.all(held.map(closeServer));
  }
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/** @returns {Promise<void>} */
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function httpStatus(url, headers = {}) {
  return new Promise((resolve) => {
    const req = http.get(url, { headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', () => resolve(0));
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(0);
    });
  });
}

// URL that opens the folder at `serverPath` (as the code-server sees it) in the instance on
// `port`.
function serverFolderUrl(port, serverPath) {
  const encoded = encodeURIComponent(serverPath).replace(/%2F/gi, '/').replace(/%3A/gi, ':');
  return `http://127.0.0.1:${port}/?folder=${encoded}`;
}

// URL that opens `folder` in the instance on `port`. code-server on Windows redirects to
// ?folder=C:\..., which its browser side treats as a relative path and cannot open; the
// /c:/... form resolves, so the URL is always built here.
function folderUrl(port, folder) {
  let p = path.resolve(folder).replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(p)) p = `/${p[0].toLowerCase()}${p.slice(1)}`;
  return serverFolderUrl(port, p);
}

// The folder (as the code-server sees it) that a URL of one of the instances on `ports` points
// at, or null when it is not one of theirs.
function serverFolderFromUrl(url, ports) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== '127.0.0.1' || !ports.includes(Number(parsed.port))) return null;
  return parsed.searchParams.get('folder') || null;
}

// The folder a code-server URL points at, or null when it is not one of ours.
function folderFromUrl(url, ports) {
  const folder = serverFolderFromUrl(url, ports);
  return folder && path.resolve(folder.replace(/^\/([a-zA-Z]:)/, '$1'));
}

// The address a link that code-server sent through its own proxy stands for, or null for any
// other URL. `page` is the URL of the tab that opens the link. VS Code assumes the browser may be on
// another machine than the server, so it turns a link to localhost:<port> (the address a dev
// server prints in the terminal, or "Open in Browser" when it notices a port) into one through
// code-server's proxy: <the page's origin>/proxy/<port>/<path>. That wants code-server's login,
// which the default browser does not have, and strips the start of the path. Here the browser is
// on the same machine, so the link goes back to the port itself, as it read. A tab in WSL reaches
// the distribution's localhost through WSL's forwarding, as the app reaches its code-server.
// code-server's template for the proxy (VSCODE_PROXY_URI) cannot be the port itself instead: its
// page reads the template as a URL, and {{port}} where the port goes is not one.
function unproxiedUrl(url, page) {
  let link;
  let origin;
  try {
    link = new URL(url);
    origin = new URL(page).origin;
  } catch {
    return null;
  }
  const proxied = link.origin === origin && /^\/proxy\/(\d+)(\/.*)?$/.exec(link.pathname);
  return proxied ? `http://localhost:${proxied[1]}${proxied[2] || '/'}${link.search}${link.hash}` : null;
}

// Fill missing values only. VS Code can keep different choices for each repository.
const DEFAULT_SETTINGS = {
  'workbench.startupEditor': 'none',
  // The built-in Copilot chat is not used here. Turning it off saves memory in every instance.
  'chat.disableAIFeatures': true,
  'telemetry.telemetryLevel': 'off',
};

// Access to the files of the instances: those on this machine. The instances in WSL have theirs
// in the distribution, read and written through its agent (code-server-wsl.js).
const localFiles = {
  join: path.join,
  // null when it does not exist. A file that cannot be read rejects: taken for a missing one, it
  // would be replaced, or removed from other tabs (#774).
  read: (file) => readSaved(() => fs.promises.readFile(file, 'utf8'), null),
  async write(file, text) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, text);
  },
  async chmod(file, mode) {
    await fs.promises.chmod(file, mode);
  },
  async remove(file) {
    await fs.promises.rm(file, { force: true });
  },
  // The files (not folders) in a folder; none when it does not exist.
  async list(dir) {
    return (await readSaved(() => fs.promises.readdir(dir, { withFileTypes: true }), [])).filter((e) => e.isFile()).map((e) => e.name);
  },
  async mtime(file) {
    try {
      return (await fs.promises.stat(file)).mtimeMs;
    } catch {
      return null;
    }
  },
  // Watches folders (creating them): onChange(folder, name) for each change in one. Resolves a
  // function that stops it.
  async watch(folders, onChange) {
    for (const folder of folders) await fs.promises.mkdir(folder, { recursive: true });
    const watchers = folders.map((folder) => {
      const watcher = fs.watch(folder, (_event, name) => onChange(folder, name ? String(name) : ''));
      // The folder went away (the worktree was removed): nothing more to watch there.
      watcher.on('error', () => {});
      return watcher;
    });
    return () => {
      for (const watcher of watchers) watcher.close();
    };
  },
};

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// A workbench can restore chats from extension storage. Keep each pair of account homes
// under the tab's original directory so removing the worktree still removes all its data.
// Settings migration must look up the same pair in every worktree of this repository.
function launchStorage(files, tabId, root, accounts) {
  const homes = accounts && JSON.stringify([accounts.CLAUDE_CONFIG_DIR, accounts.CODEX_HOME]);
  const accountKey = homes ? crypto.createHash('sha256').update(homes).digest('hex').slice(0, 16) : '';
  const userDataDir = files.join(root(tabId), accountKey);
  return { userDataDir, accountKey, userDir: (id) => files.join(root(id), accountKey, 'User') };
}

// Writes the settings the instance's VS Code starts with. For a tab in a git repository,
// `shareSettings({ files, userDir, accountKey, managed })` brings its User folder to the settings that the
// repository's worktrees share (settings-sync.js), and resolves a handle whose stop() ends the
// sharing when the instance stops. The editor settings belong to Worktabs, so even
// keys left at their defaults must be excluded from repository sync.
// `userDir(tabId)` is where an instance's User folder is.
async function writeSettings({ files, userDataDir, userDir, accountKey = '', managed, shareSettings }) {
  const settings = { ...APPEARANCE_DEFAULTS, ...managed };
  // A Machine copy redirects VS Code's global updates away from the
  // watched User file. Remove any stale copy of these selectors. The settings include the managed
  // editorActionsLocation (LOCATION in editor-defaults.js). To retire it, clear it here and in User
  // settings rather than stop writing it, or the last value stays in Machine. See #485.
  await mergeSettings(files, files.join(userDataDir, 'Machine', 'settings.json'), {}, {
    ...settings, 'worktabs.colorTheme': undefined, 'worktabs.colorScheme': undefined,
    'worktabs.darkTheme': undefined, 'worktabs.lightTheme': undefined,
  });
  if (shareSettings) return shareSettings({ files, userDir, accountKey, managed: settings });
  await mergeSettings(files, files.join(userDataDir, 'User', 'settings.json'), DEFAULT_SETTINGS, settings);
  return null;
}

// code-server translates its UI with the language packs listed in <user-data-dir>/languagepacks.json,
// which only an install from inside VS Code writes. The app installs extensions through the CLI
// into the shared folder, so it writes the file for each instance the way VS Code would.
async function writeLanguagePacks(files, userDataDir, extensionsDir) {
  let installed;
  try { installed = await readExtensionIndex(files, extensionsDir); }
  catch (error) {
    if (error instanceof SyntaxError || error.code === 'INVALID_EXTENSION_INDEX') return;
    throw error;
  }
  if (!installed.available) return;
  const packs = {};
  const scan = crypto.createHash('sha256').update(extensionsDir);
  for (const extension of installed.entries) {
    if (!extension.id || !extension.validLocation) continue;
    const location = files.join(extensionsDir, extension.relativeLocation);
    // One extension that cannot be read must not keep the tab from starting.
    const text = await files.read(files.join(location, 'package.json')).catch(() => null);
    // A repair can restore a missing manifest without changing extensions.json at all.
    scan.update(JSON.stringify([extension.id, extension.version, extension.relativeLocation, text]));
    const manifest = parseJson(text);
    if (!manifest) continue;
    for (const localization of manifest.contributes?.localizations || []) {
      const pack = (packs[localization.languageId] ||= {
        hash: '',
        extensions: [],
        translations: {},
        label: localization.localizedLanguageName ?? localization.languageName,
      });
      pack.extensions.push({ extensionIdentifier: extension.identifier, version: manifest.version });
      for (const translation of localization.translations || []) {
        pack.translations[translation.id] = files.join(location, translation.path);
      }
    }
  }
  // The hash names the folder of generated translations, so it changes with the pack version.
  for (const pack of Object.values(packs)) {
    const hash = crypto.createHash('md5');
    for (const { extensionIdentifier, version } of pack.extensions) hash.update(extensionIdentifier.id).update(version);
    pack.hash = hash.digest('hex');
  }
  await files.write(files.join(userDataDir, 'languagepacks.json'), JSON.stringify(packs));
  return scan.digest('hex');
}

// VS Code validates the cached list after the extension host has already started. Drop only
// this tab's user scans before launch, including other locales the tab may switch back to.
async function refreshExtensionScan(files, userDataDir, fingerprint) {
  if (!fingerprint) return;
  const stamp = files.join(userDataDir, 'worktabs-extension-scan');
  if (await files.read(stamp).catch(() => null) === fingerprint) return;
  const dir = files.join(userDataDir, 'CachedProfilesData', '__default__profile__');
  const names = await files.list(dir).catch(() => null);
  // This start keeps the old scan. Its stamp stays old too, so the next one tries again.
  if (!names) return;
  for (const name of names) {
    if (/^extensions\.user(?:\.[a-z0-9_-]+)?\.cache$/i.test(name)) await files.remove(files.join(dir, name));
  }
  await files.write(stamp, fingerprint);
}

// Cookie suffixes keep instances apart because browser cookies are not separated by port.
function launchAuthentication(tabId, sessionKey = crypto.randomBytes(32).toString('hex')) {
  return { sessionKey, cookie: { name: `code-server-session-${tabId}`, value: sessionKey } };
}
function launchArgs({ baseArgs, port = 0, socket = '', tabId, locale, folder }) {
  const listener = socket ? ['--socket', socket, '--socket-mode', '0600'] : ['--bind-addr', `127.0.0.1:${port}`];
  return [...baseArgs, ...listener, '--auth', 'password',
    '--cookie-suffix', tabId, '--ignore-last-opened', '--disable-telemetry',
    '--disable-update-check', ...(locale ? ['--locale', locale] : []), folder];
}
// Pin managed installs while leaving unrelated Open VSX extensions available.
async function gallerySettings(files, extensionsDir, specs) {
  const { entries } = await readExtensionIndex(files, extensionsDir);
  const versions = new Map();
  // Held versions are appended after an update. Match code-server's newest-version selection.
  for (const entry of entries) {
    if (!entry.id || !semver.valid(entry.version)) continue;
    const previous = versions.get(entry.id);
    if (!previous || semver.gt(entry.version, previous)) versions.set(entry.id, entry.version);
  }
  const ids = new Set(['worktabs.worktabs-helper', ...Object.values(AGENTS).flatMap((agent) =>
    [agent.extension.toLowerCase(), ...agent.pack])]);
  for (const spec of specs) {
    const id = typeof spec === 'string' ? vsixIdentity(spec)?.id || spec.split('@')[0].toLowerCase() : spec.id.toLowerCase();
    if (/^[a-z0-9-]+\.[a-z0-9-]+$/.test(id)) ids.add(id);
  }
  return { '*': true, ...Object.fromEntries([...ids].map((id) => {
    const version = versions.get(id);
    return [id, version ? [version] : false];
  })) };
}
// Keep the chosen Linux profile local to this tab. Switching persistence
// off restores its prior default even after several supervised restarts.
async function terminalSettings(files, dir, enabled) {
  if (enabled === undefined) return {};
  const key = 'terminal.integrated.defaultProfile.linux';
  const profile = 'Worktabs SSH';
  const file = files.join(dir, 'User', 'settings.json');
  const backup = files.join(dir, 'worktabs-terminal-profile.json');
  const current = settingsObject(await files.read(file));
  if (!current) return {};
  if (enabled) {
    if (current[key] !== profile) await files.write(backup, JSON.stringify({ previous: current[key] }));
    return { [key]: profile };
  }
  if (current[key] !== profile) return {};
  const saved = parseJson(await files.read(backup));
  return { [key]: saved?.previous };
}

async function prepareLaunch({ files, extensionsDir, userDataDir, userDir, accountKey = '', managed = {}, sshTerminal = undefined,
  shareSettings, wrapperOptions, gallerySpecs, prepare = prepareCodex }) {
  // The Codex proxy goes in wherever the extension is installed (prepare finds none without it),
  // even when the agents leave Codex out: the proxy is how the app sees whether Codex works in a
  // tab, and updates wait for a tab where the extension runs unseen. Where Codex is left out, a
  // proxy that cannot be prepared does not hold up the tab.
  const enabled = Object.hasOwn(managed, 'chatgpt.openOnStartup');
  // These write separate files. Even on failure, let both finish before a retry can start.
  const [launcher, packs] = await Promise.allSettled([
    prepare({ files, extensionsDir, dir: files.join(userDataDir, 'codex'), ...wrapperOptions }),
    writeLanguagePacks(files, userDataDir, extensionsDir),
  ]);
  if (launcher.status === 'rejected' && enabled) throw launcher.reason;
  if (packs.status === 'rejected') throw packs.reason;
  await refreshExtensionScan(files, userDataDir, packs.value);
  const wrapper = launcher.status === 'fulfilled' ? launcher.value : null;
  return writeSettings({ files, userDataDir, userDir, accountKey, shareSettings,
    managed: { ...managed, ...await terminalSettings(files, userDataDir, sshTerminal), 'chatgpt.cliExecutable': wrapper || undefined,
      'extensions.allowed': gallerySpecs ? await gallerySettings(files, extensionsDir, gallerySpecs()) : undefined } });
}
/** @param {{ spawn?: typeof import('child_process').spawn, kill?: (pid: number) => void, [key: string]: any }} [overrides] */
function launchRuntime(overrides = {}) {
  return { pickPort, health: httpStatus, now: () => Date.now(), sleep,
    authentication: launchAuthentication, prepare: prepareLaunch, timeout: 60000, ...overrides };
}
// The settings handle belongs to one start, even when error, exit, and stop all race to release it.
function stopSettings(instance) {
  if (!instance || instance.settingsStopped) return;
  instance.settingsStopped = true;
  instance.shared?.stop();
}
async function waitReady({ port, error, current, runtime }) {
  const deadline = runtime.now() + runtime.timeout;
  const check = () => {
    const failed = error();
    if (failed) throw failed;
    if (!current()) throw new Error(t('code-server was stopped while starting'));
  };
  while (runtime.now() < deadline) {
    check();
    const status = await runtime.health(`http://127.0.0.1:${port}/healthz`);
    check(); // A stop or exit during the health request cannot complete a canceled start.
    if (status === 200) return;
    await runtime.sleep(300);
  }
  throw new Error(t('code-server did not start within 60 seconds'));
}
module.exports = { INSTALL_TIMEOUT, cleanEnv, firstErrorLine, sanitizedError, SYSTEM_CA_ENV, DEFAULT_SETTINGS, folderUrl, folderFromUrl, httpStatus, localFiles, pickPort,
  serverFolderFromUrl, serverFolderUrl, unproxiedUrl, writeLanguagePacks, writeSettings, gallerySettings,
  launchAuthentication, launchArgs, launchStorage, prepareLaunch, launchRuntime, stopSettings, waitReady };
