// The WSL agent runs in Linux (it reads /proc), so most of these run on Linux only: in CI, or
// inside WSL by hand.
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const readline = require('readline');
const test = require('node:test');
const { tempDir } = require('./support');

const AGENT = path.join(__dirname, '..', 'src', 'wsl', 'wsl-agent.js');
const linux = { skip: process.platform !== 'linux' && 'the agent runs in Linux only' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Starts the agent and returns { request, next, close }: request sends an op and resolves its
// answer; next resolves the next event that `match` accepts.
function startAgent(t) {
  const proc = spawn(process.execPath, [AGENT], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => proc.kill('SIGKILL'));
  const answers = new Map();
  const events = [];
  const waiting = [];
  let id = 0;
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id) {
      answers.get(message.id)(message);
      return;
    }
    const at = waiting.findIndex((w) => w.match(message));
    if (at >= 0) waiting.splice(at, 1)[0].resolve(message);
    else events.push(message);
  });
  return {
    proc,
    request: (message) => new Promise((resolve) => {
      answers.set(++id, resolve);
      proc.stdin.write(`${JSON.stringify({ id, ...message })}\n`);
    }),
    next: (match) => new Promise((resolve) => {
      const at = events.findIndex(match);
      if (at >= 0) resolve(events.splice(at, 1)[0]);
      else waiting.push({ match, resolve });
    }),
    exited: new Promise((resolve) => proc.on('exit', resolve)),
  };
}

const alive = (pid) => {
  try {
    return !/^Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop());
  } catch {
    return false;
  }
};

async function waitFor(check, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await sleep(50);
  }
}

// A stand-in for code-server: starts a child that starts a grandchild of its own (as the
// extension host starts claude), writes their pids to a file, and waits.
function fakeServer(file) {
  const grandchild = "require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })";
  const script = `
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(`const g = ${grandchild}; console.log(g.pid); setInterval(() => {}, 1000)`)}], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.once('data', (d) => require('fs').writeFileSync(${JSON.stringify(file)}, [process.pid, child.pid, String(d).trim()].join(' ')));
    console.log('listening', process.env.WORKTABS_TEST);
    setInterval(() => {}, 1000);
  `;
  return { command: process.execPath, args: ['-e', script] };
}

async function pidsOf(file) {
  await waitFor(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split(' ').length === 3);
  return fs.readFileSync(file, 'utf8').split(' ').map(Number);
}

test('the agent runs commands, and reads and writes files', linux, async (t) => {
  const agent = startAgent(t);
  const dir = tempDir(t);
  const echo = await agent.request({ op: 'exec', command: 'printf', args: ['%s|', 'a b', "it's"] });
  assert.deepEqual([echo.ok, echo.code, echo.stdout], [true, 0, "a b|it's|"]);
  const failed = await agent.request({ op: 'exec', command: 'sh', args: ['-c', 'echo oops >&2; exit 3'] });
  assert.deepEqual([failed.code, failed.stderr], [3, 'oops\n']);
  assert.equal((await agent.request({ op: 'exec', command: 'no-such-command-here' })).code, 127);
  const piped = await agent.request({ op: 'exec', command: 'cat', input: 'a\0b\n' });
  assert.equal(piped.stdout, 'a\0b\n');

  const file = path.join(dir, 'sub', 'settings.json');
  const wrote = await agent.request({ op: 'write', path: file, data: Buffer.from('{"a":1}\n').toString('base64'), mode: 0o755 });
  assert.equal(wrote.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o755);
  const read = await agent.request({ op: 'read', path: file });
  assert.equal(Buffer.from(read.data, 'base64').toString('utf8'), '{"a":1}\n');
  const missing = await agent.request({ op: 'read', path: path.join(dir, 'none') });
  assert.deepEqual([missing.ok, missing.code], [false, 'ENOENT']);
});

test('SSH agent keeps new settings and their directories private', linux, async (t) => {
  const agent = startAgent(t);
  await agent.request({ op: 'init', token: 'test', privateState: true });
  const user = path.join(tempDir(t), 'instances', 'tab', 'User');
  const file = path.join(user, 'settings.json');
  const result = await agent.request({ op: 'write', path: file, data: Buffer.from('{}').toString('base64') });
  assert.equal(result.ok, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(user).mode & 0o777, 0o700);
  const folder = path.join(user, 'snippets');
  assert.equal((await agent.request({ op: 'watch', folders: [folder], name: 'test' })).ok, true);
  assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
});

test('tabs get separate sockets under a private directory for the life of the agent', linux, async (t) => {
  const agent = startAgent(t);
  const { socket } = await agent.request({ op: 'editorSocket' });
  const second = await agent.request({ op: 'editorSocket' });
  assert.notEqual(second.socket, socket);
  assert.match(socket, /^\/tmp\/worktabs-[a-zA-Z0-9]{6}\/[a-f0-9]{32}\.sock$/);
  const dir = path.dirname(socket);
  assert.equal(path.dirname(second.socket), dir);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(dir).uid, process.getuid());
  agent.proc.stdin.end();
  assert.equal(await agent.exited, 0);
  assert.equal(fs.existsSync(dir), false);
});

// A stand-in for code-server on a private socket: answers every request with `body`, except
// /open, which it leaves unanswered.
async function editorOn(t, socket, body) {
  const server = http.createServer((req, res) => { if (req.url !== '/open') res.end(body); });
  t.after(() => { server.close(); server.closeAllConnections(); });
  await new Promise((resolve) => server.listen(socket, () => resolve(undefined)));
  return server;
}

// What the tab's port answers, or the error's code.
const fetchPort = (port, url = '/') => new Promise((resolve) => {
  http.get({ host: '127.0.0.1', port, path: url, agent: false }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve(Buffer.concat(chunks).toString()));
    res.on('error', (error) => resolve(error.code));
  }).on('error', (error) => resolve(error.code));
});

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const canBind = (port) => new Promise((resolve) => {
  const server = net.createServer();
  server.once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});

test('a tab\'s port stays bound between code-servers, and each connection ends with its own', linux, async (t) => {
  const agent = startAgent(t);
  const port = await freePort();
  const big = 'x'.repeat(5 * 1024 * 1024);
  for (const body of ['first', 'second', big]) {
    const { socket } = await agent.request({ op: 'editorSocket' });
    assert.equal((await agent.request({ op: 'openPort', tab: 'a', port, socket })).ok, true);
    assert.equal(await fetchPort(port), 'ECONNRESET', 'nothing listens on the new socket yet');
    const server = await editorOn(t, socket, body);
    assert.equal(await fetchPort(port), body);
    const waiting = fetchPort(port, '/open');
    await waitFor(() => new Promise((resolve) => server.getConnections((_error, count) => resolve(count > 0))));
    server.close();
    server.closeAllConnections();
    assert.equal(await waiting, 'ECONNRESET');
    assert.equal(await canBind(port), false);
  }
});

test('the ports of two tabs reach their own code-server, and closing one leaves the other', linux, async (t) => {
  const agent = startAgent(t);
  const tabs = [];
  for (const body of ['one', 'two']) {
    const { socket } = await agent.request({ op: 'editorSocket' });
    const port = await freePort();
    await editorOn(t, socket, body);
    await agent.request({ op: 'openPort', tab: body, port, socket });
    tabs.push(port);
  }
  assert.deepEqual(await Promise.all(tabs.map((port) => fetchPort(port))), ['one', 'two']);
  // Two new tabs can pick the same free port. The second must not take over the first's.
  const taken = await agent.request({ op: 'openPort', tab: 'three', port: tabs[0], socket: '/tmp/none.sock' });
  assert.deepEqual([taken.ok, taken.code], [false, 'EADDRINUSE']);
  assert.equal(await fetchPort(tabs[0]), 'one');
  const waiting = fetchPort(tabs[0], '/open');
  await sleep(100);
  await agent.request({ op: 'closePort', tab: 'one' });
  assert.equal(await waiting, 'ECONNRESET');
  assert.equal(await canBind(tabs[0]), true);
  assert.equal(await fetchPort(tabs[1]), 'two');
  // The agent's end releases the rest, also with connections open.
  const last = fetchPort(tabs[1], '/open');
  await sleep(100);
  agent.proc.stdin.end();
  assert.equal(await agent.exited, 0);
  assert.equal(await last, 'ECONNRESET');
  assert.equal(await canBind(tabs[1]), true);
});

test('a tab that starts again while its port is being bound, or on another port, keeps one port', linux, async (t) => {
  const agent = startAgent(t);
  const [port, next] = [await freePort(), await freePort()];
  const { socket } = await agent.request({ op: 'editorSocket' });
  await editorOn(t, socket, 'latest');
  const both = await Promise.all(['/tmp/none.sock', socket].map((to) => agent.request({ op: 'openPort', tab: 'a', port, socket: to })));
  assert.deepEqual(both.map(({ ok }) => ok), [true, true]);
  assert.equal(await fetchPort(port), 'latest');
  assert.equal((await agent.request({ op: 'openPort', tab: 'a', port: next, socket })).ok, true);
  assert.equal(await fetchPort(next), 'latest');
  assert.equal(await canBind(port), true);
});

test('a port another program has is refused with its code, and is not taken over', linux, async (t) => {
  const agent = startAgent(t);
  const other = http.createServer((_req, res) => res.end('other'));
  t.after(() => other.close());
  await new Promise((resolve) => other.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = other.address();
  const refused = await agent.request({ op: 'openPort', tab: 'a', port, socket: '/tmp/none.sock' });
  assert.deepEqual([refused.ok, refused.code], [false, 'EADDRINUSE']);
  assert.equal(await fetchPort(port), 'other');
  for (const bad of [{ port: 0, socket: '/tmp/a.sock' }, { port, socket: 'a.sock' }, { port: String(port), socket: '/tmp/a.sock' }]) {
    assert.equal((await agent.request({ op: 'openPort', tab: 'a', ...bad })).ok, false);
  }
});

// These need no /proc, so they run everywhere.
test('the remote agent reads transcript ranges and calls the helper on its own loopback', async (t) => {
  const agent = startAgent(t);
  const file = path.join(tempDir(t), 'chat');
  fs.writeFileSync(file, 'one two');
  assert.equal((await agent.request({ op: 'stat', path: file })).size, 7);
  const range = await agent.request({ op: 'readRange', path: file, start: 4, end: 20 });
  assert.equal(Buffer.from(range.data, 'base64').toString(), 'two');
  assert.equal((await agent.request({ op: 'readRange', path: file, start: -1, end: 1 })).ok, false);
  const server = require('node:http').createServer((req, res) => {
    assert.equal(req.headers['x-helper-token'], 'test');
    assert.equal(req.url, '/settings');
    res.end('done');
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const call = { op: 'helper', port: server.address().port, route: '/settings', token: 'test', body: {}, timeout: 4000 };
  const result = await agent.request(call);
  assert.equal(result.success, true);
  assert.equal(result.text, 'done');
  assert.equal((await agent.request({ ...call, route: '//elsewhere' })).ok, false);
});

test('the agent lists, stats and removes files, and watches folders', async (t) => {
  const agent = startAgent(t);
  const user = path.join(tempDir(t), 'User');
  const file = path.join(user, 'keybindings.json');
  fs.mkdirSync(path.join(user, 'History'), { recursive: true });
  fs.writeFileSync(file, '[]');
  assert.deepEqual((await agent.request({ op: 'list', path: user })).names, ['keybindings.json']);
  assert.deepEqual((await agent.request({ op: 'list', path: path.join(user, 'none') })).names, []);
  assert.equal((await agent.request({ op: 'stat', path: file })).mtimeMs, fs.statSync(file).mtimeMs);
  assert.equal((await agent.request({ op: 'stat', path: file })).birthtimeMs, fs.statSync(file).birthtimeMs);
  const missing = await agent.request({ op: 'stat', path: path.join(user, 'none') });
  assert.deepEqual([missing.ok, missing.code], [false, 'ENOENT']);
  // entries: files and folders alike, for the app to walk a harness; a missing folder is ENOENT.
  const listed = (await agent.request({ op: 'entries', path: user })).entries;
  assert.deepEqual(listed.sort((a, b) => a.name.localeCompare(b.name)), [{ name: 'History', type: 'directory' }, { name: 'keybindings.json', type: 'file' }]);
  const gone = await agent.request({ op: 'entries', path: path.join(user, 'none') });
  assert.deepEqual([gone.ok, gone.code], [false, 'ENOENT']);
  assert.equal((await agent.request({ op: 'remove', path: file })).ok, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await agent.request({ op: 'remove', path: file })).ok, true);

  const snippets = path.join(user, 'snippets');
  assert.equal((await agent.request({ op: 'watch', name: 'w1', folders: [user, snippets] })).ok, true);
  assert.ok(fs.statSync(snippets).isDirectory());
  const changed = agent.next((m) => m.event === 'change' && m.file === 'js.json');
  let observed = false;
  changed.then(() => { observed = true; });
  // On macOS a watcher of a newly created folder may not see its first write. Exercise the
  // watcher until it reports a real change, and fail within a bound if it never does.
  for (let attempt = 0; attempt < 50 && !observed; attempt++) {
    fs.writeFileSync(path.join(snippets, 'js.json'), JSON.stringify({ attempt }));
    await Promise.race([changed, sleep(50)]);
  }
  assert.ok(observed, 'the folder watcher must report a change within 2.5 seconds');
  assert.deepEqual(await changed, {
    event: 'change', name: 'w1', folder: snippets, file: 'js.json',
  });
  assert.equal((await agent.request({ op: 'unwatch', name: 'w1' })).ok, true);
});

test('the agent forwards authenticated Codex metadata without changing its body', async (t) => {
  const agent = startAgent(t);
  const { hookPort } = await agent.request({ op: 'init', token: 'secret' });
  const body = JSON.stringify({ threadId: 'thread', state: 'waiting', cwd: '/repo' });
  const post = (token) => fetch(`http://127.0.0.1:${hookPort}/codex`, {
    method: 'POST', headers: { 'X-Wrapper-Token': token, 'X-Wrapper-Tab': 'tab' }, body,
  });
  assert.equal((await post('wrong')).status, 404);
  assert.equal((await post('secret')).status, 200);
  assert.deepEqual(await agent.next((m) => m.event === 'request'), {
    event: 'request', route: 'codex', tab: 'tab', proc: null, body,
  });
});

// What a wrapper's token request (node wsl-agent.js token <agent>) prints, as the app answers it.
function tokenCommand(agent, hookPort, env) {
  const proc = spawn(process.execPath, [AGENT, 'token', agent], {
    env: { ...process.env, WORKTABS_HOOK_URL: `http://127.0.0.1:${hookPort}/hook`, WORKTABS_HOOK_TOKEN: 'secret', WORKTABS_TAB_ID: 't1',
      WORKTABS_PROC_ID: '4242', WORKTABS_CLAUDE_MCP_KEY: 'claude-key', WORKTABS_CODEX_MCP_KEY: 'codex-key', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => (out += chunk));
  return new Promise((resolve) => proc.on('exit', (code) => resolve({ code, out })));
}

test('the agent asks the app for a wrapper\'s token and passes back only its answer', async (t) => {
  const agent = startAgent(t);
  const { hookPort } = await agent.request({ op: 'init', token: 'secret' });
  const token = 'ab'.repeat(32);

  const printed = tokenCommand('claude', hookPort);
  const asked = await agent.next((m) => m.event === 'ask');
  assert.deepEqual({ ...asked, ask: 0 }, { event: 'ask', ask: 0, route: 'agent-token', tab: 't1', proc: 4242, key: 'claude-key', body: '{"agent":"claude"}' });
  await agent.request({ op: 'answer', ask: asked.ask, status: 200, body: `${token}\n--mcp-config={}` });
  assert.deepEqual(await printed, { code: 0, out: `${token}\n--mcp-config={}` });

  // Codex's key for Codex. Nothing printed for no token, or for an answer that is not one.
  const none = tokenCommand('codex', hookPort);
  const codex = await agent.next((m) => m.event === 'ask');
  assert.equal(codex.key, 'codex-key');
  await agent.request({ op: 'answer', ask: codex.ask, status: 204 });
  assert.deepEqual(await none, { code: 0, out: '' });
  const odd = tokenCommand('claude', hookPort);
  await agent.request({ op: 'answer', ask: (await agent.next((m) => m.event === 'ask')).ask, status: 200, body: 'not a token' });
  assert.deepEqual(await odd, { code: 0, out: '' });
  // Without its key, or for another agent, the command does not ask.
  assert.deepEqual(await tokenCommand('claude', hookPort, { WORKTABS_CLAUDE_MCP_KEY: '' }), { code: 0, out: '' });
  assert.deepEqual(await tokenCommand('gemini', hookPort), { code: 0, out: '' });

  // The hook token is required, and a page cannot ask.
  const post = (headers, route = '/agent-token') => fetch(`http://127.0.0.1:${hookPort}${route}`, {
    method: 'POST', headers: { 'X-Wrapper-Token': 'secret', 'X-Wrapper-Tab': 't1', 'X-Wrapper-Proc': '4242', ...headers }, body: '{"agent":"codex"}',
  });
  assert.equal((await post({ 'X-Wrapper-Token': 'wrong' })).status, 404);
  assert.equal((await post({ Origin: 'http://example.com' })).status, 404);
  const released = post({ 'X-Agent-Key': 'codex-key' }, '/agent-token/release');
  const release = await agent.next((m) => m.event === 'ask');
  assert.equal(release.route, 'agent-token/release');
  await agent.request({ op: 'answer', ask: release.ask, status: 204 });
  assert.equal((await released).status, 204);
  // A question the app has stopped waiting for is answered once only.
  await agent.request({ op: 'answer', ask: release.ask, status: 200, body: token });
});

test('the agent says when a process that asked for a token ends: claude cannot give it back', linux, async (t) => {
  const agent = startAgent(t);
  const { hookPort } = await agent.request({ op: 'init', token: 'secret' });
  const claude = spawn('sleep', ['30']);
  t.after(() => claude.kill());
  const printed = tokenCommand('claude', hookPort, { WORKTABS_PROC_ID: String(claude.pid) });
  const asked = await agent.next((m) => m.event === 'ask');
  assert.equal(asked.proc, claude.pid);
  await agent.request({ op: 'answer', ask: asked.ask, status: 204 });
  await printed;
  claude.kill();
  assert.deepEqual(await agent.next((m) => m.event === 'proc-exit' && m.proc === claude.pid), { event: 'proc-exit', proc: claude.pid });
});

// A request to the agent's MCP relay with the headers a fetch cannot set.
function mcpPost(port, { method = 'POST', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the agent relays MCP requests to the app and refuses what a page could send', async (t) => {
  const agent = startAgent(t);
  const { hookPort } = await agent.request({ op: 'init', token: 'secret' });
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';

  const reply = mcpPost(hookPort, { headers: { Authorization: 'Bearer token', 'MCP-Protocol-Version': '2025-06-18', Cookie: 'no' }, body });
  const asked = await agent.next((m) => m.event === 'ask');
  // Only the headers the listener reads go on: no hook token is needed, the listener checks the
  // bearer token.
  assert.deepEqual({ ...asked, ask: 0 }, { event: 'ask', ask: 0, route: 'mcp', body,
    headers: { authorization: 'Bearer token', 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' } });
  await agent.request({ op: 'answer', ask: asked.ask, status: 200, type: 'application/json', body: '{"result":{}}' });
  const answered = await reply;
  assert.equal(answered.status, 200);
  assert.equal(answered.headers['content-type'], 'application/json');
  assert.equal(answered.headers['cache-control'], 'no-store');
  assert.equal(answered.body, '{"result":{}}');
  const refused = mcpPost(hookPort, { body });
  await agent.request({ op: 'answer', ask: (await agent.next((m) => m.event === 'ask')).ask, status: 401 });
  assert.equal((await refused).status, 401);

  assert.equal((await mcpPost(hookPort, { headers: { Origin: 'http://example.com' }, body })).status, 403);
  assert.equal((await mcpPost(hookPort, { headers: { Host: `localhost:${hookPort}` }, body })).status, 403);
  assert.equal((await mcpPost(hookPort, { method: 'GET' })).status, 405);
  assert.equal((await mcpPost(hookPort, { body: 'x'.repeat(16 * 1024 + 1) })).status, 413);
});

test('the agent passes on hook requests with the token, and says when their process ends', linux, async (t) => {
  const agent = startAgent(t);
  const { hookPort } = await agent.request({ op: 'init', token: 'secret' });
  const claude = spawn('sleep', ['30']);
  t.after(() => claude.kill());
  const post = (token, route = '/hook') => fetch(`http://127.0.0.1:${hookPort}${route}`, {
    method: 'POST',
    headers: { 'X-Wrapper-Token': token, 'X-Wrapper-Tab': 't1', 'X-Wrapper-Proc': String(claude.pid) },
    body: '{"hook_event_name":"Stop"}',
  });

  assert.equal((await post('wrong')).status, 404);
  assert.equal((await post('secret', '/other')).status, 404);
  assert.equal((await post('secret')).status, 200);
  assert.deepEqual(await agent.next((m) => m.event === 'request'), {
    event: 'request', route: 'hook', tab: 't1', proc: claude.pid, body: '{"hook_event_name":"Stop"}',
  });
  assert.equal((await post('wrong', '/codex')).status, 404);
  assert.equal((await post('secret', '/codex')).status, 200);
  assert.equal((await agent.next((m) => m.event === 'request')).route, 'codex');

  // The command hook (SessionStart) posts the same way.
  const hook = spawn(process.execPath, [AGENT, 'hook'], {
    env: { ...process.env, WORKTABS_HOOK_URL: `http://127.0.0.1:${hookPort}/hook`, WORKTABS_HOOK_TOKEN: 'secret', WORKTABS_TAB_ID: 't1', WORKTABS_PROC_ID: String(claude.pid) },
  });
  hook.stdin.end('{"hook_event_name":"SessionStart"}');
  assert.equal(await new Promise((resolve) => hook.on('exit', resolve)), 0);
  assert.equal((await agent.next((m) => m.event === 'request')).body, '{"hook_event_name":"SessionStart"}');

  claude.kill();
  assert.deepEqual(await agent.next((m) => m.event === 'proc-exit'), { event: 'proc-exit', proc: claude.pid });
});

test('in WSL the agent asks the app what goes with a prompt being submitted, and only then', async (t) => {
  const agent = startAgent(t);
  const { hookPort } = await agent.request({ op: 'init', token: 'secret', delivery: true });
  const post = (body) => fetch(`http://127.0.0.1:${hookPort}/hook`, {
    method: 'POST', headers: { 'X-Wrapper-Token': 'secret', 'X-Wrapper-Tab': 't1', 'X-Wrapper-Proc': '4242' }, body,
  });
  const prompt = '{"hook_event_name":"UserPromptSubmit","prompt":"Go"}';
  const context = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'From reviewer' } });

  const attached = post(prompt);
  const asked = await agent.next((m) => m.event === 'ask');
  assert.deepEqual({ ...asked, ask: 0 }, { event: 'ask', ask: 0, route: 'prompt', tab: 't1', proc: 4242, body: prompt });
  await agent.request({ op: 'answer', ask: asked.ask, status: 200, type: 'application/json', body: context });
  const response = await attached;
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(await response.text(), context);
  // The hook still reaches the app as every hook does.
  assert.equal((await agent.next((m) => m.event === 'request')).body, prompt);

  // No context: the prompt goes on as it is.
  const plain = post(prompt);
  await agent.request({ op: 'answer', ask: (await agent.next((m) => m.event === 'ask')).ask, status: 204 });
  assert.equal(await (await plain).text(), '');
  // Other hooks are not asked about, and neither is a prompt on an SSH host.
  assert.equal(await (await post('{"hook_event_name":"Stop"}')).text(), '');
  await agent.request({ op: 'init', token: 'secret', delivery: false });
  assert.equal(await (await post(prompt)).text(), '');
  // The three hooks after the first, and no other question.
  const events = [];
  for (let i = 0; i < 3; i++) events.push((await agent.next((m) => m.event === 'request' || m.event === 'ask')).event);
  assert.deepEqual(events, ['request', 'request', 'request']);
});

test('in WSL the agent keeps a Claude Code session\'s inbox from its SessionStart and posts the app\'s message to it', linux, async (t) => {
  const dir = tempDir(t);
  const socket = path.join(dir, 'inbox.sock');
  const received = [];
  const inbox = net.createServer((connection) => {
    let text = '';
    connection.setEncoding('utf8');
    connection.on('data', (chunk) => (text += chunk));
    connection.on('end', () => received.push(text));
  });
  await new Promise((resolve) => inbox.listen(socket, resolve));
  t.after(() => inbox.close());
  const agent = startAgent(t);
  const { hookPort } = await agent.request({ op: 'init', token: 'secret', delivery: true });
  const claude = spawn('sleep', ['30']);
  t.after(() => claude.kill());
  // What Claude Code runs for SessionStart, with the inbox it exports to its hooks.
  const hook = (body, env = {}) => {
    const proc = spawn(process.execPath, [AGENT, 'hook'], { env: { ...process.env, WORKTABS_HOOK_URL: `http://127.0.0.1:${hookPort}/hook`,
      WORKTABS_HOOK_TOKEN: 'secret', WORKTABS_TAB_ID: 't1', WORKTABS_PROC_ID: String(claude.pid),
      CLAUDE_CODE_MESSAGING_SOCKET: socket, CLAUDE_CODE_MESSAGING_TOKEN: 'inbox-secret', ...env } });
    proc.stdin.end(body);
    return new Promise((resolve) => proc.on('exit', resolve));
  };
  assert.equal(await hook('{"hook_event_name":"SessionStart","session_id":"s1"}'), 0);
  const started = await agent.next((m) => m.event === 'request');
  // The app gets a handle, never the socket or its token.
  assert.match(started.inbox, /^[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(started).includes('inbox-secret'));
  assert.ok(!JSON.stringify(started).includes(socket));

  assert.equal((await agent.request({ op: 'inboxPost', handle: started.inbox, text: 'Done.\nAll pass.' })).ok, true);
  await waitFor(() => received.length === 1);
  assert.deepEqual(received[0].split('\n').filter(Boolean).map((line) => JSON.parse(line)), [
    { type: 'auth', token: 'inbox-secret' },
    { type: 'user', message: { role: 'user', content: 'Done.\nAll pass.' } },
  ]);
  const unknown = await agent.request({ op: 'inboxPost', handle: 'ab'.repeat(16), text: 'x' });
  assert.deepEqual([unknown.ok, unknown.code], [false, 'ENOENT']);

  // Only SessionStart passes an inbox, and only in WSL: the app delivers nothing to an SSH host.
  assert.equal(await hook('{"hook_event_name":"Stop"}'), 0);
  assert.equal((await agent.next((m) => m.event === 'request')).inbox, undefined);
  await agent.request({ op: 'init', token: 'secret', delivery: false });
  assert.equal(await hook('{"hook_event_name":"SessionStart","session_id":"s2"}'), 0);
  assert.equal((await agent.next((m) => m.event === 'request')).inbox, undefined);

  // The inbox goes with its process.
  claude.kill();
  await agent.next((m) => m.event === 'proc-exit');
  assert.equal((await agent.request({ op: 'inboxPost', handle: started.inbox, text: 'x' })).code, 'ENOENT');
  assert.equal(received.length, 1);
});

// A Codex wrapper's delivery stream, as connectDelivery opens it: the lines it reads, and its end.
function deliveries(hookPort, headers = {}) {
  const lines = [];
  let response = null;
  const ended = new Promise((resolve) => {
    const request = http.request(`http://127.0.0.1:${hookPort}/deliveries`, { method: 'POST',
      headers: { 'X-Wrapper-Token': 'secret', 'X-Wrapper-Tab': 't1', 'X-Wrapper-Proc': '4242', 'X-Delivery-Key': 'key', ...headers } }, (res) => {
      response = res;
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
        let at;
        while ((at = text.indexOf('\n')) >= 0) {
          lines.push(JSON.parse(text.slice(0, at)));
          text = text.slice(at + 1);
        }
      });
      res.on('end', () => resolve(res.statusCode));
      res.on('error', () => resolve(res.statusCode));
    });
    request.on('error', () => resolve(null));
    request.end();
  });
  return { lines, ended, status: () => response?.statusCode, close: () => response?.destroy() };
}

test('in WSL the agent holds a Codex wrapper\'s delivery stream for the app and passes its receipts on', async (t) => {
  const agent = startAgent(t);
  const { hookPort } = await agent.request({ op: 'init', token: 'secret', delivery: true });
  const stream = deliveries(hookPort);
  const asked = await agent.next((m) => m.event === 'ask');
  assert.deepEqual({ ...asked, ask: 0, link: 0 }, { event: 'ask', ask: 0, route: 'deliveries', tab: 't1', proc: 4242, key: 'key', link: 0 });
  assert.ok(Number.isInteger(asked.link));
  // A command the app sends as it answers waits for the stream to open.
  await agent.request({ op: 'answer', ask: asked.ask, status: 200 });
  const before = Date.now();
  assert.equal((await agent.request({ op: 'linkWrite', link: asked.link, command: { type: 'message', id: 'd1' }, ttl: 3000 })).ok, true);
  await waitFor(() => stream.lines.length === 1);
  assert.equal(stream.status(), 200);
  // The deadline is this system's time. Two processes on Windows can read the clock a few
  // milliseconds apart, so the agent's reading may fall just before the test's.
  const [first] = stream.lines;
  assert.equal(first.type, 'message');
  assert.ok(first.until >= before + 3000 - 100 && first.until <= Date.now() + 3000 + 100, String(first.until - before));

  // A receipt goes to the app, which checks its key.
  const receipt = fetch(`http://127.0.0.1:${hookPort}/receipt`, { method: 'POST', headers: { 'X-Wrapper-Token': 'secret', 'X-Wrapper-Tab': 't1',
    'X-Wrapper-Proc': '4242', 'X-Delivery-Key': 'key', 'X-Delivery-Id': 'd1', 'X-Delivery-Status': 'delivered', 'X-Delivery-Turn': 'turn-2' } });
  const told = await agent.next((m) => m.event === 'ask');
  assert.deepEqual({ ...told, ask: 0 }, { event: 'ask', ask: 0, route: 'receipt', tab: 't1', proc: 4242, key: 'key',
    receipt: { id: 'd1', status: 'delivered', turn: 'turn-2', thread: '' } });
  await agent.request({ op: 'answer', ask: told.ask, status: 204 });
  assert.equal((await receipt).status, 204);

  // The app ends the stream; a write after that tells it the stream is gone.
  await agent.request({ op: 'linkClose', link: asked.link });
  assert.equal(await stream.ended, 200);
  const gone = await agent.request({ op: 'linkWrite', link: asked.link, command: { type: 'message' }, ttl: 3000 });
  assert.deepEqual([gone.ok, gone.code], [false, 'ENOENT']);

  // The wrapper leaving tells the app.
  const second = deliveries(hookPort);
  const again = await agent.next((m) => m.event === 'ask');
  await agent.request({ op: 'answer', ask: again.ask, status: 200 });
  await waitFor(() => second.status() === 200);
  second.close();
  assert.deepEqual(await agent.next((m) => m.event === 'link-close'), { event: 'link-close', link: again.link });

  // The app refuses a second stream of one wrapper, and a key it does not know.
  const twice = deliveries(hookPort);
  await agent.request({ op: 'answer', ask: (await agent.next((m) => m.event === 'ask')).ask, status: 409 });
  assert.equal(await twice.ended, 409);
  // Nothing is asked without a key or the hook token, nor on an SSH host.
  assert.equal(await deliveries(hookPort, { 'X-Delivery-Key': '' }).ended, 404);
  assert.equal(await deliveries(hookPort, { 'X-Wrapper-Token': 'wrong' }).ended, 404);
  await agent.request({ op: 'init', token: 'secret', delivery: false });
  assert.equal(await deliveries(hookPort).ended, 404);
});

test('SSH agents reserve a profile before preparing it and release unused reservations', linux, async (t) => {
  const dir = path.join(tempDir(t), 'instances', 'tab');
  const first = startAgent(t);
  const second = startAgent(t);
  const reserve = { op: 'reserveEditor', name: 'tab:1', dir };
  const answers = await Promise.all([first.request(reserve), second.request(reserve)]);
  assert.deepEqual(answers.map((r) => r.reserved || r.code).sort(), ['EBUSY', true]);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const [owner, other] = answers[0].reserved ? [first, second] : [second, first];
  const different = path.join(dir, 'other');
  assert.equal((await other.request({ ...reserve, dir: different })).reserved, true);
  const start = { op: 'start', name: reserve.name, command: process.execPath, args: ['-e', ''] };
  assert.equal((await owner.request({ ...start, editorDir: different })).ok, false);
  assert.equal((await owner.request({ ...start, name: 'wrong', editorDir: dir })).ok, false);
  const release = { op: 'releaseEditor', name: reserve.name };
  assert.equal((await owner.request(release)).ok, true);
  assert.equal((await owner.request(release)).ok, true);
  assert.equal((await other.request({ ...reserve, name: 'tab:2' })).reserved, true);
});

test('cancelling a waiting SSH launch leaves a later reservation intact', linux, async (t) => {
  const dir = tempDir(t);
  const owner = startAgent(t);
  const waiting = startAgent(t);
  const reserve = { op: 'reserveEditor', name: 'tab:1', dir };
  assert.equal((await owner.request(reserve)).reserved, true);
  const pending = waiting.request(reserve);
  const release = { op: 'releaseEditor', name: reserve.name };
  assert.equal((await waiting.request(release)).ok, true);
  const other = tempDir(t);
  assert.equal((await waiting.request({ ...reserve, dir: other })).reserved, true);
  await owner.request(release);
  assert.equal((await pending).ok, false);
  const started = await waiting.request({ op: 'start', name: reserve.name, editorDir: other,
    command: process.execPath, args: ['-e', ''] });
  assert.equal(started.ok, true);
  await waiting.next((m) => m.event === 'exit');
  assert.equal((await owner.request({ ...reserve, dir: other })).reserved, true);
});

test('an SSH editor keeps its profile across an agent crash until it exits', linux, async (t) => {
  const first = startAgent(t);
  const second = startAgent(t);
  const dir = tempDir(t);
  const reserve = { op: 'reserveEditor', name: 'tab:1', dir };
  assert.equal((await first.request(reserve)).reserved, true);
  const { pid } = await first.request({ op: 'start', name: reserve.name, editorDir: dir,
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
  assert.ok(pid);
  t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  await first.request({ op: 'releaseEditor', name: reserve.name });
  first.proc.kill('SIGKILL');
  await first.exited;
  assert.equal((await second.request(reserve)).code, 'EBUSY');
  assert.equal(alive(pid), true);
  process.kill(pid, 'SIGTERM');
  assert.equal((await second.request(reserve)).reserved, true);
  await waitFor(() => !alive(pid));
});

test('SSH keeps a profile while the editor still runs after its wrapper exits', linux, async (t) => {
  const first = startAgent(t);
  const second = startAgent(t);
  const dir = tempDir(t);
  const reserve = { op: 'reserveEditor', name: 'tab:1', dir };
  assert.equal((await first.request(reserve)).reserved, true);
  // code-server forks its serving process with IPC in place of the wrapper's lock descriptor.
  const wrapper = `
    const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(child.pid);
    setInterval(() => {}, 1000);
  `;
  const { pid } = await first.request({ op: 'start', name: reserve.name, editorDir: dir,
    command: process.execPath, args: ['-e', wrapper] });
  const editor = Number((await first.next((m) => m.event === 'output')).text);
  t.after(() => { if (alive(editor)) process.kill(editor, 'SIGKILL'); });
  process.kill(pid, 'SIGKILL');
  await first.next((m) => m.event === 'exit');
  assert.equal(alive(editor), true);
  assert.equal((await second.request(reserve)).code, 'EBUSY');
  first.proc.stdin.end();
  await first.exited;
  await waitFor(() => !alive(editor));
  assert.equal((await second.request(reserve)).reserved, true);
});

test('the agent stops an instance with everything under it', linux, async (t) => {
  const agent = startAgent(t);
  const file = path.join(tempDir(t), 'pids');
  const started = await agent.request({ op: 'start', name: 't1', ...fakeServer(file), env: { WORKTABS_TEST: 'yes' } });
  assert.equal(started.ok, true);
  assert.equal((await agent.next((m) => m.event === 'output')).text, 'listening yes\n');
  const pids = await pidsOf(file);
  assert.equal(pids[0], started.pid);
  assert.ok(pids.every(alive));

  assert.equal((await agent.request({ op: 'stop', name: 't1' })).ok, true);
  assert.equal((await agent.next((m) => m.event === 'exit')).name, 't1');
  await waitFor(() => !pids.some(alive));
});

test('the agent stops its instances and exits when its standard input closes', linux, async (t) => {
  const agent = startAgent(t);
  const file = path.join(tempDir(t), 'pids');
  await agent.request({ op: 'start', name: 't1', ...fakeServer(file) });
  const pids = await pidsOf(file);
  agent.proc.stdin.end();
  assert.equal(await agent.exited, 0);
  await waitFor(() => !pids.some(alive));
});
