const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('the header follows page changes and leaves report data alone while it is open', () => {
  const elements = new Map();
  function get(id) {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, prepend() {}, addEventListener(type, fn) { this[type] = fn; }, querySelectorAll: () => [],
      querySelector() { return this.count ??= {}; },
      style: { setProperty(key, value) { this[key] = value; } },
      setAttribute(name, value) { this[name] = value; }, closest() { return this; },
    });
    return elements.get(id);
  }
  let header, keydown, resize, counts;
  const events = [];
  const host = {
    platform: 'win32', onWidth(fn) { resize = fn; }, onCounts(fn) { counts = fn; }, onTheme() {},
    revealNext(state) { events.push(state); }, openSettings() { events.push('settings'); },
    onHeader(fn) { header = fn; }, close() { events.push('close'); },
  };
  const context = vm.createContext({
    window: { host, githubBrowser: { onState() {} } },
    document: { body: get('body'), getElementById: get, addEventListener(name, fn) { if (name === 'keydown') keydown = fn; } },
    attachStartup: () => () => {},
    createPageTheme: () => () => {}, createIcons: () => ({ logo() {} }),
    t: (text, args) => text.replace(/\{(\w+)\}/g, (_, key) => args[key]), showAgents: ({ report }) => events.push(report ? 'report' : 'other'),
  });
  const file = path.join(__dirname, '../src/harness-view/header.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  context.attachHeader(() => events.push('release'));
  assert.equal(get('office-scope').textContent, 'Windows · 24 hours');
  const sources = ['Windows', 'WSL · Ubuntu'];
  get('office-private').checked = false;
  context.showTeamScope({ sources, unavailable: [] });
  assert.equal(get('office-scope').textContent, '2 environments · 24 hours');
  assert.match(get('office-scope').title, /Windows, WSL · Ubuntu/);
  assert.equal(get('office-private').checked, true);
  get('office-private').checked = false;
  context.showTeamScope({ sources, unavailable: sources.slice(1) });
  assert.match(get('team-unavailable').textContent, /Unavailable: WSL · Ubuntu/);
  header({ mode: 'viewer', distro: 'Fedora', visible: true });
  assert.equal(get('team-hosts').textContent, sources.join(', '));
  context.showTeamScope({ sources, unavailable: [] });
  assert.equal(get('team-unavailable').hidden, true);
  assert.equal(get('office-private').checked, false);
  host.platform = 'darwin';
  context.showTeamScope({ sources: ['macOS'], unavailable: [] });
  assert.equal(get('office-scope').textContent, 'This host · 24 hours');
  assert.match(get('office-scope').title, /macOS/);
  host.platform = 'win32';
  events.length = 0;
  for (const width of [180, 260, 600]) {
    resize(width);
    assert.equal(get('body').style['--side'], width + 'px');
  }
  counts({ waiting: 2, working: 5 });
  assert.equal(get('waiting').count.textContent, '2');
  assert.equal(get('working').count.textContent, '5');
  for (const id of ['waiting', 'working', 'settings']) get(id).click();
  assert.deepEqual(events.splice(0), ['waiting', 'working', 'settings']);
  counts({ waiting: 0, working: 2 });
  assert.equal(get('waiting').hidden, true);
  assert.equal(get('working').hidden, false);
  header({ mode: 'harness', visible: true });
  assert.equal(get('agents')['aria-pressed'], 'true');
  header({ mode: 'github', canBrowse: true });
  assert.equal(get('github-bar').hidden, false);
  assert.equal(get('github')['aria-pressed'], 'true');
  header({ mode: 'code', visible: true });
  assert.equal(get('github-bar').hidden, true);
  assert.equal(get('code')['aria-pressed'], 'true');
  keydown({ key: 'Escape', defaultPrevented: true });
  keydown({ key: 'Escape' });
  assert.deepEqual(events, ['report', 'release', 'other', 'release', 'other', 'close']);
});
