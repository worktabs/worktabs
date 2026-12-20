const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHistory } = require('../src/network/history');
const { createPrompts } = require('../src/network/prompts');
const { parsePolicy } = require('../src/network/policy');
const { coveragePaths, createSecurityService, recordInput } = require('../src/network/security-service');

const REPO = path.join(path.sep, 'repos', 'api');
const TREE = path.join(path.sep, 'repos', 'api-fix');

function decided(overrides = {}) {
  return {
    path: 'electron-tabs', source: { kind: 'workload', repository: REPO, worktree: TREE }, protocol: 'https', host: 'registry.npmjs.org', port: 443,
    action: 'allow', reason: 'default-allow', rule: null, mode: 'standard', scope: null, via: null, unresolved: false, matched: null, prompt: null, handoff: null,
    ...overrides,
  };
}

function setup(t, { text = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-security-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = [];
  const schedule = (fn) => { timers.push(fn); return timers.length; };
  const history = createHistory({ dir, schedule, cancel: () => {} });
  const prompts = createPrompts({ schedule, cancel: () => {}, id: (() => { let n = 0; return () => `p${++n}`; })() });
  const files = { text, writes: [], pending: null };
  const rules = {
    current: () => ({ status: files.text === null ? 'default' : 'trusted', policy: files.text === null ? parsePolicy('{"version":1}').policy : parsePolicy(files.text).policy, pending: files.pending }),
    text: () => files.text,
    write: (next) => { files.writes.push(next); files.text = next; return true; },
  };
  const sent = [];
  const notified = [];
  let confirmed = true;
  const service = createSecurityService({
    history, prompts, rules, send: (type, data) => sent.push([type, data]), notify: (prompt) => notified.push(prompt.id),
    confirmClear: async () => confirmed, capabilities: () => [
      { path: 'electron-tabs', environment: 'app', level: 'enforce', state: 'active' },
      { path: 'external-links', environment: 'app', level: 'enforce', state: 'active', handoff: 'target-visible' },
      { path: 'workloads', environment: 'tabs', level: 'none', state: 'active' },
    ], environments: () => ['windows', 'wsl:Ubuntu'],
  });
  return { service, history, prompts, files, sent, notified, setConfirm: (value) => { confirmed = value; } };
}

test('a decision becomes a record: denies are REJECTED, allowed ones stay open until they end', (t) => {
  const { service, sent } = setup(t);
  const denied = service.track(decided({ action: 'deny', reason: 'not-allowed', mode: 'strict' }), { environment: 'app', level: 'enforce' });
  assert.equal(denied.outcome, 'rejected');
  const allowed = service.track(decided(), { environment: 'app', level: 'enforce' });
  assert.equal(allowed.outcome, 'ok');
  assert.deepEqual(sent.map(([type, data]) => [type, data.record.id, data.open]), [['add', denied.id, false], ['add', allowed.id, true]]);
  assert.deepEqual(service.get().open, [allowed.id]);
  service.end(allowed.id, { outcome: 'closed', duration: 1200 });
  assert.deepEqual(service.get().open, []);
  assert.deepEqual(sent.at(-1)[1], { record: { ...allowed, outcome: 'closed', duration: 1200 }, open: false });
  // A handoff went to the browser and is not a connection Worktabs keeps open.
  assert.equal(service.track(decided({ path: 'external-links', handoff: 'browser' }), { environment: 'app' }).outcome, 'handoff');
  // A denied link was never handed over.
  assert.equal(service.track(decided({ path: 'external-links', handoff: 'browser', action: 'deny', reason: 'not-allowed' }), { environment: 'app' }).outcome, 'rejected');
  assert.deepEqual(service.get().open, []);
});

test('a rule broken in Monitor is kept as a violation, never as an approval', () => {
  const input = recordInput(decided({ mode: 'monitor', reason: 'monitor', matched: { action: 'deny', reason: 'rule-deny', rule: 'no-pastebin' } }), { environment: 'windows', level: 'observe' });
  assert.equal(input.outcome, 'ok');
  assert.deepEqual(input.violation, { reason: 'rule-deny', rule: 'no-pastebin' });
  assert.equal(recordInput(decided({ matched: { action: 'allow', reason: 'rule-allow', rule: 'npm' } }), { environment: 'app' }).violation, null);
});

test('coverage lists each way out per environment of the open tabs at the level it has', () => {
  const paths = coveragePaths('strict', [
    { path: 'electron-app', environment: 'app', level: 'enforce', state: 'active' },
    { path: 'app-commands', environment: 'app', level: 'none', state: 'active' },
    { path: 'workloads', environment: 'tabs', level: 'observe', state: 'unverified' },
  ], ['windows', 'wsl:Ubuntu']);
  assert.deepEqual(paths.map(item => [item.group, item.environment, item.effective]), [
    ['pages', 'app', 'strict'], ['commands', 'app', 'unavailable'], ['windows', 'windows', 'unavailable'], ['wsl:Ubuntu', 'wsl:Ubuntu', 'unavailable'],
  ]);
  assert.equal(coveragePaths('monitor', [{ path: 'workloads', environment: 'tabs', level: 'observe', state: 'active' }], [])[0].effective, 'monitor');
  assert.equal(coveragePaths('standard', [{ path: 'electron-app', environment: 'app', level: 'enforce', state: 'interrupted' }], [])[0].effective, 'unavailable');
});

test('a rule is made from the recorded connection, never from fields the page sends', (t) => {
  const { service, files } = setup(t);
  const record = service.track(decided({ action: 'deny', reason: 'not-allowed', mode: 'strict' }), { environment: 'app', level: 'enforce' });
  const draft = service.draft({ record: record.id });
  assert.equal(draft.from.host, 'registry.npmjs.org');
  assert.deepEqual(draft.options.scopes, ['worktree', 'repository', 'app']);
  // The page cannot name a host, a scope the connection does not have, or a missing record.
  assert.match(service.draft({ record: 999 }).error, /no longer/);
  assert.match(service.draft({ host: 'evil.example' }).error, /no longer/);
  const choice = { action: 'allow', host: 'exact', protocol: 'this', port: 'this', scope: 'worktree' };
  assert.match(service.preview({ record: record.id }, { ...choice, scope: 'elsewhere' }).error, /Choose/);
  assert.match(service.preview({ record: record.id }, { ...choice, host: 'evil.example' }).error, /Choose/);
  const preview = service.preview({ record: record.id }, { ...choice, host: 'registry.npmjs.org' });
  assert.match(preview.error, /Choose/);
  const ok = service.preview({ record: record.id }, choice);
  assert.equal(ok.rule.host, 'registry.npmjs.org');
  assert.equal(ok.rule.worktree, TREE);
  assert.equal(files.writes.length, 0);
  const saved = service.save({ record: record.id }, choice);
  assert.deepEqual(saved, { ok: true, rule: 'allow-registry.npmjs.org' });
  assert.equal(files.writes.length, 1);
  assert.equal(JSON.parse(files.text).rules[0].host, 'registry.npmjs.org');
  assert.equal(parsePolicy(files.text).policy.rules[0].id, 'allow-registry.npmjs.org');
});

test('a link handed to another app is recorded by its scheme, and no rule is made from it', (t) => {
  const { service } = setup(t);
  const record = service.track(decided({ protocol: 'vscode', host: null, port: null, handoff: 'app', reason: 'handoff' }), { environment: 'app', level: 'enforce' });
  assert.equal(record.outcome, 'handoff');
  assert.equal(record.protocol, 'vscode');
  assert.equal(record.host, null);
  assert.match(service.draft({ record: record.id }).error, /no longer/);
});

test('no rule is added while the rules file waits for the user’s review', (t) => {
  const { service, files } = setup(t, { text: '{"version":1,"mode":"strict"}' });
  const record = service.track(decided({ action: 'deny', reason: 'not-allowed', mode: 'strict' }), { environment: 'app' });
  files.pending = { status: 'changed', digest: 'x', errors: [] };
  const choice = { action: 'allow', host: 'exact', protocol: 'this', port: 'this', scope: 'app' };
  assert.match(service.save({ record: record.id }, choice).error, /changed outside Worktabs/);
  assert.equal(files.writes.length, 0);
});

test('a prompt is answered only with allow once or deny; a saved rule answers it as allow-rule', async (t) => {
  const { service, prompts, notified, sent } = setup(t);
  const source = { kind: 'workload', repository: REPO, worktree: TREE, launch: 'tab-1:7' };
  const destination = { protocol: 'https', host: 'api.example.com', port: 443 };
  const first = prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  assert.deepEqual(notified, ['p1']);
  assert.equal(sent.at(-1)[0], 'prompts');
  assert.equal(service.respond('p1', 'allow-rule'), false);
  assert.equal(service.respond('p1', 'maybe'), false);
  assert.equal(service.respond('p1', 'allow-once'), true);
  assert.deepEqual(await first, { answer: 'allow-once', by: 'user' });
  const second = prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  assert.deepEqual(notified, ['p1', 'p2']);
  // The dialog of a prompt can only allow, whatever the page sends as the action.
  const preview = service.preview({ prompt: 'p2' }, { action: 'deny', host: 'exact', protocol: 'this', port: 'this', scope: 'repository' });
  assert.equal(preview.rule.action, 'allow');
  assert.equal(preview.rule.repository, REPO);
  assert.equal(service.save({ prompt: 'p2' }, { action: 'deny', host: 'domain', protocol: 'this', port: 'this', scope: 'repository' }).ok, true);
  assert.deepEqual(await second, { answer: 'allow-rule', by: 'user' });
  assert.match(service.draft({ prompt: 'p2' }).error, /no longer/);
});

test('history is cleared only after the user confirms', async (t) => {
  const { service, sent, setConfirm } = setup(t);
  service.track(decided(), { environment: 'app' });
  setConfirm(false);
  assert.equal(await service.clear(), false);
  assert.equal(service.get().records.length, 1);
  setConfirm(true);
  assert.equal(await service.clear(), true);
  assert.deepEqual(service.get().records, []);
  assert.deepEqual(service.get().open, []);
  assert.deepEqual(sent.at(-1), ['clear', null]);
});

test('the view’s first read carries coverage, the policy and only valid periods', (t) => {
  const { service } = setup(t, { text: '{"version":1,"mode":"strict","scopes":[{"repository":"' + REPO.replace(/\\/g, '\\\\') + '","mode":"standard"}]}' });
  const data = service.get();
  assert.deepEqual(data.policy, { mode: 'strict', status: 'trusted', rules: 0, scopes: 1, pending: false });
  assert.deepEqual(data.coverage.paths.map(item => [item.group, item.effective]), [
    ['pages', 'strict'], ['browser', 'strict'], ['windows', 'unavailable'], ['wsl:Ubuntu', 'unavailable'],
  ]);
  service.track(decided(), { environment: 'app' });
  assert.equal(service.list({ since: 'yesterday', until: {} }).length, 1);
  assert.equal(service.list({ since: Date.now() + 60000 }).length, 0);
});

test('activity events become records, and their ends finish them', (t) => {
  const { createActivity } = require('../src/network/activity');
  const { service, history } = setup(t);
  const activity = createActivity();
  service.attach(activity, (event) => ({ environment: event.source.kind === 'app' ? 'app' : 'windows', level: 'enforce' }));
  const destination = { protocol: 'https', host: 'api.example.com', port: 443 };
  const decision = { action: 'allow', reason: 'default-allow', rule: null, mode: 'standard', scope: null, matched: null, via: null, unresolved: false };
  const source = { kind: 'workload', repository: REPO, worktree: TREE };
  const ok = activity.record({ path: 'electron-tabs', source, destination, decision });
  const failed = activity.record({ path: 'electron-tabs', source, destination, decision });
  activity.record({ path: 'electron-tabs', source, destination, decision: { ...decision, action: 'prompt', reason: 'not-allowed', mode: 'strict' }, action: 'deny', asked: { answer: 'deny', by: 'expired' } });
  activity.record({ path: 'electron-tabs', source, destination, decision: { ...decision, action: 'prompt', reason: 'not-allowed', mode: 'strict' }, action: 'deny', asked: { answer: 'deny', by: 'user' } });
  assert.deepEqual(service.get().open.length, 2);
  activity.finish(ok.seq, { outcome: 'ok', duration: 30 });
  activity.finish(failed.seq, { outcome: 'error', duration: 5 });
  const records = history.list();
  assert.deepEqual(records.map(item => [item.outcome, item.reason, item.duration]), [['ok', 'default-allow', 30], ['error', 'network-error', 5], ['rejected', 'expired', null], ['rejected', 'user-deny', null]]);
  assert.deepEqual(service.get().open, []);
});
