const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter, once } = require('node:events');
const { ClaudeInboxes, inboundPolicy, inboundSettingsFiles, tabInboundPolicy, inboxText } = require('../src/mcp/claude-inbox');
const { windowsPath } = require('../src/wsl/wsl');
const { tempDir } = require('./support');

// A pipe on Windows and a socket elsewhere, as Claude Code listens.
function address(t) {
  return process.platform === 'win32' ? `\\\\.\\pipe\\worktabs-test-${crypto.randomUUID()}`
    : path.join(tempDir(t), 'inbox.sock');
}

test('an inbox post writes the auth line and one user message, then closes', async t => {
  const socket = address(t);
  const received = [];
  const server = net.createServer(connection => {
    let data = '';
    connection.on('data', chunk => { data += chunk; });
    connection.on('end', () => { received.push(data); connection.end(); });
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => server.close());
  const inboxes = new ClaudeInboxes();
  await inboxes.post({ tabId: 'tab', proc: '42', socket, token: 'tok' }, 'line one\nline two');
  for (let count = 0; count < 100 && !received.length; count++) await new Promise(resolve => setTimeout(resolve, 10));
  const lines = received[0].split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '');
  assert.deepEqual(JSON.parse(lines[0]), { type: 'auth', token: 'tok' });
  assert.deepEqual(JSON.parse(lines[1]), { type: 'user', message: { role: 'user', content: 'line one\nline two' } });
});

test('an inbox post rejects when nothing listens or the connection never opens', async t => {
  const inboxes = new ClaudeInboxes({ timeout: 50 });
  await assert.rejects(inboxes.post({ tabId: 'tab', proc: '42', socket: address(t), token: 'tok' }, 'x'));
  // A connection that never opens, with a timer of its own that keeps the test alive.
  const never = () => Object.assign(new EventEmitter(), { setTimeout: (ms, fn) => setTimeout(fn, ms), destroy() {}, end() {} });
  const stuck = new ClaudeInboxes({ timeout: 50, connect: /** @type {any} */ (never) });
  await assert.rejects(stuck.post({ tabId: 'tab', proc: '42', socket: 'unused', token: 'tok' }, 'x'), /timeout/);
});

test('an inbox in WSL posts through the distribution\'s agent, which alone can open it', async () => {
  const inboxes = new ClaudeInboxes({ connect: /** @type {any} */ (() => assert.fail('connected')) });
  const posted = [];
  inboxes.remember('tab', 'wsl:Ubuntu:42', 'session', { socket: 'wsl:ab12', token: '', post: async text => { posted.push(text); return { ok: true }; } });
  const inbox = inboxes.get('session', 'tab', 'wsl:Ubuntu:42');
  assert.equal(await inboxes.post(/** @type {any} */ (inbox), 'Done.'), undefined);
  assert.deepEqual(posted, ['Done.']);
  // A post the agent could not make rejects like one to a socket.
  const gone = Object.assign(new Error('No such inbox'), { code: 'ENOENT' });
  await assert.rejects(inboxes.post({ tabId: 'tab', proc: 'wsl:Ubuntu:42', socket: 'wsl:cd34', token: '', post: async () => { throw gone; } }, 'x'), /No such inbox/);
});

test('an inbox belongs to the tab and process that started the session', () => {
  const inboxes = new ClaudeInboxes();
  const announced = [];
  inboxes.on('session', (...args) => announced.push(args));
  inboxes.remember('tab', '42', 'session', { socket: '/a', token: 't' }, 'startup');
  assert.deepEqual(announced, [['tab', '42', 'session', 'startup']]);
  assert.equal(inboxes.get('session', 'tab', '42')?.socket, '/a');
  assert.equal(inboxes.get('session', 'tab', '43'), null);
  assert.equal(inboxes.get('session', 'other', '42'), null);
  // A resume in another process replaces it.
  inboxes.remember('tab', '43', 'session', { socket: '/b', token: 't' });
  assert.equal(inboxes.get('session', 'tab', '42'), null);
  assert.equal(inboxes.get('session', 'tab', '43')?.socket, '/b');
  inboxes.forget('tab');
  assert.equal(inboxes.get('session', 'tab', '43'), null);
});

test('only settings that all leave crossSessionInbound at accept let a message skip review', async () => {
  const files = ['managed', 'user', 'project', 'local'];
  const policy = contents => inboundPolicy('folder', { files, read: async file => {
    const value = contents[file];
    if (value instanceof Error) throw value;
    if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return value;
  } });
  assert.equal(await policy({}), 'accept');
  assert.equal(await policy({ user: '{"crossSessionInbound":"accept"}', project: '{"model":"x"}' }), 'accept');
  assert.equal(await policy({ local: '{"crossSessionInbound":"hold"}' }), 'hold');
  assert.equal(await policy({ user: '{"crossSessionInbound":"accept"}', project: '{"crossSessionInbound":"refuse"}' }), 'refuse');
  assert.equal(await policy({ managed: '{"crossSessionInbound":"later"}' }), 'unknown');
  assert.equal(await policy({ project: '{ not json' }), 'unknown');
  assert.equal(await policy({ user: Object.assign(new Error('denied'), { code: 'EACCES' }) }), 'unknown');
  assert.equal(await policy({ project: Object.assign(new Error('file'), { code: 'ENOTDIR' }) }), 'accept');
});

test('the settings files cover managed, user, project and local settings', () => {
  const folder = path.resolve('repo');
  const files = inboundSettingsFiles(folder, { home: path.resolve('home'), platform: 'linux', env: {} });
  assert.deepEqual(files, ['/etc/claude-code/managed-settings.json', path.join(path.resolve('home'), '.claude', 'settings.json'),
    path.join(folder, '.claude', 'settings.json'), path.join(folder, '.claude', 'settings.local.json')]);
  const windows = inboundSettingsFiles(folder, { platform: 'win32', env: { ProgramFiles: 'D:\\Apps', CLAUDE_CONFIG_DIR: path.resolve('config') } });
  assert.equal(windows[0], 'D:\\Apps\\ClaudeCode\\managed-settings.json');
  assert.equal(windows[1], path.join(path.resolve('config'), 'settings.json'));
  assert.equal(inboundSettingsFiles(folder, { platform: 'darwin', env: {} })[0], '/Library/Application Support/ClaudeCode/managed-settings.json');
});

test('a folder in WSL has its distribution\'s settings files, and none while its Claude Code folder is not known', async () => {
  const folder = windowsPath('Ubuntu', '/home/me/app');
  assert.equal(inboundSettingsFiles(folder), null);
  assert.equal(await inboundPolicy(folder, { files: null, read: async () => assert.fail('read') }), 'unknown');
  const asked = [];
  // The folder CLAUDE_CONFIG_DIR names there, or ~/.claude.
  const files = inboundSettingsFiles(folder, { wslClaudeDir: distro => { asked.push(distro); return '/home/me/.config/claude'; } });
  assert.deepEqual(asked, ['Ubuntu']);
  assert.deepEqual(files, [windowsPath('Ubuntu', '/etc/claude-code/managed-settings.json'), windowsPath('Ubuntu', '/home/me/.config/claude/settings.json'),
    windowsPath('Ubuntu', '/home/me/app/.claude/settings.json'), windowsPath('Ubuntu', '/home/me/app/.claude/settings.local.json')]);
});

test('inbox policy reads the running tab’s Claude home on Windows and WSL', async () => {
  for (const [folder, claudeDir, userSettings] of [
    [path.resolve('app'), path.resolve('work'), path.resolve('work', 'settings.json')],
    [windowsPath('Ubuntu', '/app'), '/home/me/work', windowsPath('Ubuntu', '/home/me/work/settings.json')],
  ]) {
    const policy = await tabInboundPolicy({ folder, claudeDir }, {
      wslClaudeDir: async () => assert.fail('queried the default home'),
      read: async file => file === userSettings ? '{"crossSessionInbound":"hold"}' : '{}',
    });
    assert.equal(policy, 'hold');
  }
});

test('the delivered text names its sender and carries the marker', () => {
  const text = inboxText({ source: 'Worktabs agent', client: 'reviewer', message: 'Done.' }, 'm1');
  assert.equal(text, 'Message from reviewer through Worktabs (Worktabs agent).\n\nDone.\n\n[worktabs-delivery m1]');
});
