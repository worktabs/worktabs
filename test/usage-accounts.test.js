const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { AccountUsage } = require('../src/agents/usage-accounts');
const { UsagePolling } = require('../src/agents/usage-polling');
const { UsageTracker } = require('../src/agents/usage');
const { CodexUsageTracker } = require('../src/codex/codex-usage');
const { HookServer } = require('../src/conversations/hooks');
const { wireHooks } = require('../src/conversations/hook-events');
const { tempDir } = require('./support');

const NOW = Date.now() - 1000;
const resetsAt = Math.floor(NOW / 1000) + 3600;
const KEY = 'a'.repeat(64);
const account = (seq = 1, accountKey = KEY, authMode = 'chatgpt') => ({
  type: 'codex-account', accountKey, authMode, seq, at: NOW + seq, receivedAt: NOW + seq,
});
const quota = (usedPercent, seq = 2, accountKey = KEY) => ({
  type: 'codex-usage', accountKey, seq, at: NOW + seq, receivedAt: NOW + seq, complete: true,
  buckets: [{ id: 'codex', primary: { usedPercent, resetsAt, windowDurationMins: 300 } }],
});
const claude = (utilization) => ({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization, resetsAt } } } });

function setup(t, betaEnabled = () => true) {
  const file = path.join(tempDir(t), 'usage.json');
  const usage = new UsageTracker(file), codexUsage = new CodexUsageTracker();
  const accountUsage = new AccountUsage({ usage, codexUsage, betaEnabled });
  const tabs = new Map(), hooks = new HookServer(), polls = [];
  hooks.agentTokens = { issue: () => null };
  wireHooks({ hooks, tabs, sessions: new EventEmitter(), usage, codexUsage, accountUsage,
    usagePolling: { refresh: agent => polls.push(agent) }, pushState: () => {}, helperRegistered: () => {} });

  function open(id, selection, folder = 'C:/project/' + id, proc = '1') {
    const tab = { id, folder, server: 'running', accountIds: { claude: selection, codex: selection },
      accountNames: selection ? { claude: 'Office', codex: 'Team' } : {} };
    tabs.set(id, tab);
    for (const agent of ['claude', 'codex']) hooks.tokenAnswer('agent-token', id, proc, '', JSON.stringify({ agent }));
    return {
      tab,
      view: () => accountUsage.view(tab, ['claude', 'codex']),
      send: event => hooks.receive(event.type === 'rate_limit_event' ? 'usage' : 'codex', id, proc, JSON.stringify(event)),
      close: () => { accountUsage.clearTab(id); tabs.delete(id); },
    };
  }
  return { usage, codexUsage, accountUsage, open, polls, file };
}

test('a default refresh finishing after a switch cannot replace the named account or log its identity', async t => {
  const { usage, codexUsage, open, polls, file } = setup(t);
  const host = open('default', ''), work = open('work', 'one'), other = open('other', 'two');
  const reads = {}, logs = [];
  const polling = new UsagePolling({ usage, codexUsage, enabled: () => ['claude', 'codex'], options: () => ({}),
    read: agent => new Promise(resolve => { reads[agent] = resolve; }), changed: () => {}, log: record => logs.push(record) });
  const pending = [polling.refresh('claude'), polling.refresh('codex')];
  work.send(account());
  work.send(quota(12));
  work.send(claude(0.36));
  other.send(account());
  other.send(quota(98, 4));
  other.send(claude(0.04));
  assert.deepEqual(polls, []);
  assert.equal(fs.existsSync(file), false);
  reads.claude({ windows: { five_hour: { utilization: 0.72, resetsAt } } });
  reads.codex({ events: [account(), quota(56)] });
  await Promise.all(pending);
  assert.equal(work.view().codexUsage.name, 'Codex · Team');
  assert.equal(work.view().claudeUsage.name, 'Claude · Office');
  for (const [project, codex, claude] of [[work, 12, 36], [other, 98, 4], [host, 56, 72]]) {
    assert.equal(project.view().codexUsage.windows[0].percent, codex);
    assert.equal(project.view().claudeUsage.windows[0].percent, claude);
    assert.equal(project.view().usage[0].percent, claude);
    assert.ok(!JSON.stringify(project.view()).includes(KEY));
  }
  assert.equal(new UsageTracker(file).view()[0].percent, 72);
  assert.doesNotMatch(JSON.stringify(logs), /Team|Office|aaaaaaa/);
  host.send(account(3));
  assert.deepEqual(polls, ['codex']);
});

test('projects share one snapshot per selection within a distribution and keep Windows and WSL separate', t => {
  const { open, polls } = setup(t);
  const host = open('host', 'one');
  const a = open('a', 'one', '//wsl.localhost/Ubuntu/home/a');
  const b = open('b', 'one', '//wsl$/ubuntu/home/b');
  const c = open('c', 'one', '//wsl.localhost/Debian/home/c');
  const wslDefault = open('default', '', '//wsl.localhost/Ubuntu/home/d');
  host.send(account());
  host.send(quota(73));
  a.send(account());
  a.send(quota(11));
  assert.equal(b.view().codexUsage.windows[0].percent, 11);
  assert.equal(c.view().codexUsage.status, 'Usage unavailable');
  assert.equal(wslDefault.view().codexUsage.status, 'Usage unavailable');
  b.send(account(3));
  b.send(quota(25, 4));
  assert.deepEqual(a.view().codexUsage.windows.map(w => w.percent), [25]);
  a.close();
  assert.equal(b.view().codexUsage.windows[0].percent, 25);
  wslDefault.send(account());
  wslDefault.send(quota(9));
  assert.deepEqual(polls, []);
  assert.equal(host.view().codexUsage.windows[0].percent, 73);
});

test('a sign-out or identity change invalidates the named snapshot and fences late quota', t => {
  const { open } = setup(t);
  const work = open('work', 'one');
  work.send(quota(99, 1, null));
  assert.equal(work.view().codexUsage.status, 'Usage unavailable');
  work.send(account(2));
  work.send(quota(15, 3));
  work.send(account(4, null));
  assert.deepEqual(work.view().codexUsage.windows, []);
  const second = 'b'.repeat(64);
  work.send(account(5, second));
  work.send(quota(17, 6));
  assert.equal(work.view().codexUsage.status, 'Usage unavailable');
  work.send(quota(71, 7, second));
  assert.equal(work.view().codexUsage.windows[0].percent, 71);
  work.send(account(8, null, null));
  work.send(quota(81, 9, second));
  assert.equal(work.view().codexUsage.status, 'Signed out');
  assert.deepEqual(work.view().codexUsage.windows, []);
});

test('a restarted tab accepts only its new wrapper and an unresolved tab cannot inherit defaults', t => {
  const { open, accountUsage } = setup(t);
  const work = open('work', 'one');
  work.send(claude(0.36));
  work.send(account());
  work.send(quota(22));
  work.close();
  const next = open('work', 'one', undefined, '2');
  work.send(account(4));
  work.send(quota(88, 5));
  work.send(claude(0.99));
  assert.equal(next.view().claudeUsage.status, 'Usage unavailable');
  assert.equal(next.view().codexUsage.status, 'Usage unavailable');
  next.send(claude(0.55));
  assert.equal(next.view().usage[0].percent, 55);
  next.close();
  const host = open('work', '', undefined, '3');
  host.send(claude(0.26));
  next.send(claude(0.81));
  assert.equal(host.view().usage[0].percent, 26);
  const unknown = open('unknown', undefined);
  unknown.send(claude(0.07));
  assert.equal(unknown.view().claudeUsage.status, 'Usage unavailable');
  assert.deepEqual(unknown.view().usage, []);
  assert.deepEqual(accountUsage.view(null, ['codex']).codexUsage.windows, []);
  assert.equal(host.view().usage[0].percent, 26);
});

test('enabling project accounts while default wrappers are running preserves the launch environment', t => {
  let enabled = false;
  const { open, polls } = setup(t, () => enabled);
  const host = open('host', undefined);
  const ubuntu = open('ubuntu', undefined, '//wsl.localhost/Ubuntu/home/repo');
  host.send(claude(0.23));
  assert.equal(ubuntu.view().usage[0].percent, 23);
  enabled = true;
  host.send(claude(0.45));
  ubuntu.send(account());
  ubuntu.send(quota(81));
  assert.equal(host.view().usage[0].percent, 45);
  assert.deepEqual(host.view().codexUsage.windows, []);
  assert.deepEqual(ubuntu.view().usage, []);
  assert.equal(ubuntu.view().codexUsage.windows[0].percent, 81);
  assert.deepEqual(polls, []);
});

test('late reports after disabling the beta cannot reach a reopened default tab', t => {
  let enabled = true;
  const { open, polls } = setup(t, () => enabled);
  const old = open('project', 'one');
  old.close();
  enabled = false;
  old.send(claude(0.75));
  const current = open('project', undefined, undefined, '2');
  old.send(claude(0.93));
  old.send(account());
  old.send(quota(97));
  assert.deepEqual(polls, []);
  assert.deepEqual(current.view().usage, []);
  assert.deepEqual(current.view().codexUsage.windows, []);
  current.send(claude(0.31));
  assert.equal(current.view().usage[0].percent, 31);
});
