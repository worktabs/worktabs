const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { runPending } = require('../src/button-feedback');

// The header and the report share one page, so an id used twice hands one the other's element.
test('every id on the page is used once', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/harness-view/index.html'), 'utf8');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => id);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), []);
});

test('the header follows page changes and leaves report data alone while it is open', async () => {
  const elements = new Map();
  const tabIds = ['overview', 'office', 'rungraph', 'harness'];
  function get(id) {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, prepend() {}, addEventListener(type, fn) { this[type] = fn; },
      querySelectorAll() { return id === 'tools' ? tabIds.map(get) : []; },
      querySelector() { return this.count ??= {}; },
      get value() { return id; },
      focus() { document.activeElement = this; },
      remove() {},
      sandbox: { add() {} },
      style: { setProperty(key, value) { this[key] = value; } },
      setAttribute(name, value) { this[name] = value; }, closest() { return get('office'); },
      getAttribute(name) { return this[name] ?? null; }, removeAttribute(name) { delete this[name]; },
    });
    return elements.get(id);
  }
  let header, keydown, resize, counts;
  const events = [];
  const host = {
    platform: 'win32', onWidth(fn) { resize = fn; }, onCounts(fn) { counts = fn; }, onTheme() {},
    revealNext(state) { events.push(state); }, openSettings() { events.push('settings'); },
    onHeader(fn) { header = fn; }, close() { events.push('close'); }, showView(view) { events.push(['view', view]); },
    openCurrent() { events.push('open report'); }, onGraph() {}, graph(message) { events.push(message.type); },
  };
  const document = {
    body: get('body'), activeElement: null, getElementById: get, createElement: get,
    addEventListener(name, fn) { if (name === 'keydown') keydown = fn; },
  };
  const context = vm.createContext({
    window: { host, githubBrowser: { onState() {} } }, document,
    attachStartup: () => () => {},
    createPageTheme: () => () => {}, createIcons: () => ({ logo() {} }), runPending, showKeyPresses: () => {},
    createScopeControls: () => () => {},
    createSessionList: () => ({ watch() {}, show() {} }),
    createUsagePanel: () => ({ watch() {} }), createStalledCard: () => ({ watch() {} }), toolCredits: {},
    t: (text, args) => text.replace(/\{(\w+)\}/g, (_, key) => args[key]),
  });
  for (const script of ['visualizer.js', 'header.js']) {
    const file = path.join(__dirname, '../src/harness-view', script);
    vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  }
  context.attachHeader(() => events.push('release'));
  assert.equal(get('office-scope').textContent, 'Windows · 24 hours');
  const sources = ['Windows', 'WSL · Ubuntu'];
  context.showTeamScope({ sources, unavailable: [] });
  assert.equal(get('office-scope').textContent, '2 environments · 24 hours');
  assert.match(get('office').title, /Windows, WSL · Ubuntu/);
  assert.equal(get('team-hosts').dataset.scopeId, JSON.stringify(sources));
  context.showTeamScope({ sources, unavailable: sources.slice(1) });
  assert.match(get('team-unavailable').textContent, /Unavailable: WSL · Ubuntu/);
  header({ mode: 'viewer', distro: 'Fedora', visible: true, canGraph: true });
  assert.equal(get('team-hosts').textContent, sources.join(', '));
  context.showTeamScope({ sources, unavailable: [] });
  assert.equal(get('team-unavailable').hidden, true);
  assert.equal(get('team-hosts').dataset.scopeId, JSON.stringify(sources));
  host.platform = 'darwin';
  context.showTeamScope({ sources: ['macOS'], unavailable: [] });
  assert.equal(get('office-scope').textContent, 'This host · 24 hours');
  assert.match(get('office').title, /macOS/);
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
  await Promise.resolve();
  // The gear stays pressed until Settings shows, and asks only once meanwhile.
  let shown;
  host.openSettings = () => { events.push('settings'); return new Promise((resolve) => { shown = resolve; }); };
  get('settings').click();
  get('settings').click();
  assert.deepEqual(events.splice(0), ['settings']);
  assert.equal(get('settings')['aria-busy'], 'true');
  assert.equal(get('settings')['aria-disabled'], 'true');
  assert.equal(get('settings').dataset.pending, 'press');
  shown();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(get('settings')['aria-busy'], undefined);
  assert.equal(get('settings').dataset.pending, undefined);
  get('settings').click();
  assert.deepEqual(events.splice(0), ['settings']);
  shown();
  counts({ waiting: 0, working: 2 });
  assert.equal(get('waiting').hidden, true);
  assert.equal(get('working').hidden, false);
  header({ mode: 'code', visible: false, canGraph: false });
  assert.equal(get('home').hidden, true);
  assert.equal(get('tools').hidden, true);
  header({ mode: 'code', visible: true, canGraph: false });
  assert.equal(get('home').hidden, false);
  assert.equal(get('home').getAttribute('aria-label'), 'Home');
  get('home').onclick();
  assert.equal(events.pop(), 'open report');
  header({ mode: 'harness', visible: true, canGraph: false });
  assert.equal(get('home-label').textContent, 'Back');
  assert.equal(get('tools').hidden, false);
  assert.equal(get('harness').getAttribute('aria-pressed'), 'true');
  assert.equal(document.activeElement, get('harness'));
  assert.equal(get('overview').disabled, true);
  assert.match(get('overview').title, /Open a Git worktree/);
  get('home').onclick();
  assert.equal(events.pop(), 'close');

  header({ mode: 'github', visible: true, canBrowse: true, canGraph: true });
  assert.equal(get('github-bar').hidden, false);
  assert.equal(get('github')['aria-pressed'], 'true');
  assert.equal(get('home-label').textContent, 'Home');
  get('home').onclick();
  assert.equal(events.pop(), 'show');
  header({ mode: 'viewer', visible: true, chat: true, canChat: true, canBrowse: true, canGraph: true });
  assert.equal(get('home-label').textContent, 'Back');
  assert.equal(get('graph').hidden, false);
  assert.equal(get('tools').hidden, false);
  assert.equal(get('overview').getAttribute('aria-pressed'), 'true');
  assert.equal(get('overview').disabled, false);
  assert.match(get('office').title, /macOS/);
  for (const id of ['chat', 'review', 'code', 'github', 'github-bar']) assert.equal(get(id).hidden, true);
  get('harness').onclick();
  assert.equal(events.pop(), 'open report');
  header({ mode: 'harness', visible: true, canGraph: true });
  assert.equal(get('graph').hidden, true);
  assert.equal(get('tools').hidden, false);
  get('home').onclick();
  assert.equal(events.pop(), 'close');

  header({ mode: 'code', visible: true, canGraph: true, view: 'code' });
  get('home').onclick();
  assert.equal(events.pop(), 'open report');
  assert.equal(get('tools').hidden, true);
  assert.equal(get('github-bar').hidden, true);
  assert.equal(get('code')['aria-pressed'], 'true');
  events.length = 0;
  // Chat and Code: pressed by what the tab shows, and Code shows whenever Chat does.
  header({ mode: 'code', chat: true, canChat: false, view: 'code', unreviewed: 0 });
  assert.equal(get('chat').hidden, false);
  assert.equal(get('chat').disabled, true);
  assert.equal(get('code').hidden, false);
  assert.match(get('chat').title, /folder is trusted/);
  assert.equal(get('review').disabled, true);
  assert.match(get('review').title, /folder is trusted/);
  assert.equal(get('review').count.hidden, true);
  header({ mode: 'code', visible: true, chat: true, canChat: true, view: 'review', unreviewed: 3 });
  assert.equal(get('review')['aria-pressed'], 'true');
  assert.equal(get('code')['aria-pressed'], 'false');
  assert.equal(get('review')['aria-label'], 'Review, 3 changed files');
  assert.equal(get('review').title, 'Review, 3 changed files');
  assert.equal(get('review').count.textContent, '3');
  assert.equal(get('review').count.hidden, false);
  header({ mode: 'code', visible: true, chat: true, canChat: true, view: 'code', unreviewed: 1 });
  assert.equal(get('review')['aria-label'], 'Review, 1 changed file');
  header({ mode: 'code', visible: true, chat: true, canChat: true, view: 'chat', unreviewed: 0 });
  assert.equal(get('chat').disabled, false);
  assert.equal(get('chat')['aria-pressed'], 'true');
  assert.equal(get('code')['aria-pressed'], 'false');
  header({ mode: 'harness', visible: true, chat: true, canChat: true, view: 'chat' });
  assert.equal(get('chat')['aria-pressed'], 'false');
  assert.deepEqual(events.splice(0), ['release', 'release', 'release', 'release']);
  header({ mode: 'code', visible: true });
  assert.equal(get('chat').hidden, true);
  const clicks = events.length;
  get('chat').click();
  await new Promise((resolve) => setImmediate(resolve));
  get('review').click();
  await new Promise((resolve) => setImmediate(resolve));
  get('code').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.splice(clicks), [['view', 'chat'], ['view', 'review'], ['view', 'code']]);
  assert.deepEqual(events.splice(0), ['release']);
  keydown({ key: 'Escape', defaultPrevented: true });
  keydown({ key: 'Escape' });
  assert.deepEqual(events, ['close']);
});

test('the Security button shows its view only where the main process offers it', () => {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, prepend() {}, addEventListener(type, fn) { this[type] = fn; }, querySelectorAll: () => [], querySelector() { return {}; },
      style: { setProperty() {} }, setAttribute(name, value) { this[name] = value; }, closest() { return this; },
      getAttribute(name) { return this[name] ?? null; }, removeAttribute(name) { delete this[name]; },
    });
    return elements.get(id);
  };
  let header;
  const shown = [];
  const opened = [];
  const host = {
    platform: 'win32', onWidth() {}, onCounts() {}, onTheme() {}, onHeader(fn) { header = fn; }, close() {},
    securityGet() {}, securityOpen() { opened.push('security'); },
  };
  const context = vm.createContext({
    window: { host, githubBrowser: { onState() {} } },
    document: { body: get('body'), getElementById: get, addEventListener() {} },
    attachStartup: () => () => {}, createPageTheme: () => () => {}, createIcons: () => ({ logo() {} }), runPending, showKeyPresses: () => {},
    t: (text) => text, showAgents: () => {}, createSecurityView: ({ host: given }) => {
      assert.equal(given, host);
      return { show: (on) => shown.push(on) };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/harness-view/header.js'), 'utf8'), context);
  context.attachHeader(() => {});
  header({ mode: 'code', visible: false, canSecurity: false });
  assert.equal(get('security').hidden, true);
  header({ mode: 'code', visible: false, canSecurity: true });
  assert.equal(get('security').hidden, false);
  // With no repository tab, Code still leads back from the Security view.
  assert.equal(get('code').hidden, false);
  get('security').click();
  assert.deepEqual(opened, ['security']);
  header({ mode: 'security', visible: true, canSecurity: true });
  assert.equal(get('security')['aria-pressed'], 'true');
  assert.equal(get('code')['aria-pressed'], 'false');
  header({ mode: 'harness', visible: true, canSecurity: true });
  assert.deepEqual(shown, [false, false, true, false]);
  assert.equal(get('security').hidden, true, 'Home has its own buttons');
  header({ mode: 'viewer', visible: true, canSecurity: true, securityPending: 1 });
  assert.equal(get('security').hidden, false, 'an answer needed is not missed in Home');
  // The count of approval cards waiting, on the button, and in its name.
  header({ mode: 'code', visible: true, canSecurity: true });
  assert.equal(get('security-pending').hidden, true);
  header({ mode: 'code', visible: true, canSecurity: true, securityPending: 2 });
  assert.equal(get('security-pending').hidden, false);
  assert.equal(get('security-pending').textContent, '2');
  assert.equal(get('security')['aria-label'], 'Security, {count} waiting for approval');
  header({ mode: 'code', visible: true, canSecurity: false, securityPending: 2 });
  assert.equal(get('security-pending').hidden, true);
  assert.equal(get('security')['aria-label'], 'Security');
});
