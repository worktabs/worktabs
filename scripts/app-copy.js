// Runs a disposable copy of the app from a worktree in the real Electron, for a check that needs
// the pages or main.js together: a stand-in patched into the copy, a planted mistake, or old and
// new code side by side. The copy gets its own home, data folder, settings, git configuration and
// sample repository, and the worktree is only read. What the system keeps outside the home stays in
// reach, such as a token that gh put in the keyring.
//
//   const { startCopy, STAND_IN_EDITOR } = require('./app-copy');
//   const app = await startCopy({ patches: STAND_IN_EDITOR });
//   try { await app.call('open', { folder: app.folders[0] }); } finally { await app.stop(); }
//
// usage: node scripts/app-copy.js [<worktree>] [--shot <png>]
//   opens a tab with a stand-in editor in the copy, checks that it runs, and stops. The window
//   shows, because a hidden page neither draws nor takes screenshots.
const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { call, sleep, until } = require('./dev-lib');

const ROOT = path.join(__dirname, '..');

// Patches that give every tab a small local page in place of code-server, so that no download, agent
// extension or sign-in is needed. They also skip the code that waits for the downloads
// (startup-gate.js) and for the agent's extension (agentReady), so a check of either needs other
// patches. `[file, from, to]`, as in applyPatches.
const STAND_IN_EDITOR = [
  ['src/code-server/server-registry.js', '  function forFolder(folder) {\n', `  const standIn = new Proxy({
    persistent: false, hosted: false, host: null, extensionInstalls: 0, instances: new Map(),
    start: (id, folder) => new Promise((resolve) => {
      const page = require('http').createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end('<title>editor</title><body style="background:#1f1f1f;color:#ccc;font:14px sans-serif">Sample editor: ' + require('path').basename(folder));
      });
      page.listen(0, '127.0.0.1', () => resolve({ port: page.address().port, cookie: { name: 'x', value: 'y' } }));
    }),
    stop: () => {}, folderUrl: (port) => 'http://127.0.0.1:' + port + '/',
  }, { get: (own, key) => (key in own ? own[key] : key === 'then' ? undefined : () => undefined) });
  function forFolder(folder) {
    if (standIn) return standIn;
`],
  ['src/tabs/startup-gate.js', 'wait() { return this.promise; }', 'wait() { return Promise.resolve(); }'],
  ['src/main.js', 'async function agentReady(tab) {\n', 'async function agentReady(tab) {\n  if (tab) return;\n'],
];

/**
 * Replaces `from` with `to` in files of a copy. `from` must occur exactly once: a patch that no
 * longer fits would leave a check that passes without testing anything.
 * @param {string} dir @param {string[][]} patches [file, from, to]
 */
function applyPatches(dir, patches) {
  for (const [file, from, to] of patches) {
    const target = path.join(dir, file);
    // A checkout on Windows can have CRLF line ends, which the patches are not written with.
    const text = fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
    const found = text.split(from).length - 1;
    if (found !== 1) throw new Error(`the patch for ${file} fits ${found} places, not 1: ${from.trim()}`);
    fs.writeFileSync(target, text.replace(from, () => to));
  }
}

// The app's own files as they are in the worktree, uncommitted edits included, and only the packages
// it loads. Copied, not linked, so that nothing in the folder leads back to a worktree.
function copyApp(root, to) {
  const names = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 1 << 26 });
  for (const file of new Set(names.split('\0'))) {
    if (!/^((src|build|helper-extension)\/|package\.json$)/.test(file) || !fs.existsSync(path.join(root, file))) continue;
    fs.mkdirSync(path.dirname(path.join(to, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(to, file));
  }
  const needed = (dir) => Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies || {});
  const queue = needed(root);
  for (const name of queue) {
    const from = path.join(root, 'node_modules', name);
    fs.cpSync(from, path.join(to, 'node_modules', name), { recursive: true });
    queue.push(...needed(from).filter((dependency) => !queue.includes(dependency)));
  }
}

// The environment of the copy, and of the git that makes its repository: `base` without what
// configures the everyday app, git or an agent, or names an account, and with every home in `work`.
function isolatedEnv(base, work) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (!/^(ELECTRON_|WORKTABS_|CLAUDE|CODEX|ANTHROPIC_|OPENAI_|GH_|GITHUB_|GIT_|SSH_|NODE_|XDG_|HOMEDRIVE$|HOMEPATH$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$)/i.test(key)) env[key] = value;
  }
  const home = path.join(work, 'home');
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
    // Hooks, commit signing and credential helpers can come from either file.
    GIT_CONFIG_GLOBAL: path.join(work, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    WORKTABS_DATA_DIR: path.join(work, 'data'), WORKTABS_CONFIG: path.join(work, 'config.json'),
    WORKTABS_CODE_SERVER_DIR: path.join(work, 'no-code-server'), WORKTABS_EXTENSIONS_DIR: path.join(work, 'no-extensions'),
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

let used = false;

/**
 * Starts the copy, and resolves once it answers. One copy per process, because dev-lib.js takes
 * the control port from the environment; compare two versions in two runs.
 * @param {{ root?: string, patches?: string[][], worktrees?: number, config?: object, env?: object }} [options]
 *   root: the worktree to copy, with its node_modules. worktrees: linked worktrees of the sample
 *   repository, besides its main one. config: more settings.
 */
async function startCopy({ root = ROOT, patches = [], worktrees = 1, config = {}, env: extra = {} } = {}) {
  if (used) throw new Error('one process runs one copy: start another process for the next');
  used = true;
  // A short path: under a long one Chromium cannot open the webviews' Cache Storage.
  const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-copy-')));
  let child = null;
  let ended = false;
  const logFile = path.join(work, 'app.log');
  const removeWork = () => fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  try {
    const app = path.join(work, 'app');
    copyApp(root, app);
    applyPatches(app, patches);

    const env = isolatedEnv(process.env, work);
    const main = path.join(work, 'repos', 'demo');
    for (const dir of [main, env.APPDATA, env.LOCALAPPDATA, env.WORKTABS_DATA_DIR, env.WORKTABS_CODE_SERVER_DIR, env.WORKTABS_EXTENSIONS_DIR]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Sample', '-c', 'user.email=sample@example.com', ...args], { cwd: main, env, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(main, 'README.md'), 'sample\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    const folders = [main];
    for (let n = 1; n <= worktrees; n++) {
      folders.push(path.join(work, 'repos', `demo-feature-${n}`));
      git('worktree', 'add', '-q', '-b', `feature-${n}`, folders[n]);
    }

    fs.writeFileSync(env.WORKTABS_CONFIG, JSON.stringify({ repos: [main], repoSources: [], agents: ['claude'], updateCheck: false, unclonedRepos: false, locale: 'en', ...config }));
    const control = { WORKTABS_CONTROL_PORT: String(await freePort()), WORKTABS_CONTROL_TOKEN: crypto.randomBytes(24).toString('hex') };
    Object.assign(env, extra, control);
    // For dev-lib.js, whose helpers then find the copy, not the app in everyday use.
    Object.assign(process.env, control, { WORKTABS_DATA_DIR: env.WORKTABS_DATA_DIR });
    // An app that hangs takes the request and never answers it.
    const ask = (action, body, seconds = 30) => {
      let timer;
      return Promise.race([call(action, body), new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${action}: no answer in ${seconds} s`)), seconds * 1000);
      })]).finally(() => clearTimeout(timer));
    };

    const log = fs.openSync(logFile, 'w');
    child = spawn(require(require.resolve('electron', { paths: [root] })), [app], { env, stdio: ['ignore', log, log] });
    child.on('exit', () => { ended = true; });
    child.on('error', () => { ended = true; });
    fs.closeSync(log);
    // Asks the app to quit, and ends only the process started here if it does not.
    const stop = async () => {
      const exit = async () => { for (let n = 0; n < 40 && !ended; n++) await sleep(250); };
      await ask('quit', {}, 5).catch(() => {});
      await exit();
      if (!ended) {
        child.kill();
        await exit();
      }
      removeWork();
    };
    const ready = async () => ended || await ask('state', {}, 3).then(() => true);
    try {
      await until('the app', ready, 30000, 200);
      if (ended) throw new Error('the app ended at start');
    } catch (error) {
      const text = fs.readFileSync(logFile, 'utf8').slice(-2000);
      await stop();
      throw new Error(`${error.message}\n${text}`, { cause: error });
    }
    return {
      call: ask, until, stop, work, folders, data: env.WORKTABS_DATA_DIR,
      evaluate: (id, js) => ask('eval', { id, js }),
      shot: async (id, to) => fs.copyFileSync(await ask('shot', { id }), to),
      log: () => fs.readFileSync(logFile, 'utf8'),
    };
  } catch (error) {
    if (!child) removeWork();
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const shotAt = args.indexOf('--shot');
  const [, png] = shotAt < 0 ? [] : args.splice(shotAt, 2);
  if (shotAt >= 0 && !png) throw new Error('--shot needs a file');
  const app = await startCopy({ root: path.resolve(args[0] || ROOT), patches: STAND_IN_EDITOR });
  try {
    const id = await app.call('open', { folder: app.folders[1] });
    await app.until('the editor', async () => (await app.call('state')).tabs.some((tab) => tab.id === id && tab.server === 'running'), 20000, 200);
    await app.until('its page', async () => /Sample editor: demo-feature-1/.test(await app.evaluate(id, 'document.body.innerText')), 20000, 200);
    if (png) await app.shot(id, path.resolve(png));
    console.log('PASS: the copy started, and a tab shows the stand-in editor');
  } finally {
    await app.stop();
  }
}

module.exports = { STAND_IN_EDITOR, applyPatches, isolatedEnv, startCopy };

if (require.main === module) {
  main().catch((error) => {
    console.error('FAIL', error.message);
    process.exit(1);
  });
}
