const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const { Approvals, connectionsToClose, defaultPolicy, evaluate, loadPolicy, parsePolicy, scopeChain } = require('../src/network/policy');

const WORKTREE_A = path.join(path.sep, 'repos', 'app-a');
const WORKTREE_B = path.join(path.sep, 'repos', 'app-b');
const tabA = { kind: 'workload', repository: 'repo-1', worktree: WORKTREE_A, launch: 'launch-a1' };
const tabB = { kind: 'workload', repository: 'repo-1', worktree: WORKTREE_B, launch: 'launch-b1' };
const PUBLIC = '93.184.216.34';

/** @param {object} doc */
function policy(doc) {
  const { policy: parsed, errors } = parsePolicy(JSON.stringify({ version: 1, ...doc }));
  assert.deepEqual(errors, []);
  return parsed;
}

const https = host => ({ protocol: 'https', host, port: 443 });
const ask = (p, source, destination, addresses, context) => evaluate(p, { source, destination, addresses }, context);

test('a missing rules file is Monitor, which allows everything and records what rules would do', () => {
  assert.deepEqual(defaultPolicy(), { version: 1, mode: 'monitor', scopes: [], rules: [], proxies: [] });
  const p = policy({ rules: [{ id: 'no-paste', action: 'deny', host: 'paste.example' }] });
  const result = ask(p, tabA, https('paste.example'), [PUBLIC]);
  assert.equal(result.action, 'allow');
  assert.equal(result.reason, 'monitor');
  assert.deepEqual(result.matched, { action: 'deny', reason: 'rule-deny', rule: 'no-paste' });
  assert.deepEqual(result.addresses, [PUBLIC]);
  assert.deepEqual(ask(p, tabA, https('ok.example'), [PUBLIC]).matched, { action: 'allow', reason: 'default-allow', rule: null });
});

test('Standard allows what no rule denies, and denies what a rule denies', () => {
  const p = policy({ mode: 'standard', rules: [{ id: 'no-paste', action: 'deny', host: '*.paste.example' }] });
  assert.equal(ask(p, tabA, https('a.paste.example'), [PUBLIC]).reason, 'rule-deny');
  // *. means the names under it, not the name itself.
  assert.equal(ask(p, tabA, https('paste.example'), [PUBLIC]).reason, 'default-allow');
  assert.equal(ask(p, tabA, https('notpaste.example'), [PUBLIC]).reason, 'default-allow');
  assert.equal(ask(p, tabA, https('10.0.0.5'), undefined).reason, 'default-allow');
});

test('Strict asks about new destinations, and the narrowest scope wins', () => {
  const p = policy({
    mode: 'strict',
    rules: [
      { id: 'npm-a', action: 'allow', host: 'registry.npmjs.org', ports: [443], protocols: ['https'], worktree: WORKTREE_A },
      { id: 'no-npm', action: 'deny', host: 'registry.npmjs.org', repository: 'repo-1' },
      { id: 'github', action: 'allow', host: 'github.com' },
    ],
  });
  const npm = https('registry.npmjs.org');
  assert.deepEqual(ask(p, tabA, npm, [PUBLIC]), {
    action: 'allow', reason: 'rule-allow', mode: 'strict', rule: 'npm-a', scope: `worktree:${WORKTREE_A}`,
    addresses: [PUBLIC], unresolved: false, approval: null, via: null,
  });
  assert.equal(ask(p, tabB, npm, [PUBLIC]).rule, 'no-npm');
  assert.equal(ask(p, tabB, https('github.com'), [PUBLIC]).reason, 'rule-allow');
  const unknownHost = ask(p, tabA, https('new.example'), [PUBLIC]);
  assert.equal(unknownHost.action, 'prompt');
  assert.equal(unknownHost.reason, 'not-allowed');
  // The allow rule names https on 443; another protocol or port is a new destination.
  assert.equal(ask(p, tabA, { protocol: 'http', host: 'registry.npmjs.org', port: 80 }, [PUBLIC]).rule, 'no-npm');
  assert.equal(ask(p, tabA, { protocol: 'https', host: 'registry.npmjs.org', port: 8443 }, [PUBLIC]).rule, 'no-npm');
});

test('within one scope a deny wins over an allow', () => {
  const p = policy({
    mode: 'strict',
    rules: [
      { id: 'all-example', action: 'allow', host: '*.example.com' },
      { id: 'no-upload', action: 'deny', host: 'upload.example.com' },
    ],
  });
  assert.equal(ask(p, tabA, https('upload.example.com'), [PUBLIC]).rule, 'no-upload');
  assert.equal(ask(p, tabA, https('cdn.example.com'), [PUBLIC]).rule, 'all-example');
});

test('a worktree mode overrides its repository and the app', () => {
  const p = policy({ mode: 'standard', scopes: [{ repository: 'repo-1', mode: 'strict' }, { worktree: WORKTREE_B, mode: 'offline' }] });
  assert.equal(ask(p, tabA, https('new.example'), [PUBLIC]).mode, 'strict');
  assert.equal(ask(p, tabB, https('new.example'), [PUBLIC]).reason, 'offline');
  assert.equal(ask(p, { kind: 'app', launch: 'app' }, https('new.example'), [PUBLIC]).mode, 'standard');
});

test('rules on ranges match the addresses, in both families and through embedded IPv4', () => {
  const p = policy({
    mode: 'strict',
    rules: [
      { id: 'lan', action: 'allow', cidr: '192.168.10.0/24' },
      { id: 'v6', action: 'allow', cidr: '2001:db8::/32' },
      { id: 'bad', action: 'deny', cidr: '203.0.114.0/24' },
    ],
  });
  assert.equal(ask(p, tabA, https('192.168.10.4'), undefined).rule, 'lan');
  assert.equal(ask(p, tabA, https('::ffff:192.168.10.4'), undefined).rule, 'lan');
  assert.equal(ask(p, tabA, https('[2001:db8::7]'), undefined).rule, 'v6');
  assert.equal(ask(p, tabA, https('mirror.example'), ['2001:db8::7']).rule, 'v6');
  assert.equal(ask(p, tabA, https('bad.example'), ['203.0.114.9']).reason, 'rule-deny');
  assert.equal(ask(p, tabA, https('bad.example'), ['::ffff:203.0.114.9']).reason, 'rule-deny');
});

test('only the allowed addresses of a name are returned, so the judged address is the one connected', () => {
  const p = policy({ mode: 'strict', rules: [{ id: 'api', action: 'allow', host: 'api.example' }, { id: 'bad', action: 'deny', cidr: '203.0.114.0/24' }] });
  const result = ask(p, tabA, https('api.example'), ['203.0.114.1', PUBLIC, '10.0.0.1', '2606:4700::1']);
  assert.equal(result.action, 'allow');
  assert.deepEqual(result.addresses, [PUBLIC, '2606:4700::1']);
  const none = ask(p, tabA, https('api.example'), ['203.0.114.1']);
  assert.equal(none.action, 'deny');
  assert.deepEqual(none.addresses, []);
});

test('an allowed name that resolves to an internal address needs internal: true or a range rule', () => {
  const p = policy({
    mode: 'strict',
    rules: [
      { id: 'public-api', action: 'allow', host: 'api.example' },
      { id: 'corp-npm', action: 'allow', host: 'npm.corp.example', internal: true },
    ],
  });
  for (const address of ['127.0.0.1', '10.1.1.1', '::1', '::ffff:10.1.1.1', 'fd00::1']) {
    assert.equal(ask(p, tabA, https('api.example'), [address]).reason, 'internal-address', address);
  }
  assert.equal(ask(p, tabA, https('npm.corp.example'), ['10.1.1.1']).rule, 'corp-npm');
  // The machine's own public address reaches its local services too.
  assert.equal(ask(p, tabA, https('api.example'), [PUBLIC], { hostAddresses: [PUBLIC] }).reason, 'internal-address');
  // Standard allows by default, also internal addresses.
  assert.equal(ask(policy({ mode: 'standard' }), tabA, https('api.example'), ['10.1.1.1']).reason, 'default-allow');
});

test('local services are allowed as exact endpoints only, ahead of rules and in every mode', () => {
  const localServices = [{ protocol: 'http', host: '127.0.0.1', port: 8123 }, { host: 'localhost', port: 9000 }];
  for (const mode of ['monitor', 'standard', 'strict', 'offline']) {
    const p = policy({ mode, rules: [{ id: 'no-loopback', action: 'deny', cidr: '127.0.0.0/8' }] });
    const result = ask(p, tabA, { protocol: 'http', host: '127.0.0.1', port: 8123 }, undefined, { localServices });
    assert.equal(result.reason, 'local-service', mode);
    assert.equal(ask(p, tabA, { protocol: 'http', host: '127.0.0.1', port: 8124 }, undefined, { localServices }).action === 'allow', mode === 'monitor', mode);
  }
  const strict = policy({ mode: 'strict' });
  assert.equal(ask(strict, tabA, { protocol: 'ws', host: 'localhost', port: 9000 }, ['127.0.0.1', '::1'], { localServices }).reason, 'local-service');
  // Unresolved, only localhost and the names under it are known to be local.
  assert.equal(ask(strict, tabA, { protocol: 'ws', host: 'localhost', port: 9000 }, undefined, { localServices }).reason, 'local-service');
  const named = [{ host: 'tab.localhost', port: 9001 }, { host: 'devbox', port: 9002 }];
  assert.equal(ask(strict, tabA, { protocol: 'http', host: 'tab.localhost', port: 9001 }, undefined, { localServices: named }).reason, 'local-service');
  assert.equal(ask(strict, tabA, { protocol: 'http', host: 'devbox', port: 9002 }, undefined, { localServices: named }).action, 'prompt');
  assert.equal(ask(policy({ mode: 'offline' }), tabA, { protocol: 'http', host: 'devbox', port: 9002 }, undefined, { localServices: named }).reason, 'offline');
  assert.equal(ask(strict, tabA, { protocol: 'http', host: 'devbox', port: 9002 }, ['127.0.0.1'], { localServices: named }).reason, 'local-service');
  // A name that is supposed to be local but resolves elsewhere is not the local service.
  assert.equal(ask(strict, tabA, { protocol: 'ws', host: 'localhost', port: 9000 }, [PUBLIC], { localServices }).action, 'prompt');
  // No blanket exception: another private address or port is decided as any destination.
  assert.equal(ask(strict, tabA, https('192.168.1.1'), undefined, { localServices }).reason, 'internal-address');
  assert.equal(ask(strict, tabA, { protocol: 'https', host: '127.0.0.1', port: 8123 }, undefined, { localServices }).reason, 'internal-address');
  // The machine's own private address is local too, when it is one of its addresses.
  const lan = [{ host: '192.168.1.5', port: 7000 }];
  assert.equal(ask(strict, tabA, { protocol: 'tcp', host: '192.168.1.5', port: 7000 }, undefined, { localServices: lan, hostAddresses: ['192.168.1.5'] }).reason, 'local-service');
  assert.equal(ask(strict, tabA, { protocol: 'tcp', host: 'fd00::5', port: 7000 }, undefined, { localServices: [{ host: 'fd00::5', port: 7000 }], hostAddresses: ['fd00::5'] }).reason, 'local-service');
  assert.equal(ask(strict, tabA, { protocol: 'tcp', host: '192.168.1.5', port: 7000 }, undefined, { localServices: lan }).reason, 'internal-address');
  // A local service works even when no policy can be applied.
  assert.equal(ask(null, tabA, { protocol: 'http', host: '127.0.0.1', port: 8123 }, undefined, { localServices }).reason, 'local-service');
});

test('Offline denies public destinations even when allowed, and keeps allowed internal ones', () => {
  const p = policy({
    mode: 'offline',
    rules: [
      { id: 'github', action: 'allow', host: 'github.com' },
      { id: 'nas', action: 'allow', cidr: '192.168.1.0/24' },
      { id: 'corp', action: 'allow', host: 'git.corp.example', internal: true },
    ],
  });
  assert.equal(ask(p, tabA, https('github.com'), [PUBLIC]).reason, 'offline');
  assert.equal(ask(p, tabA, https('192.168.1.20'), undefined).rule, 'nas');
  assert.equal(ask(p, tabA, https('git.corp.example'), ['10.2.2.2']).rule, 'corp');
  // Unresolved, a name could go anywhere.
  assert.equal(ask(p, tabA, https('git.corp.example'), undefined).reason, 'offline');
  assert.equal(ask(p, tabA, https('192.168.2.1'), undefined).reason, 'offline');
});

test('without addresses the decision says it is unresolved, and range rules cannot apply', () => {
  const p = policy({ mode: 'strict', rules: [{ id: 'bad', action: 'deny', cidr: '203.0.114.0/24' }, { id: 'api', action: 'allow', host: 'api.example' }] });
  const result = ask(p, tabA, https('api.example'), undefined);
  assert.equal(result.reason, 'rule-allow');
  assert.equal(result.unresolved, true);
  assert.deepEqual(result.addresses, []);
});

test('each redirect hop is decided by itself', () => {
  const p = policy({ mode: 'strict', rules: [{ id: 'start', action: 'allow', host: 'start.example' }, { id: 'no-evil', action: 'deny', host: 'evil.example' }] });
  const hops = ['https://start.example/a', 'https://evil.example/b', 'http://start.example/c'];
  const decisions = hops.map(url => {
    const parsed = new URL(url);
    return ask(p, tabA, { protocol: parsed.protocol.slice(0, -1), host: parsed.hostname }, [PUBLIC]);
  });
  assert.deepEqual(decisions.map(d => d.reason), ['rule-allow', 'rule-deny', 'rule-allow']);
  const toNew = ask(p, tabA, https('elsewhere.example'), [PUBLIC]);
  assert.equal(toNew.action, 'prompt');
});

test('unknown sources get the app\'s rules, never a tab\'s, and are never asked about', () => {
  const unknown = { kind: 'unknown', worktree: WORKTREE_A, repository: 'repo-1', launch: 'x' };
  assert.deepEqual(scopeChain(unknown), [{ kind: 'app' }]);
  const p = policy({
    mode: 'strict',
    scopes: [{ worktree: WORKTREE_A, mode: 'standard' }],
    rules: [{ id: 'npm-a', action: 'allow', host: 'registry.npmjs.org', worktree: WORKTREE_A }, { id: 'gh', action: 'allow', host: 'github.com' }],
  });
  assert.equal(ask(p, unknown, https('registry.npmjs.org'), [PUBLIC]).reason, 'unknown-source');
  assert.equal(ask(p, unknown, https('github.com'), [PUBLIC]).rule, 'gh');
  assert.equal(ask(p, unknown, https('new.example'), [PUBLIC]).mode, 'strict');
  // The app's own requests without a launch cannot be approved either.
  assert.equal(ask(p, { kind: 'app' }, https('new.example'), [PUBLIC]).action, 'deny');
});

test('a one-time approval is for one connection from one scope and launch, until it expires', () => {
  const p = policy({ mode: 'strict' });
  const approvals = new Approvals();
  const destination = https('new.example');
  const id = approvals.grant({ source: tabA, destination, expiresAt: 2000 });
  assert.ok(id);
  const context = { approvals, now: 1000 };
  assert.equal(ask(p, tabB, destination, [PUBLIC], context).action, 'prompt');
  assert.equal(ask(p, { ...tabA, launch: 'launch-a2' }, destination, [PUBLIC], context).action, 'prompt');
  assert.equal(ask(p, tabA, { ...destination, port: 8443 }, [PUBLIC], context).action, 'prompt');
  assert.equal(ask(p, tabA, https('other.example'), [PUBLIC], context).action, 'prompt');
  const used = ask(p, tabA, destination, [PUBLIC], context);
  assert.equal(used.reason, 'approval');
  assert.equal(used.approval, id);
  assert.equal(ask(p, tabA, destination, [PUBLIC], context).action, 'prompt');

  approvals.grant({ source: tabA, destination, expiresAt: 2000 });
  assert.equal(ask(p, tabA, destination, [PUBLIC], { approvals, now: 2000 }).action, 'prompt');
  assert.equal(approvals.grants.size, 0);

  approvals.grant({ source: tabA, destination, expiresAt: 5000 });
  approvals.revokeLaunch('launch-a1');
  assert.equal(ask(p, tabA, destination, [PUBLIC], context).action, 'prompt');

  // An approval is for the name: it does not open an internal address, and a deny rule still wins.
  approvals.grant({ source: tabA, destination, expiresAt: 5000 });
  assert.equal(ask(p, tabA, destination, ['10.0.0.1'], context).reason, 'internal-address');
  const denied = policy({ mode: 'strict', rules: [{ id: 'no', action: 'deny', host: 'new.example' }] });
  assert.equal(ask(denied, tabA, destination, [PUBLIC], context).reason, 'rule-deny');
  assert.equal(approvals.grants.size, 1);
  // An approval used by any returned address is consumed, also when another address has a rule.
  const mixed = policy({ mode: 'strict', rules: [{ id: 'v6', action: 'allow', cidr: '2606:4700::/32' }] });
  const viaRule = ask(mixed, tabA, destination, ['2606:4700::1', PUBLIC], context);
  assert.equal(viaRule.reason, 'rule-allow');
  assert.deepEqual(viaRule.addresses, ['2606:4700::1', PUBLIC]);
  assert.ok(viaRule.approval);
  assert.equal(approvals.grants.size, 0);
  approvals.grant({ source: tabA, destination, expiresAt: 5000 });
  // Monitor and Standard do not use approvals up.
  ask(policy({ mode: 'standard' }), tabA, destination, [PUBLIC], context);
  assert.equal(approvals.grants.size, 1);

  assert.equal(approvals.grant({ source: { kind: 'unknown' }, destination, expiresAt: 5000 }), null);
  assert.equal(approvals.grant({ source: { kind: 'workload', worktree: WORKTREE_A }, destination, expiresAt: 5000 }), null);
  assert.equal(approvals.find({ kind: 'unknown' }, destination, 0), null);
});

test('malformed requests and a missing policy are denied', () => {
  const p = policy({ mode: 'monitor' });
  assert.equal(evaluate(p, { source: tabA, destination: { protocol: 'ftp', host: 'x.example', port: 21 } }).reason, 'invalid-request');
  assert.equal(evaluate(p, { source: { kind: 'tab' }, destination: https('x.example') }).reason, 'invalid-request');
  assert.equal(evaluate(p, { source: tabA, destination: https('x.example'), addresses: ['not-an-ip'] }).reason, 'invalid-request');
  assert.equal(evaluate(p, undefined).reason, 'invalid-request');
  assert.equal(evaluate(null, { source: tabA, destination: https('x.example') }).reason, 'policy-unavailable');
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

test('connectionsToClose closes what the new policy denies, and keeps approved operations', () => {
  const before = policy({ mode: 'strict', rules: [{ id: 'api', action: 'allow', host: 'api.example' }, { id: 'cdn', action: 'allow', host: 'cdn.example' }] });
  const connections = [
    { id: 'api', request: { source: tabA, destination: https('api.example'), addresses: [PUBLIC] } },
    { id: 'cdn', request: { source: tabA, destination: https('cdn.example'), addresses: [PUBLIC] } },
    { id: 'once', approval: true, request: { source: tabA, destination: https('once.example'), addresses: [PUBLIC] } },
    { id: 'once-denied', approval: true, request: { source: tabA, destination: https('blocked.example'), addresses: [PUBLIC] } },
  ];
  assert.deepEqual(connectionsToClose(before, connections), []);
  const after = policy({
    mode: 'strict',
    rules: [{ id: 'cdn', action: 'allow', host: 'cdn.example' }, { id: 'no-blocked', action: 'deny', host: 'blocked.example' }],
  });
  assert.deepEqual(connectionsToClose(after, connections), ['api', 'once-denied']);
  // With no policy to apply, everything but local services closes.
  assert.deepEqual(connectionsToClose(null, connections), ['api', 'cdn', 'once', 'once-denied']);
});

test('in Standard a narrower allow for an internal name keeps its place over a broader deny', () => {
  const doc = {
    rules: [
      { id: 'corp-git', action: 'allow', host: 'git.corp.example', worktree: WORKTREE_A },
      { id: 'no-lan', action: 'deny', cidr: '192.168.0.0/16' },
    ],
  };
  assert.equal(ask(policy({ mode: 'standard', ...doc }), tabA, https('git.corp.example'), ['192.168.1.20']).rule, 'corp-git');
  assert.deepEqual(ask(policy({ mode: 'monitor', ...doc }), tabA, https('git.corp.example'), ['192.168.1.20']).matched,
    { action: 'allow', reason: 'rule-allow', rule: 'corp-git' });
  // Strict needs internal: true for that, so the broader deny decides.
  assert.equal(ask(policy({ mode: 'strict', ...doc }), tabA, https('git.corp.example'), ['192.168.1.20']).rule, 'no-lan');
});

test('a declared upstream proxy is neither an internal destination nor an allow for all it relays', () => {
  // The user's own proxy app, as WSL tools reach it: 127.0.0.1:3128 with mirrored networking, or
  // the Windows host's vEthernet (WSL) address with NAT.
  const proxies = [{ host: '127.0.0.1', port: 3128 }, { host: '172.28.64.1', port: 3128 }];
  const toProxy = { protocol: 'tcp', host: '127.0.0.1', port: 3128 };
  const ordinary = { protocol: 'tcp', host: '127.0.0.1', port: 3129 };
  for (const mode of ['standard', 'strict', 'offline']) {
    assert.equal(ask(policy({ mode, proxies }), tabA, ordinary, undefined).action === 'allow', mode === 'standard', mode);
  }
  assert.equal(ask(policy({ mode: 'strict', proxies }), tabA, ordinary, undefined).reason, 'internal-address');

  const p = policy({
    mode: 'strict', proxies,
    rules: [{ id: 'npm', action: 'allow', host: 'registry.npmjs.org' }, { id: 'no-paste', action: 'deny', host: 'paste.example' }],
  });
  // With the target seen before the proxy, the target is decided; its addresses stay unknown.
  const npm = evaluate(p, { source: tabA, destination: toProxy, target: https('registry.npmjs.org') });
  assert.deepEqual([npm.action, npm.reason, npm.rule, npm.via, npm.unresolved, npm.addresses], ['allow', 'rule-allow', 'npm', 'upstream-proxy', true, ['127.0.0.1']]);
  const paste = evaluate(p, { source: tabA, destination: toProxy, target: https('paste.example') });
  assert.deepEqual([paste.action, paste.reason, paste.addresses], ['deny', 'rule-deny', []]);
  assert.equal(evaluate(p, { source: tabA, destination: toProxy, target: https('new.example') }).action, 'prompt');
  // A target on the proxy's machine is not one of the tab's local services.
  const local = evaluate(p, { source: tabA, destination: toProxy, target: { protocol: 'http', host: '127.0.0.1', port: 8123 } },
    { localServices: [{ host: '127.0.0.1', port: 8123 }] });
  assert.equal(local.reason, 'internal-address');
  assert.equal(evaluate(p, { source: tabA, destination: toProxy, target: { protocol: 'ftp', host: 'x', port: 1 } }).reason, 'invalid-request');
  // A target is only for a connection to a declared proxy.
  assert.equal(evaluate(p, { source: tabA, destination: ordinary, target: https('registry.npmjs.org') }).reason, 'invalid-request');

  // With only the connection to the proxy seen, Strict cannot tell where it leads.
  const blind = evaluate(p, { source: tabA, destination: { protocol: 'tcp', host: '172.28.64.1', port: 3128 } }, { hostAddresses: ['172.28.64.1'] });
  assert.deepEqual([blind.action, blind.reason, blind.via], ['deny', 'proxy-target-unknown', 'upstream-proxy']);
  assert.equal(evaluate(policy({ mode: 'standard', proxies }), { source: tabA, destination: toProxy }).reason, 'upstream-proxy');
  assert.equal(evaluate(policy({ mode: 'offline', proxies }), { source: tabA, destination: toProxy }).reason, 'offline');
  const watched = evaluate(policy({ proxies }), { source: tabA, destination: toProxy });
  assert.deepEqual([watched.action, watched.reason, watched.matched.reason], ['allow', 'monitor', 'upstream-proxy']);
  // Only an explicit rule on the proxy endpoint itself decides a blind hop.
  const ruled = policy({ mode: 'strict', proxies, rules: [{ id: 'via-proxy', action: 'allow', host: '127.0.0.1', ports: [3128] }] });
  assert.equal(evaluate(ruled, { source: tabA, destination: toProxy }).rule, 'via-proxy');
  const denied = policy({ mode: 'standard', proxies, rules: [{ id: 'no-proxy', action: 'deny', cidr: '127.0.0.1' }] });
  assert.equal(evaluate(denied, { source: tabA, destination: toProxy }).reason, 'rule-deny');
  const offlineRule = policy({ mode: 'offline', proxies, rules: [{ id: 'via-proxy', action: 'allow', host: '127.0.0.1' }] });
  assert.equal(evaluate(offlineRule, { source: tabA, destination: toProxy }).reason, 'offline');
});

test('every address of a declared proxy name is judged by itself', () => {
  const proxies = [{ host: 'proxy.corp.example', port: 8080 }];
  const toProxy = { protocol: 'tcp', host: 'proxy.corp.example', port: 8080 };
  const standard = policy({ mode: 'standard', proxies, rules: [{ id: 'no-old', action: 'deny', cidr: '10.9.0.0/16' }] });
  const both = evaluate(standard, { source: tabA, destination: toProxy, addresses: ['10.1.0.1', '10.9.0.1'] });
  assert.deepEqual([both.action, both.reason, both.addresses], ['allow', 'upstream-proxy', ['10.1.0.1']]);
  const reversed = evaluate(standard, { source: tabA, destination: toProxy, addresses: ['10.9.0.1', '10.1.0.1'] });
  assert.deepEqual(reversed.addresses, ['10.1.0.1']);
  assert.equal(evaluate(standard, { source: tabA, destination: toProxy, addresses: ['10.9.0.1'] }).reason, 'rule-deny');
  const strict = policy({ mode: 'strict', proxies, rules: [{ id: 'proxy-a', action: 'allow', cidr: '10.1.0.0/16' }, { id: 'npm', action: 'allow', host: 'registry.npmjs.org' }] });
  const blind = evaluate(strict, { source: tabA, destination: toProxy, addresses: ['10.2.0.1', '10.1.0.1'] });
  assert.deepEqual([blind.action, blind.rule, blind.addresses], ['allow', 'proxy-a', ['10.1.0.1']]);
  // With a target, a deny on one proxy address leaves the others, and a deny on all denies.
  const target = evaluate(standard, { source: tabA, destination: toProxy, addresses: ['10.9.0.1', '10.1.0.1'], target: https('registry.npmjs.org') });
  assert.deepEqual([target.action, target.addresses], ['allow', ['10.1.0.1']]);
  const closed = evaluate(standard, { source: tabA, destination: toProxy, addresses: ['10.9.0.1'], target: https('registry.npmjs.org') });
  assert.deepEqual([closed.action, closed.reason, closed.rule], ['deny', 'rule-deny', 'no-old']);
  const watched = evaluate(policy({ proxies, rules: [{ id: 'no-old', action: 'deny', cidr: '10.9.0.0/16' }] }),
    { source: tabA, destination: toProxy, addresses: ['10.9.0.1'], target: https('registry.npmjs.org') });
  assert.deepEqual([watched.action, watched.reason, watched.addresses], ['allow', 'monitor', ['10.9.0.1']]);
  assert.deepEqual(watched.matched, { action: 'deny', reason: 'rule-deny', rule: 'no-old' });
});

test('parsePolicy reads upstream proxies and reports bad ones', () => {
  assert.deepEqual(policy({ proxies: [{ host: 'Proxy.Corp.example', port: 8080 }] }).proxies, [{ host: 'proxy.corp.example', port: 8080 }]);
  const bad = parsePolicy(JSON.stringify({ version: 1, proxies: [{ host: '127.0.0.1' }, 'x', { host: '127.0.0.1', port: 3128, user: 'a' }, { host: '127.0.0.1', port: 3128 }, { host: '127.0.0.1', port: 3128 }] }));
  assert.deepEqual(bad.errors.map(error => error.path), ['proxies[0]', 'proxies[1]', 'proxies[2].user', 'proxies[3]', 'proxies[4]']);
  assert.equal(parsePolicy('{"version":1,"proxies":{}}').errors[0].path, 'proxies');
});
