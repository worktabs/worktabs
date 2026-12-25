const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { tempDir } = require('./support');
const { cleanVersions, trackViewer } = require('../src/harness/visualizer-cache');
const { prepareWeb } = require('../src/harness/visualizer-tools');

function fixture(root, name) {
  const dir = path.join(root, 'visualizers', name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/server.js'), 'fixture');
  return dir;
}

test('a cached viewer only removes old installations of the same tool after their last bridge closes', async t => {
  const root = tempDir(t);
  const other = fixture(root, 'whatsmyagentdoing-' + 'a'.repeat(40));
  const old = fixture(root, 'rungraph-0.1.0');
  const unknown = fixture(root, 'rungraph-0.1.0-backup');
  const partial = path.join(root, 'visualizers', 'rungraph-0.1.1');
  fs.mkdirSync(partial);
  const keep = 'rungraph-2.1.0';
  const current = fixture(root, keep);
  const clean = () => cleanVersions(root, {}, 'rungraph', keep);
  const a = new EventEmitter();
  const b = new EventEmitter();
  trackViewer(a, old);
  trackViewer(b, old);
  a.emit('close');
  await clean();
  assert.ok(fs.existsSync(old));
  b.emit('close');
  await clean();
  assert.ok(!fs.existsSync(old));
  for (const dir of [current, other, partial, unknown]) assert.ok(fs.existsSync(dir));
  await cleanVersions(root, {}, 'office', 'whatsmyagentdoing-' + 'b'.repeat(40));
  assert.ok(!fs.existsSync(other));
});

test('cache roots and release directories cannot redirect cleanup through links', async t => {
  const root = tempDir(t);
  const outside = tempDir(t);
  const target = fixture(outside, 'rungraph-0.0.1');
  const dir = path.join(root, 'visualizers');
  fs.mkdirSync(dir);
  fs.symlinkSync(target, path.join(dir, 'rungraph-0.0.2'), 'junction');
  const second = tempDir(t);
  fs.symlinkSync(path.dirname(target), path.join(second, 'visualizers'), 'junction');
  for (const base of [root, second]) await cleanVersions(base, {}, 'rungraph', 'rungraph-1.0.0');
  assert.ok(fs.existsSync(path.join(target, 'src/server.js')));
  assert.ok(fs.lstatSync(path.join(dir, 'rungraph-0.0.2')).isSymbolicLink());
});

test('declining a download leaves previous versions alone', async t => {
  const root = tempDir(t);
  const old = fixture(root, 'rungraph-0.0.1');
  await prepareWeb(root, { codeServerDir: '/server' }, 'rungraph', async () => ({ response: 1 }), {});
  assert.ok(fs.existsSync(old));
});
