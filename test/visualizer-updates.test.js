const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { check } = require('../scripts/visualizer-updates');
const pins = require('../src/harness/visualizers.json');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = data => Buffer.from(JSON.stringify(data));
const sha = 'b'.repeat(40);
const version = '10.2.0';

test('stable releases refresh every archive and comparison link', async () => {
  const fixture = async url => {
    if (url === 'https://registry.npmjs.org/rungraph/latest') return json({ version, gitHead: sha });
    if (url.endsWith('/releases/latest')) return json({ tag_name: 'v' + version });
    if (url.includes('/commits/')) return json({ sha });
    if (url === 'https://registry.npmjs.org/rungraph/-/rungraph-' + version + '.tgz') return Buffer.from('npm');
    if (url === 'https://codeload.github.com/Charonyuu/whatsmyagentdoing/tar.gz/' + sha) return Buffer.from('office');
    assert.fail(url);
  };
  const { next, changes } = await check(pins, fixture);
  assert.equal(changes.length, 2);
  for (const [id, pin] of Object.entries(pins)) {
    assert.ok(changes.some(line => line.includes('/compare/' + pin.commit + '...' + sha)));
    assert.equal(next[id].version, version);
    assert.equal(next[id].commit, sha);
  }
  assert.equal(next.rungraph.archive, hash('npm'));
  assert.equal(next.office.archive, hash('office'));
  assert.deepEqual(await check(next, fixture, true), { next, changes: [] });
});

test('ignore older versions, reject moved tags, invalid releases and broken downloads', async () => {
  const current = { office: pins.office };
  const get = tag => async url => {
    if (url.endsWith('/releases/latest')) return json({ tag_name: tag });
    if (url.includes('/commits/')) return json({ sha });
    throw new Error('failed download');
  };
  assert.deepEqual((await check(current, get('v0.0.0'))).changes, []);
  await assert.rejects(check(current, get('v' + pins.office.version)), /Source changed/);
  await assert.rejects(check(current, get('v1.0.0-rc.1')), /Invalid release/);
  await assert.rejects(check(current, get('v' + version)), /failed download/);
  await assert.rejects(check({ rungraph: pins.rungraph }, async () => json({ version })), /gitHead/);
});
