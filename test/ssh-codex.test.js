const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { tempDir } = require('./support');
const { run } = require('../src/codex/codex-wrap');

const linux = { skip: process.platform !== 'linux', timeout: 15000 };
const args = ['-c', 'features.code_mode_host=true', 'app-server', '--analytics-default-enabled'];

function fixture(t, supported = true) {
  const { SshCodex } = require('../src/wsl/ssh-codex');
  const dir = tempDir(t);
  const binary = path.join(dir, 'codex');
  const started = path.join(dir, 'started');
  fs.writeFileSync(binary, `#!${process.execPath}
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args.includes('--help')) {
      console.log(${JSON.stringify(supported ? '--listen unix://PATH' : '--listen stdio://')});
      process.exit(0);
    }
    const { CODEX_HOME, WORKTABS_HOOK_TOKEN, HASHED_PASSWORD } = process.env;
    fs.appendFileSync(${JSON.stringify(started)}, JSON.stringify({ pid: process.pid, args,
      env: { CODEX_HOME, WORKTABS_HOOK_TOKEN, HASHED_PASSWORD } }) + '\\n');
    if (args.includes('--listen')) {
      require('node:net').createServer().listen(args.at(-1).slice('unix://'.length));
    }
  `, { mode: 0o700 });
  const service = new SshCodex({ binary, folder: dir, socket: path.join(dir, 'editor.sock'),
    env: { CODEX_HOME: dir, WORKTABS_HOOK_TOKEN: 'secret', HASHED_PASSWORD: 'secret' },
    killTree: async pid => process.kill(pid) });
  const env = service.start();
  t.after(() => service.stop());
  return { binary, env, service, dir, started, launched: () => fs.readFileSync(started, 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}

test('each Codex extension host gets a fresh protocol stream to the same supervised account', linux, async t => {
  const f = fixture(t);
  const requests = [];
  const urls = [];
  class Socket extends EventEmitter {
    constructor(url) {
      super();
      urls.push(url);
      queueMicrotask(() => this.emit('open'));
    }
    send(line, cb) {
      requests.push(JSON.parse(line));
      this.emit('message', Buffer.from('{"id":1,"result":{"ok":true}}'));
      cb?.();
    }
    close() { this.emit('close'); }
  }
  async function client(method) {
    const input = new PassThrough();
    const output = new PassThrough();
    const result = once(output, 'data');
    const done = run({ binary: f.binary, args, input, output, token: async () => null,
      ssh: f.env, WebSocket: Socket });
    input.write('{"id":1,"method":"' + method + '","params":{"text":"日本語"}}\n');
    assert.equal((await result)[0].toString(), '{"id":1,"result":{"ok":true}}\n');
    input.end();
    assert.equal(await done, 0);
  }
  await client('turn/start');
  await client('thread/resume');
  assert.deepEqual(requests.map(r => r.method), ['turn/start', 'thread/resume']);
  assert.equal(urls[0], urls[1]);
  const [server] = f.launched();
  assert.equal(f.launched().length, 1);
  assert.deepEqual(server.args.slice(0, -2), args);
  assert.equal(server.env.CODEX_HOME, f.dir);
  assert.equal(server.env.WORKTABS_HOOK_TOKEN, undefined);
  assert.equal(server.env.HASHED_PASSWORD, undefined);
  assert.equal(urls[0], 'ws+unix://' + server.args.at(-1).slice('unix://'.length) + ':/');
  await f.service.stop();
  assert.throws(() => process.kill(server.pid, 0), { code: 'ESRCH' });
});

test('unsupported Unix transport preserves the original Codex invocation', linux, async t => {
  const f = fixture(t, false);
  const code = await run({ binary: f.binary, args, ssh: f.env, input: new PassThrough(), token: async () => null });
  assert.equal(code, 0);
  assert.deepEqual(f.launched().map(entry => entry.args), [args]);
});

test('the Codex socket checks its editor and launch before starting one server', linux, async t => {
  const f = fixture(t);
  const connect = async (token, binary = f.binary, options = args) => {
    const req = require('node:http').request({ method: 'POST', socketPath: f.env.WORKTABS_CODEX_SOCKET,
      headers: { 'X-Wrapper-Token': token } });
    req.end(JSON.stringify({ binary, args: options }));
    const [res] = await once(req, 'response');
    let file = '';
    for await (const chunk of res) file += chunk;
    return [res.statusCode, file];
  };
  const key = f.env.WORKTABS_CODEX_TOKEN;
  assert.deepEqual(await connect('other'), [404, '']);
  assert.deepEqual(await connect(key, '/another/profile'), [503, '']);
  assert.deepEqual(await connect(key, f.binary, ['app-server', '--listen', 'stdio://']), [503, '']);
  assert.equal(fs.existsSync(f.started), false);
  const [first, second] = await Promise.all([connect(key), connect(key)]);
  assert.equal(first[0], 200);
  assert.deepEqual(first, second);
  assert.deepEqual(await connect(key, f.binary, ['app-server']), [503, '']);
  assert.equal(f.launched().length, 1);
});

test('a lost SSH supervisor never sends Codex input to a second server', linux, async t => {
  const f = fixture(t);
  await f.service.stop();
  const input = new PassThrough();
  input.write('{"method":"turn/start"}\n');
  const code = await run({ binary: f.binary, args, ssh: f.env, input, error: new PassThrough() });
  assert.equal(code, 1);
  assert.equal(fs.existsSync(f.started), false);
});
