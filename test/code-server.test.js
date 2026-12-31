const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { CodeServerManager } = require('../src/code-server/code-server');
const { pickPort, unproxiedUrl } = require('../src/code-server/code-server-launch');
const { tempDir } = require('./support');

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

const close = (server) => new Promise((resolve) => server.close(resolve));

test('a local process exit carries the owner of its start', async (t) => {
  const dir = tempDir(t);
  const script = path.join(dir, 'server.js');
  fs.writeFileSync(script, `
    const http = require('node:http');
    const bind = process.argv[process.argv.indexOf('--bind-addr') + 1];
    const server = http.createServer((req, res) => {
      res.end('ok');
      if (req.url === '/exit') setTimeout(() => process.exit(7), 10);
    });
    server.listen(Number(bind.split(':').pop()), '127.0.0.1');
  `);
  const manager = new CodeServerManager({ dataDir: dir, extensionsDir: path.join(dir, 'extensions') });
  Object.defineProperty(manager, 'nodeExe', { value: process.execPath });
  manager.baseArgs = () => [script];
  const owner = {};
  try {
    const { port } = await manager.start('tab', dir, 0, { owner });
    const exit = once(manager, 'exit');
    await fetch(`http://127.0.0.1:${port}/exit`);
    assert.deepEqual(await exit, ['tab', 7, owner]);
    assert.equal(manager.instances.size, 0);
  } finally {
    manager.stopAll();
  }
});

test('a local tab gets the outbound variables only when recording gives them, until its launch ends', async (t) => {
  const dir = tempDir(t);
  const script = path.join(dir, 'server.js');
  fs.writeFileSync(script, `
    const http = require('node:http');
    const bind = process.argv[process.argv.indexOf('--bind-addr') + 1];
    http.createServer((req, res) => res.end(process.env.WORKTABS_OUTBOUND_PROBE || 'none'))
      .listen(Number(bind.split(':').pop()), '127.0.0.1');
  `);
  /** @param {CodeServerManager} manager */
  const probe = async (manager) => {
    Object.defineProperty(manager, 'nodeExe', { value: process.execPath });
    manager.baseArgs = () => [script];
    const { port } = await manager.start('tab', dir, 0, { owner: {} });
    const exited = new Promise((resolve) => manager.instances.get('tab').proc.once('exit', resolve));
    const text = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    manager.stopAll();
    await exited;
    return text;
  };
  const extensionsDir = path.join(dir, 'extensions');
  assert.equal(await probe(new CodeServerManager({ dataDir: dir, extensionsDir })), 'none');
  assert.equal(await probe(new CodeServerManager({ dataDir: dir, extensionsDir, outbound: async () => null })), 'none');
  /** @type {string[]} */
  const calls = [];
  const outbound = async (/** @type {string} */ tabId, /** @type {Record<string, string | undefined>} */ base) => {
    calls.push(`open ${tabId} ${typeof base.PATH === 'string' || typeof base.Path === 'string'}`);
    return { env: { WORKTABS_OUTBOUND_PROBE: 'set' }, watch: (/** @type {number} */ pid) => { watched = pid; }, close: () => calls.push('close') };
  };
  let watched = 0;
  let pid = 0;
  const recorded = new CodeServerManager({ dataDir: dir, extensionsDir, outbound });
  const { spawn } = recorded.runtime;
  recorded.runtime = { ...recorded.runtime, spawn: (...args) => { const proc = spawn(...args); pid = proc.pid; return proc; } };
  assert.equal(await probe(recorded), 'set');
  assert.ok(pid);
  assert.equal(watched, pid, 'its programs are told from other tabs’ by this process');
  assert.deepEqual(calls, ['open tab true', 'close']);
});

test('a tab with its own accounts is recorded too: its start gets both sets of variables', async (t) => {
  const dir = tempDir(t);
  const manager = new CodeServerManager({ dataDir: dir, extensionsDir: path.join(dir, 'extensions'),
    outbound: async () => ({ env: { WORKTABS_OUTBOUND_PROBE: 'set' }, watch: () => {}, close: () => {} }) });
  /** @type {Record<string, string>} */
  let env = {};
  manager.runtime = { ...manager.runtime, spawn: (_exe, _args, options) => { env = options.env; throw new Error('spawn failed'); } };
  Object.defineProperty(manager, 'nodeExe', { value: process.execPath });
  const accountEnv = { CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex') };
  await assert.rejects(manager.start('tab', dir, 0, { owner: {}, accountEnv }), /spawn failed/);
  const { WORKTABS_OUTBOUND_PROBE, CLAUDE_CONFIG_DIR, CODEX_HOME } = env;
  assert.deepEqual({ WORKTABS_OUTBOUND_PROBE, CLAUDE_CONFIG_DIR, CODEX_HOME }, { WORKTABS_OUTBOUND_PROBE: 'set', ...accountEnv });
});

test('a scope opened for a launch that cannot spawn is closed', async (t) => {
  const dir = tempDir(t);
  const manager = new CodeServerManager({ dataDir: dir, extensionsDir: path.join(dir, 'extensions'),
    outbound: async () => ({ env: {}, watch: () => {}, close: () => closed++ }) });
  let closed = 0;
  manager.runtime = { ...manager.runtime, spawn: () => { throw new Error('spawn failed'); } };
  Object.defineProperty(manager, 'nodeExe', { value: process.execPath });
  await assert.rejects(manager.start('tab', dir, 0, { owner: {} }), /spawn failed/);
  assert.equal(closed, 1);
});

test('pickPort takes the preferred port while it is free', async () => {
  const free = await pickPort();
  assert.equal(await pickPort(free), free);
});

test('pickPort takes another port when the preferred one is in use', async () => {
  const server = await listen(0);
  const taken = server.address().port;
  try {
    const picked = await pickPort(taken);
    assert.notEqual(picked, taken);
    assert.ok(picked > 0);
  } finally {
    await close(server);
  }
});

test('pickPort passes over the ports to avoid, and is not given one of them again', async () => {
  const offered = [];
  // Takes the place of the ports other tabs keep: the first three the OS gives.
  const avoid = { has: (port) => offered.push(port) <= 3 };
  const picked = await pickPort(0, avoid);
  assert.equal(offered.length, 4);
  assert.equal(new Set(offered).size, 4);
  assert.equal(picked, offered[3]);
  // None of them stays bound.
  for (const port of offered) await close(await listen(port));
});

test('pickPort takes the preferred port even when other tabs keep ports', async () => {
  const free = await pickPort();
  assert.equal(await pickPort(free, new Set([free + 1])), free);
});

test("unproxiedUrl takes a link through the tab's code-server proxy back to the port it stands for", () => {
  const page = 'http://127.0.0.1:58049/?folder=/c:/repos/app';
  assert.equal(unproxiedUrl('http://127.0.0.1:58049/proxy/5173/', page), 'http://localhost:5173/');
  assert.equal(unproxiedUrl('http://127.0.0.1:58049/proxy/5173', page), 'http://localhost:5173/');
  assert.equal(unproxiedUrl('http://127.0.0.1:58049/proxy/3000/app/page?q=1#top', page), 'http://localhost:3000/app/page?q=1#top');
});

test('unproxiedUrl leaves other links alone', () => {
  const page = 'http://127.0.0.1:58049/?folder=/c:/repos/app';
  for (const url of [
    // Another tab's code-server, and other pages of this one.
    'http://127.0.0.1:58050/proxy/5173/',
    'http://127.0.0.1:58049/absproxy/5173/',
    'http://127.0.0.1:58049/proxy/x/',
    'http://127.0.0.1:58049/?folder=/c:/repos/other',
    // Links that are already direct, and others.
    'http://localhost:5173/',
    'https://github.com/proxy/5173/',
    'not a url',
  ]) {
    assert.equal(unproxiedUrl(url, page), null, url);
  }
  assert.equal(unproxiedUrl('http://127.0.0.1:58049/proxy/5173/', 'about:blank'), null);
});

test('snapshot installs exclude automatic pack members while gallery installs retain dependencies', async (t) => {
  const dir = tempDir(t);
  const script = path.join(dir, 'installer.js');
  const output = path.join(dir, 'args.json');
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));`);
  const manager = new CodeServerManager({ dataDir: dir, extensionsDir: path.join(dir, 'extensions') });
  Object.defineProperty(manager, 'nodeExe', { value: process.execPath });
  manager.baseArgs = () => [script];
  await manager.runInstall(path.join(dir, 'codex.VSIX'));
  let args = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.equal(args[args.indexOf('--vscode-option') + 1], 'do-not-include-pack-dependencies');
  await manager.runInstall('acme.pack');
  args = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.ok(!args.includes('--vscode-option'));
});
