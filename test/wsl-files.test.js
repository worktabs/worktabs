// Which way a file is read (wsl-files.js): through a distribution's agent or directly. The
// agents are fakes, so these run on every platform.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { agentRoute, fileStat, readRange, readText, readEntries } = require('../src/wsl/wsl-files');
const { fakeAgent, tempDir } = require('./support');

const WSL = '\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude\\projects\\app\\chat.jsonl';
const SSH = 'ssh://dev/home/me/.claude/projects/app/chat.jsonl';

// A distribution with Linux paths under <dir>/root, and `agent` running or not.
function distroIn(t, { running = true } = {}) {
  const root = path.join(tempDir(t), 'root');
  const fake = fakeAgent(root);
  if (!running) fake.agent = null;
  const names = [];
  const write = (file, data) => {
    const local = path.join(root, ...file.split('/').filter(Boolean));
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, data);
  };
  return { fake, names, write, distro: (/** @type {string} */ name) => { names.push(name); return fake; } };
}

test('a WSL path goes through its distribution\'s agent while it runs, with its Linux path', (t) => {
  const { fake, names, distro } = distroIn(t);
  const route = agentRoute(WSL, { distro });
  assert.equal(route?.distro, fake);
  assert.equal(route?.path, '/home/me/.claude/projects/app/chat.jsonl');
  assert.deepEqual(names, ['Ubuntu']);
  // The older spelling names the same distribution.
  assert.equal(agentRoute('\\\\wsl$\\Ubuntu\\home\\me\\a.md', { distro })?.path, '/home/me/a.md');
});

test('a WSL path is read directly when no agent runs, and an SSH path always goes to its agent', (t) => {
  const { fake, distro } = distroIn(t, { running: false });
  assert.equal(agentRoute(WSL, { distro }), null);
  // SSH has no other way in: the request fails, as it did before, instead of trying a share.
  assert.equal(agentRoute(SSH, { distro })?.distro, fake);
  assert.equal(agentRoute(SSH, { distro })?.path, '/home/me/.claude/projects/app/chat.jsonl');
});

test('local paths, drives under /mnt, and nothing at all are read directly without asking for a distribution', (t) => {
  const { names, distro } = distroIn(t);
  for (const file of [path.join(tempDir(t), 'chat.jsonl'), 'C:\\Users\\me\\chat.jsonl', '/Users/me/chat.jsonl', '', undefined]) {
    assert.equal(agentRoute(/** @type {any} */ (file), { distro }), null);
  }
  assert.deepEqual(names, []);
});

test('stats, ranges, text, and folder entries of a WSL file come from the agent', async (t) => {
  const { fake, write, distro } = distroIn(t);
  write('/home/me/.claude/projects/app/chat.jsonl', 'one two\n');
  write('/home/me/.claude/skills/mine/SKILL.md', '---\nname: mine\n---\n');
  const stat = await fileStat(WSL, { distro });
  assert.equal(stat.size, 8);
  assert.ok(stat.mtimeMs > 0);
  assert.equal(typeof stat.birthtimeMs, 'number');
  assert.equal((await readRange(WSL, 4, 100, { distro })).toString(), 'two\n');
  assert.equal(await readText('\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude\\skills\\mine\\SKILL.md', { distro }), '---\nname: mine\n---\n');
  const listed = await readEntries('\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude', { distro });
  assert.deepEqual(listed.map((e) => [e.name, e.isFile(), e.isDirectory()]).sort(), [['projects', false, true], ['skills', false, true]]);
  assert.deepEqual(fake.requests.map((r) => r.op), ['stat', 'readRange', 'read', 'entries']);
  // A missing file rejects with fs's code, so callers treat it as before.
  await assert.rejects(fileStat('\\\\wsl.localhost\\Ubuntu\\home\\me\\none', { distro }), { code: 'ENOENT' });
  await assert.rejects(readEntries('\\\\wsl.localhost\\Ubuntu\\home\\me\\none', { distro }), { code: 'ENOENT' });
});

test('a range longer than the agent reads at once is read in parts', async (t) => {
  const { fake, write, distro } = distroIn(t);
  const MB = 1024 * 1024;
  const data = Buffer.alloc(10 * MB, 0x61);
  data.write('end', data.length - 3);
  write('/home/me/.claude/projects/app/chat.jsonl', data);
  const read = await readRange(WSL, 1, 20 * MB, { distro });
  assert.equal(read.length, data.length - 1);
  assert.equal(read.subarray(-3).toString(), 'end');
  assert.deepEqual(fake.requests.map((r) => [r.start, r.end]), [[1, 8 * MB + 1], [8 * MB + 1, 16 * MB + 1]]);
});

test('a local file is read with fs and never asks an agent', async (t) => {
  const { fake, distro } = distroIn(t);
  const file = path.join(tempDir(t), 'chat.jsonl');
  fs.mkdirSync(path.join(path.dirname(file), 'sub'));
  fs.writeFileSync(file, 'one two\n');
  assert.equal((await fileStat(file, { distro })).size, 8);
  assert.equal((await readRange(file, 4, 100, { distro })).toString(), 'two\n');
  assert.equal(await readText(file, { distro }), 'one two\n');
  assert.deepEqual((await readEntries(path.dirname(file), { distro })).map((e) => [e.name, e.isFile()]).sort(), [['chat.jsonl', true], ['sub', false]]);
  assert.deepEqual(fake.requests, []);
});
