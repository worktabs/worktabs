const assert = require('node:assert/strict');
const test = require('node:test');
const { parsePolicy } = require('../src/network/policy');
const { draftOptions, draftRule, parentDomain, previewRule } = require('../src/network/rule-draft');

const from = {
  protocol: 'https', host: 'registry.npmjs.org', port: 443,
  source: { kind: 'workload', repository: 'C:/repos/api', worktree: 'C:/repos/api-rate' },
};
const choice = { action: 'allow', host: 'exact', protocol: 'this', port: 'this', scope: 'worktree' };

test('the dialog offers the scopes and domain the connection has', () => {
  assert.deepEqual(draftOptions(from), { scopes: ['worktree', 'repository', 'app'], domain: 'npmjs.org', internal: false });
  assert.deepEqual(draftOptions({ ...from, source: { kind: 'app' } }).scopes, ['app']);
  assert.equal(parentDomain('npmjs.org'), null);
  assert.equal(parentDomain('10.0.0.5'), null);
  assert.match(draftRule({ ...from, source: { kind: 'unknown' } }, choice).error, /no such scope/);
});

test('a rule names the destination, protocol, port and scope chosen, with a unique id', () => {
  assert.deepEqual(draftRule(from, choice).rule, {
    id: 'allow-registry.npmjs.org', action: 'allow', host: 'registry.npmjs.org', protocols: ['https'], ports: [443], worktree: 'C:/repos/api-rate',
  });
  const wide = draftRule(from, { ...choice, action: 'deny', host: 'domain', protocol: 'all', port: 'all', scope: 'repository' }, ['deny-npmjs.org']).rule;
  assert.deepEqual(wide, { id: 'deny-npmjs.org-2', action: 'deny', host: '*.npmjs.org', repository: 'C:/repos/api' });
  // An address is named as a range of one, so an internal one is covered by what it says.
  const internal = draftRule({ ...from, host: '10.0.0.5', port: 5432, internal: true }, { ...choice, internal: true }).rule;
  assert.equal(internal.cidr, '10.0.0.5');
  assert.equal(internal.internal, undefined);
});

test('the preview says which rule the new one takes over from, and what still wins', () => {
  const text = JSON.stringify({
    version: 1, mode: 'standard',
    rules: [{ id: 'npm-only-lockfile', action: 'deny', host: 'registry.npmjs.org', repository: 'C:/repos/api' }],
  });
  const narrower = previewRule(text, from, choice);
  assert.deepEqual(narrower.notes.map((note) => note.code), ['overrides', 'future-only', 'public-only']);
  assert.equal(narrower.notes[0].rule, 'npm-only-lockfile');
  assert.ok(parsePolicy(narrower.text).policy);
  // At the same scope a deny wins over an allow, so the preview says the deny still decides.
  const same = previewRule(text, from, { ...choice, scope: 'repository' });
  assert.deepEqual(same.notes[0], { code: 'still-decided', rule: 'npm-only-lockfile', scope: 'repository:C:/repos/api' });
});

test('the preview points out what an allow cannot open', () => {
  const offline = JSON.stringify({ version: 1, mode: 'offline' });
  assert.ok(previewRule(offline, from, choice).notes.some((note) => note.code === 'offline-public'));
  const strict = JSON.stringify({ version: 1, mode: 'strict' });
  const named = previewRule(strict, { ...from, host: 'db.corp.example', internal: true }, choice);
  assert.ok(named.notes.some((note) => note.code === 'internal-needed'));
  assert.ok(previewRule(null, from, choice).notes.some((note) => note.code === 'monitor'));
});

test('a rules file with problems is not changed', () => {
  assert.match(previewRule('{', from, choice).error, /problems/);
  assert.match(previewRule(JSON.stringify({ version: 2 }), from, choice).error, /problems/);
});

test('the Offline note follows the mode of the connection’s own scope, not the app’s', () => {
  const codes = (/** @type {any} */ text) => /** @type {any} */ (previewRule(text, from, choice)).notes.map((/** @type {any} */ note) => note.code);
  const overridden = JSON.stringify({ version: 1, mode: 'offline', scopes: [{ worktree: from.source.worktree, mode: 'strict' }] });
  assert.ok(!codes(overridden).includes('offline-public'));
  const scoped = JSON.stringify({ version: 1, mode: 'standard', scopes: [{ worktree: from.source.worktree, mode: 'offline' }] });
  assert.ok(codes(scoped).includes('offline-public'));
});

test('a name Offline refused offers internal addresses, since the row does not keep its addresses', () => {
  assert.equal(draftOptions({ ...from, offline: true }).internal, true);
  assert.equal(draftOptions({ ...from, host: '10.0.0.5', offline: true }).internal, false);
  // Not said to have led to an internal address: it may have been a public one.
  const notes = /** @type {any} */ (previewRule(null, { ...from, offline: true }, choice)).notes.map((/** @type {any} */ note) => note.code);
  assert.ok(notes.includes('public-only'));
});

test('a rule for a name’s internal addresses is not said to change nothing: that depends on the addresses', () => {
  const offline = JSON.stringify({ version: 1, mode: 'offline' });
  const notes = /** @type {any} */ (previewRule(offline, { ...from, offline: true }, { ...choice, internal: true })).notes.map((/** @type {any} */ note) => note.code);
  assert.ok(notes.includes('address-dependent'));
  assert.ok(!notes.includes('still-decided'));
});

test('only a deny rule covers the parent domain, which may be a public suffix', () => {
  for (const [host, parent] of [['foo.co.uk', 'co.uk'], ['user.github.io', 'github.io'], ['registry.npmjs.org', 'npmjs.org']]) {
    const named = { ...from, host };
    assert.equal(draftOptions(named).domain, parent);
    // Allow: the exact host, or nothing at all.
    assert.equal(draftRule(named, choice).rule.host, host);
    assert.match(draftRule(named, { ...choice, host: 'domain' }).error, /exact host only/);
    assert.match(previewRule(null, named, { ...choice, host: 'domain' }).error, /exact host only/);
    // Deny: the wildcard, which blocks more rather than opening other people's names.
    assert.equal(draftRule(named, { ...choice, action: 'deny', host: 'domain' }).rule.host, `*.${parent}`);
  }
});

test('an allow for a parent domain written in the file by hand stays valid, and rules can still be added to it', () => {
  const text = JSON.stringify({ version: 1, mode: 'strict', rules: [{ id: 'npm-all', action: 'allow', host: '*.npmjs.org' }] });
  assert.ok(parsePolicy(text).policy);
  const result = /** @type {any} */ (previewRule(text, from, choice));
  assert.equal(result.rule.host, 'registry.npmjs.org');
  assert.match(result.text, /"\*\.npmjs\.org"/);
});

test('an allow for a name Chromium resolves itself says no address check applies, instead of public only', () => {
  const codes = (/** @type {any} */ source) => /** @type {any} */ (previewRule(null, source, choice)).notes.map((/** @type {any} */ note) => note.code);
  assert.ok(codes({ ...from, unresolved: true }).includes('unresolved-name'));
  assert.ok(!codes({ ...from, unresolved: true }).includes('public-only'));
  assert.ok(codes(from).includes('public-only'));
});
