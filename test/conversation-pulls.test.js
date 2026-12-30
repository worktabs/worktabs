const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { createConversationPulls } = require('../src/repos/conversation-pulls');

const url = (number, repo = 'octo/site', host = 'github.com') => `https://${host}/${repo}/pull/${number}`;
const local = path.resolve('test-repos', 'site');
const wsl = '\\\\wsl.localhost\\Ubuntu\\home\\me\\site';
const open = (number, checks = null) => ({ number, title: `Change ${number}`, state: 'open', head: null, checks });
const merged = (number) => ({ ...open(number), state: 'merged' });

function fixture({ tabs = [{ folder: local, urls: [] }], githubRemote, hosts = async () => ['github.com'] } = {}) {
  const f = { tabs, asked: [], answers: new Map(), now: 1000000, changes: 0, timers: [], log: [], hold: null, fail: null };
  f.pulls = createConversationPulls({
    linked: () => f.tabs, hosts,
    states: async (urls, { folder }) => {
      f.asked.push([folder, ...urls]);
      const answer = new Map(urls.map((each) => [each, f.answers.get(each) || null]));
      if (f.hold) await f.hold;
      if (f.fail || urls[0] === f.failFrom) throw f.fail || new Error('502');
      return answer;
    },
    remote: (repo) => (repo === local ? { url: 'https://github.com/Octo/Site', current: null } : undefined), githubRemote,
    changed: () => { f.changes++; f.pulls.gather(); }, log: (line) => f.log.push(line), now: () => f.now,
    schedule: (run, ms) => { const timer = { run, ms }; f.timers.push(timer); return timer; },
    cancel: (timer) => { f.timers = f.timers.filter((each) => each !== timer); },
  });
  f.tick = async (ms) => {
    const due = f.timers.filter((timer) => timer.ms === ms);
    f.timers = f.timers.filter((timer) => timer.ms !== ms);
    for (const timer of due) timer.run();
    for (let i = 0; i < 10; i++) await new Promise(setImmediate);
  };
  f.states = (folder = local, repo = folder) => f.pulls.view({ folder, repo }, f.tabs.find((tab) => tab.folder === folder).urls).map((pull) => pull.state);
  return f;
}
const GATHER = 300;
const PENDING = 60 * 1000;

test('the pull requests of all conversations are asked for in one call for each place and host', async () => {
  const f = fixture({ hosts: async () => ['github.com', 'github.corp'], tabs: [
    { folder: local, urls: [url(1), url(1, 'octo/tools'), url(5, 'octo/site', 'github.corp')] },
    { folder: path.resolve('test-repos', 'tools'), urls: [url(1, 'octo/tools'), url(2)] },
    { folder: wsl, urls: [url(1)] },
  ] });
  f.answers.set(url(1), merged(1)).set(url(1, 'octo/tools'), open(1));
  for (let i = 0; i < 5; i++) f.pulls.gather();
  assert.deepEqual(f.states(), ['unknown', 'unknown', 'unknown']);
  await f.tick(GATHER);
  assert.deepEqual(f.asked, [[local, url(1), url(1, 'octo/tools'), url(2)], [local, url(5, 'octo/site', 'github.corp')], [wsl, url(1)]]);
  // The same number in two repositories, one merged.
  assert.deepEqual(f.states(), ['merged', 'open', 'unknown']);
  assert.deepEqual([f.changes, f.states(wsl)], [1, ['merged']]);
  // Showing them asks for nothing more, also for the one GitHub did not know.
  await f.tick(GATHER);
  assert.equal(f.asked.length, 3);
});

test('a read again leaves out merged ones and, unless something was done, those read a moment ago', async () => {
  const f = fixture({ tabs: [{ folder: local, urls: [url(1), url(2)] }] });
  f.answers.set(url(1), merged(1)).set(url(2), open(2));
  await f.pulls.refresh();
  f.now += 14999;
  await f.pulls.refresh();
  assert.equal(f.asked.length, 1);
  await f.pulls.refresh('now');
  f.now += 15000;
  await f.pulls.refresh();
  assert.deepEqual(f.asked.slice(1), [[local, url(2)], [local, url(2)]]);
  assert.equal(f.changes, 1);
});

test('something done during a read is read after it, once', async () => {
  const f = fixture({ tabs: [{ folder: local, urls: [url(1)] }] });
  f.answers.set(url(1), open(1));
  let release;
  f.hold = new Promise((resolve) => { release = resolve; });
  const first = f.pulls.refresh('now');
  f.pulls.refresh('now');
  f.pulls.refresh();
  await new Promise(setImmediate);
  assert.equal(f.asked.length, 1);
  f.answers.set(url(1), merged(1));
  release();
  await first;
  assert.equal(f.asked.length, 2);
});

test('running checks are read again a minute later, until none runs', async () => {
  const f = fixture({ tabs: [{ folder: local, urls: [url(1)] }] });
  const checks = (state) => ({ oid: 'a', state, runs: [], total: 1, at: null });
  f.answers.set(url(1), open(1, checks('pending')));
  await f.pulls.refresh('now');
  await f.pulls.refresh('now');
  assert.equal(f.timers.filter((timer) => timer.ms === PENDING).length, 1);
  f.answers.set(url(1), open(1, checks('success')));
  await f.tick(PENDING);
  assert.equal(f.asked.length, 3);
  assert.equal(f.timers.filter((timer) => timer.ms === PENDING).length, 0);
  assert.equal(f.pulls.view({ folder: local, repo: local }, [url(1)])[0].checks.state, 'success');
});

test('a host gh is not signed in to is never asked, and its pull requests still show', async () => {
  const f = fixture({ tabs: [{ folder: local, urls: [url(1, 'octo/site', 'evil.example')] }] });
  await f.pulls.refresh('now');
  assert.deepEqual(f.asked, []);
  assert.deepEqual(f.pulls.view({ folder: local, repo: local }, f.tabs[0].urls)[0], {
    url: url(1, 'octo/site', 'evil.example'), number: 1, repo: 'evil.example/octo/site', name: 'octo/site', state: 'unknown', title: '', checks: null });
});

test('a failed read keeps what is known, says why in the log and asks again later', async () => {
  const f = fixture({ tabs: [{ folder: local, urls: [url(1)] }] });
  f.answers.set(url(1), open(1));
  await f.pulls.refresh('now');
  f.fail = new Error('offline\nmore');
  await f.pulls.refresh('now');
  assert.deepEqual([f.states(), f.changes, f.log], [['open'], 1, [`pull requests of conversations (gh for ${local}): offline`]]);
  f.fail = null;
  f.answers.set(url(1), merged(1));
  f.now += 15000;
  await f.pulls.refresh();
  assert.deepEqual(f.states(), ['merged']);
});

test('one call that fails leaves the other fifties of the host', async () => {
  const urls = Array.from({ length: 120 }, (_, i) => url(i + 1));
  const f = fixture({ tabs: [{ folder: local, urls }] });
  for (const [i, each] of urls.entries()) f.answers.set(each, merged(i + 1));
  f.failFrom = url(51);
  await f.pulls.refresh('now');
  assert.deepEqual(f.asked.map((call) => call.length - 1), [50, 50, 20]);
  const states = f.states();
  assert.deepEqual([states[0], states[49], states[50], states[99], states[100], states[119]], ['merged', 'merged', 'unknown', 'unknown', 'merged', 'merged']);
  assert.equal(f.log.length, 1);
});

test('only another repository is named, with its owner where two share a name', () => {
  const f = fixture();
  const names = (repo, ...urls) => f.pulls.view({ folder: local, repo }, urls).map((pull) => pull.name);
  assert.deepEqual(names(local, url(1), url(2, 'octo/tools')), [null, 'tools']);
  assert.deepEqual(names(local, url(1), url(2, 'other/site'), url(3, 'octo/site2')), [null, 'other/site', 'site2']);
  assert.deepEqual(names(local, url(2, 'other/site')), ['other/site']);
  assert.deepEqual(names(null, url(1)), ['site']);
  // A WSL tab restored from the last run, whose distribution has not answered yet.
  assert.equal(f.pulls.view({ folder: local, repo: undefined, sidebarRepo: local }, [url(1)])[0].name, null);
});

test('the remote of a repository the side bar does not list is read once, also when that fails', async () => {
  const other = path.resolve('test-repos', 'unlisted');
  const gone = path.resolve('test-repos', 'gone');
  const read = [];
  const f = fixture({
    tabs: [{ folder: local, repo: local, urls: [url(1)] }, { folder: other, repo: other, urls: [url(1, 'octo/tools')] }, { folder: gone, repo: gone, urls: [url(1)] },
      { folder: path.resolve('test-repos', 'quiet'), repo: path.resolve('test-repos', 'quiet'), urls: [] }],
    githubRemote: async (repo) => { read.push(repo); if (repo === gone) throw new Error('no answer'); return { url: 'https://github.com/octo/tools' }; },
  });
  for (let i = 0; i < 3; i++) {
    f.pulls.gather();
    await f.tick(GATHER);
  }
  assert.deepEqual(read, [other, gone]);
  assert.deepEqual(f.tabs.slice(0, 3).map((tab) => f.pulls.view(tab, tab.urls)[0].name), [null, null, 'site']);
});
