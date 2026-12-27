const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const { defaultPolicy, isLocalService, loadPolicy, matchRule, modeOf, monitorDecision, parsePolicy, scopeChain } = require('../src/network/policy');

const WORKTREE_A = path.join(path.sep, 'repos', 'app-a');
const WORKTREE_B = path.join(path.sep, 'repos', 'app-b');
const tabA = { kind: 'workload', repository: 'repo-1', worktree: WORKTREE_A, launch: 'launch-a1' };
const tabB = { kind: 'workload', repository: 'repo-1', worktree: WORKTREE_B, launch: 'launch-b1' };

/** @param {object} doc */
function policy(doc) {
  const { policy: parsed, errors } = parsePolicy(JSON.stringify({ version: 1, ...doc }));
  assert.deepEqual(errors, []);
  return parsed;
}

const https = host => ({ protocol: 'https', host, port: 443 });

test('a missing rules file is Monitor, which allows everything and records what rules would do', () => {
  assert.deepEqual(defaultPolicy(), { version: 1, mode: 'monitor', scopes: [], rules: [], proxies: [] });
  const p = policy({ rules: [{ id: 'no-paste', action: 'deny', host: 'paste.example' }] });
  const result = monitorDecision(p, tabA, https('paste.example'));
  assert.deepEqual([result.action, result.reason, result.unresolved], ['allow', 'monitor', true]);
  assert.deepEqual(result.matched, { action: 'deny', reason: 'rule-deny', rule: 'no-paste' });
  assert.deepEqual(monitorDecision(p, tabA, https('ok.example')).matched, { action: 'allow', reason: 'default-allow', rule: null });
});

test('the narrowest scope decides the mode and the rule, and a deny wins within one', () => {
  const p = policy({
    mode: 'standard',
    scopes: [{ repository: 'repo-1', mode: 'strict' }, { worktree: WORKTREE_A, mode: 'offline' }],
    rules: [
      { id: 'npm-b', action: 'allow', host: 'registry.npmjs.org', worktree: WORKTREE_B },
      { id: 'npm-allow', action: 'allow', host: 'registry.npmjs.org', repository: 'repo-1' },
      { id: 'npm-deny', action: 'deny', host: 'registry.npmjs.org', repository: 'repo-1' },
    ],
  });
  assert.deepEqual([tabA, tabB, { kind: 'app' }, { kind: 'unknown' }].map(source => modeOf(p, source)), ['offline', 'strict', 'standard', 'standard']);
  const npm = https('registry.npmjs.org');
  assert.equal(matchRule(p, tabB, npm).rule.id, 'npm-b');
  assert.deepEqual([matchRule(p, tabA, npm).rule.id, matchRule(p, tabA, npm).scope], ['npm-deny', 'repository:repo-1']);
  // An unknown source never borrows a tab's scope.
  assert.deepEqual(matchRule(p, { kind: 'unknown', worktree: WORKTREE_B }, npm), { mode: 'standard', rule: null, scope: 'app', proxy: false });
  assert.deepEqual(scopeChain(tabA).map(scope => scope.kind), ['worktree', 'repository', 'app']);
});

test('Offline ignores an allow for anything that is not known to be internal', () => {
  const p = policy({ mode: 'offline', rules: [{ id: 'npm', action: 'allow', host: 'registry.npmjs.org' }, { id: 'lan', action: 'allow', cidr: '192.168.0.0/16' }] });
  assert.equal(matchRule(p, tabA, https('registry.npmjs.org')).rule, null);
  assert.equal(matchRule(p, tabA, https('192.168.1.20')).rule.id, 'lan');
});

test('a local service is an exact endpoint on this machine', () => {
  const services = [{ host: '127.0.0.1', port: 5001 }, { host: 'abc.localhost', port: 5001 }, { protocol: 'http', host: 'localhost', port: 5001 }, { host: 'dev.example', port: 5001 }];
  const at = (host, port = 5001, protocol = 'http') => isLocalService(services, { protocol, host, port });
  assert.deepEqual([at('127.0.0.1'), at('abc.localhost'), at('localhost')], [true, true, true]);
  assert.deepEqual([at('127.0.0.1', 5002), at('127.0.0.2'), at('def.localhost'), at('localhost', 5001, 'ws')], [false, false, false, false]);
  // A name that may resolve anywhere is not this machine, even when it is listed.
  assert.equal(at('dev.example'), false);
});

test('parsePolicy reports every problem with its place, and gives no partial policy', () => {
  const bad = parsePolicy(JSON.stringify({
    version: 2, mode: 'paranoid', extra: true,
    scopes: [{ mode: 'strict' }, { repository: 'r', mode: 'strict' }, { repository: 'r', mode: 'standard' }, 5, { repository: '', mode: 'strict' }, { repository: 'r2', worktree: 'w', mode: 'strict' }],
    rules: [
      { id: 'ok', action: 'allow', host: 'example.com' },
      { id: 'ok', action: 'allow', host: 'example.org' },
      { id: '', action: 'maybe', host: 'a b', cidr: '10.0.0.1/8', protocols: ['ftp'], ports: [0], internal: 'yes', note: 5, color: 'red' },
      { id: 'no-target', action: 'allow' },
      { id: 'bad-cidr', action: 'deny', cidr: '10.0.0.1/8' },
      { id: 'internal-deny', action: 'deny', host: 'x.example', internal: true },
      { id: 'internal-ip', action: 'allow', host: '10.0.0.1', internal: true },
      { id: 'empty-ports', action: 'allow', host: 'x.example', ports: [] },
      'rule',
    ],
  }));
  assert.equal(bad.policy, null);
  const paths = bad.errors.map(error => error.path);
  for (const expected of ['extra', 'version', 'mode', 'scopes[0]', 'scopes[2]', 'scopes[3]', 'scopes[4].repository', 'scopes[5]', 'rules[1].id',
    'rules[2].id', 'rules[2].action', 'rules[2]', 'rules[2].host', 'rules[2].cidr', 'rules[2].protocols', 'rules[2].ports', 'rules[2].internal',
    'rules[2].note', 'rules[2].color', 'rules[3]', 'rules[4].cidr', 'rules[5].internal', 'rules[6].internal', 'rules[7].ports', 'rules[8]']) {
    assert.ok(paths.includes(expected), `${expected} in ${paths.join(', ')}`);
  }
  assert.deepEqual(parsePolicy('{').policy, null);
  assert.match(parsePolicy('{').errors[0].message, /^Not valid JSON/);
  assert.equal(parsePolicy('[]').errors[0].message, 'The rules file must be an object.');
  assert.equal(parsePolicy('{"version":1,"scopes":{}}').errors[0].path, 'scopes');
  assert.equal(parsePolicy(JSON.stringify({ version: 1, rules: Array(2001).fill({ id: 'x', action: 'allow', host: 'a.example' }) })).errors[0].path, 'rules');
  assert.deepEqual(parsePolicy('{"version":1}').policy, defaultPolicy());
});

test('loadPolicy applies only a file Worktabs trusts, and a deleted trusted file is a change', () => {
  const text = JSON.stringify({ version: 1, mode: 'strict' });
  const sum = crypto.createHash('sha256').update(text).digest('hex');
  assert.deepEqual(loadPolicy(null, null), { status: 'default', policy: defaultPolicy(), digest: null, errors: [] });
  assert.equal(loadPolicy(text, sum).status, 'trusted');
  assert.equal(loadPolicy(text, sum).policy.mode, 'strict');
  const edited = loadPolicy(JSON.stringify({ version: 1, mode: 'monitor' }), sum);
  assert.equal(edited.status, 'changed');
  assert.equal(edited.policy, null);
  assert.notEqual(edited.digest, sum);
  assert.equal(loadPolicy(null, sum).status, 'changed');
  assert.equal(loadPolicy(text, null).status, 'changed');
  const invalid = loadPolicy('{"version":1,"mode":"x"}', sum);
  assert.equal(invalid.status, 'invalid');
  assert.equal(invalid.errors[0].path, 'mode');
});

test('parsePolicy reads upstream proxies and reports bad ones', () => {
  assert.deepEqual(policy({ proxies: [{ host: 'Proxy.Corp.example', port: 8080 }] }).proxies, [{ host: 'proxy.corp.example', port: 8080 }]);
  const bad = parsePolicy(JSON.stringify({ version: 1, proxies: [{ host: '127.0.0.1' }, 'x', { host: '127.0.0.1', port: 3128, user: 'a' }, { host: '127.0.0.1', port: 3128 }, { host: '127.0.0.1', port: 3128 }] }));
  assert.deepEqual(bad.errors.map(error => error.path), ['proxies[0]', 'proxies[1]', 'proxies[2].user', 'proxies[3]', 'proxies[4]']);
  assert.equal(parsePolicy('{"version":1,"proxies":{}}').errors[0].path, 'proxies');
});
