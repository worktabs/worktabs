const assert = require('node:assert/strict');
const test = require('node:test');
const { Document, pageDocument } = require('./support/sidebar-dom');
const { textElementFor } = require('../src/text-element');
const { PROGRESS_CYCLE_MS, createUpdateCard } = require('../src/sidebar/update-card');
const { createAppUpdateCard } = require('../src/sidebar/app-update-card');
const { createDistroCard } = require('../src/sidebar/distro-card');
const { createInstallFailuresCard } = require('../src/sidebar/install-failures-card');
const { createPageTheme } = require('../src/sidebar/page-theme');
const { attachSidebarResize } = require('../src/sidebar/resize');
const { createGithubBar } = require('../src/sidebar/github-bar');
const { createIcons, ICONS, LOGOS } = require('../src/sidebar/icons');
const { createUnclonedSection } = require('../src/sidebar/uncloned');
const { createSidebarRows } = require('../src/sidebar/rows');
const fs = require('node:fs');
const path = require('node:path');

const t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => String(values[name]));

function dom() {
  const document = new Document();
  const el = textElementFor(document);
  const icon = (name) => el('span', `icon ${name}`);
  return { document, el, icon };
}

function assertCardButtons(element, classes) {
  const buttons = element.querySelectorAll('button');
  for (const button of buttons) assert.equal(button.type, 'button');
  assert.deepEqual(buttons.map((button) => button.className), classes);
}

function fakeWindow(extra = {}) {
  const listeners = new Map();
  return {
    innerWidth: 260,
    innerHeight: 800,
    listeners,
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter((f) => f !== fn)); },
    emit(type, event = {}) { for (const fn of listeners.get(type) || []) fn({ type, ...event }); },
    ...extra,
  };
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

test('the update card hides without an update, and offers what each state allows', () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const calls = [];
  const host = new Proxy({}, { get: (_target, name) => () => calls.push(name) });
  const card = createUpdateCard({ element, host, dom: { el }, t, listText: (items) => items.join(', '), clock: () => PROGRESS_CYCLE_MS * 3 + 100 });
  card.render(null);
  assert.equal(element.hidden, true);
  card.render({ status: 'none', items: [] });
  assert.equal(element.hidden, true);

  card.render({ status: 'available', items: [{ name: 'code-server', from: '1', to: '2' }] });
  assert.equal(element.hidden, false);
  assert.equal(element.className, 'update available');
  assert.match(element.textContent, /Update available.*code-server.*1 → 2/);
  const labels = element.querySelectorAll('.update-actions button').map((button) => button.textContent);
  assert.deepEqual(labels, ['Update', 'Later', 'Extensions and updates']);
  assertCardButtons(element, ['close', 'text-button primary', 'text-button', 'text-button']);
  for (const button of element.querySelectorAll('button')) button.click();
  assert.deepEqual(calls, ['dismissUpdate', 'startUpdate', 'dismissUpdate', 'showExtensions']);

  card.render({ status: 'waiting', items: [], busy: ['a', 'b'], detail: '' });
  assert.match(element.querySelector('.update-detail').textContent, /^Waiting for: a, b$/);
  assert.deepEqual(element.querySelectorAll('button').map((button) => button.textContent), ['Cancel the update']);

  card.render({ status: 'applying', items: [] });
  const bar = element.querySelector('.update-progress');
  assert.equal(bar.style.values['--phase'], '-100ms');
  assert.equal(element.querySelectorAll('button').length, 0);
});

test('on Linux an update names this computer, not WSL', () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const card = createUpdateCard({ element, host: { platform: 'linux' }, dom: { el }, t, listText: String });
  card.render({ status: 'done', items: [{ name: 'Claude Code', from: '1.0.0', to: '1.1.0', target: 'linux-x64' }] });
  assert.match(element.querySelector('.update-items li').textContent, /Linux.*Claude Code.*Updated to 1.1.0/);
});

test('a failed second target keeps the first result on both cards and retries only in Settings', () => {
  const item = { name: 'Claude Code', from: '2.1.353', to: '2.1.355', target: 'linux-x64' };
  const update = { status: 'failed', items: [item], detail: 'offline', retryTarget: item.target,
    completed: [{ ...item, from: '2.1.354', target: 'win32-x64' }] };
  for (const settings of [false, true]) {
    const { document, el } = dom();
    const element = document.createElement('section');
    const calls = [];
    const host = { retryUpdate: () => calls.push('retry'), showExtensions: () => calls.push('settings') };
    const card = createUpdateCard({ element, settings, host, dom: { el }, t, listText: String });
    card.render(update);
    assert.match(element.querySelector('.update-title').textContent, /WSL/);
    const rows = element.querySelectorAll('.update-items li');
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent, /Windows.*Claude Code.*Updated to 2.1.355/);
    assert.match(rows[1].textContent, /WSL.*x64.*Claude Code.*2.1.353 → 2.1.355/);
    const button = element.querySelector('.update-actions button');
    if (settings) {
      assert.match(button.textContent, /Retry.*WSL/);
      card.block(true);
      assert.equal(button.disabled, true);
      card.block(false);
    }
    button.click();
    assert.deepEqual(calls, [settings ? 'retry' : 'settings']);
    card.render({ status: 'failed', items: [item] });
    if (settings) assert.equal(element.querySelector('.update-actions'), null);
    card.render({ ...update, status: 'done', retryTarget: undefined });
    assert.match(element.textContent, /Prepared: 2.1.355/);
    assert.doesNotMatch(element.textContent, /Retry/);
  }
});

test('the update card fills its bar by the part of a download done, and sweeps without one', () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const host = new Proxy({}, { get: () => () => {} });
  const card = createUpdateCard({ element, host, dom: { el }, t, listText: (items) => items.join(', '), clock: () => PROGRESS_CYCLE_MS + 300 });
  const items = [{ name: 'code-server', from: '4.145.2', to: '4.146.0' }];
  card.render({ status: 'preparing', items, detail: 'Downloading code-server 4.146.0… 70 / 236 MB', progress: 70 / 236 });
  let bar = element.querySelector('.update-progress');
  assert.equal(bar.className, 'update-progress determinate');
  assert.equal(bar.getAttribute('aria-valuenow'), '30');
  assert.equal(bar.getAttribute('aria-valuemax'), '100');
  assert.equal(bar.style.values['--done'], '30%');
  assert.equal(bar.style.values['--phase'], undefined);

  // Out of range, it stays within the bar.
  card.render({ status: 'applying', items, detail: '', progress: 1.2 });
  assert.equal(element.querySelector('.update-progress').style.values['--done'], '100%');

  for (const progress of [null, undefined, Number.NaN]) {
    card.render({ status: 'preparing', items, detail: 'Preparing code-server 4.146.0…', progress });
    bar = element.querySelector('.update-progress');
    assert.equal(bar.className, 'update-progress');
    assert.equal(bar.getAttribute('aria-valuenow'), null);
    assert.equal(bar.style.values['--phase'], '-300ms');
  }

  // A state that is not in progress has no bar, whatever it carries.
  card.render({ status: 'waiting', items, busy: ['a'], detail: '', progress: 0.5 });
  assert.equal(element.querySelector('.update-progress'), null);
});

test('Settings offers release choices and the selected extension batch without another dialog', () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const calls = [];
  const host = new Proxy({}, { get: (_target, name) => () => calls.push(name) });
  const options = { element, settings: true, host, dom: { el }, t, listText: (items) => items.join(', ') };
  const app = createAppUpdateCard(options);
  const actions = () => element.querySelectorAll('.update-actions button');
  const labels = () => actions().map((button) => button.textContent);
  app.render({ status: 'available', canApply: true, from: '1', version: '2' });
  assert.deepEqual(labels(), ['Update', 'Release notes', 'Later', 'Skip this version']);
  actions()[2].click();
  app.render({ status: 'ready', version: '2' });
  assert.deepEqual(labels(), ['Restart now', 'Install on quit', 'Release notes']);
  actions()[1].click();
  app.render({ status: 'ready', version: '2', deferred: true });
  assert.deepEqual(labels(), ['Restart now', 'Release notes']);
  const card = createUpdateCard(options);
  card.render({ status: 'available', items: [{ name: 'code-server', from: '1', to: '2' }] });
  assert.deepEqual(labels(), ['Apply updates', 'Later']);
  actions()[0].click();
  card.render({ status: 'waiting', busy: ['dirty'] });
  actions()[0].click();
  assert.deepEqual(calls, ['dismissAppUpdate', 'installOnQuit', 'startUpdate', 'cancelUpdate']);
});

test('Restart now checks the tabs once from either card and restores its label', async () => {
  const { createSelfUpdate } = require('../src/self-update/self-update');
  const checks = [];
  const self = createSelfUpdate({
    currentVersion: '0.5.2', appPath: '/app', find: async () => ({ version: '0.6.0', notesUrl: '' }),
    stage: async () => ({ staged: '/s', container: '/c' }), swap: () => {},
    risks: () => new Promise((resolve) => checks.push(resolve)), quit: () => {},
    skipped: () => '', skip: () => {}, lastResult: () => null, changed: () => {}, log: () => {}, sleep: async () => {},
  });
  await self.check();
  await self.start();
  const cards = [false, true].map((settings) => {
    const { document, el } = dom();
    const element = document.createElement('section');
    const card = createAppUpdateCard({ element, settings, host: { restartAppUpdate: () => self.restart() }, dom: { el }, t, listText: String });
    card.render(self.state);
    return element.querySelector('.update-actions button');
  });
  const [sidebar, settings] = cards;
  sidebar.click();
  sidebar.click();
  settings.click();
  assert.equal(checks.length, 1);
  for (const button of cards) {
    assert.equal(button.textContent, 'Checking tabs…');
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.equal(button.getAttribute('aria-disabled'), 'true');
    assert.equal(button.disabled, undefined);
  }
  checks[0]({ busy: [], unobserved: [] });
  await settle();
  for (const button of cards) {
    assert.equal(button.textContent, 'Restart now');
    assert.equal(button.getAttribute('aria-busy'), null);
  }
});

test('Settings disables Apply updates while another extension action runs, across a redraw', () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const calls = [];
  const card = createUpdateCard({ element, settings: true, host: { startUpdate: () => calls.push('start'), dismissUpdate: () => calls.push('later') }, dom: { el }, t, listText: String });
  const update = { status: 'available', items: [{ name: 'code-server', from: '1', to: '2' }] };
  card.render(update);
  const apply = () => element.querySelector('.update-actions button');
  card.block(true);
  assert.equal(apply().disabled, true);
  card.render(update);
  assert.equal(apply().disabled, true);
  // Later stays available: it does not wait for the check.
  element.querySelectorAll('.update-actions button')[1].click();
  card.block(false);
  assert.equal(apply().disabled, false);
  apply().click();
  assert.deepEqual(calls, ['later', 'start']);
});

test('returning to stable warns about data and confirms the displayed version', () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const calls = [];
  const host = { startAppUpdate: (version) => calls.push(version) };
  const card = createAppUpdateCard({ element, host, dom: { el }, t, listText: String });
  card.render({ status: 'available', version: '0.6.0', from: '0.7.0-preview.1', returnToStable: true, canApply: true });
  assert.match(element.textContent, /Back up your data/);
  const buttons = element.querySelectorAll('.update-actions button');
  assert.deepEqual(buttons.map((button) => button.textContent), ['Install stable v0.6.0', 'Release notes', 'Cancel']);
  buttons[0].click();
  assert.deepEqual(calls, ['0.6.0']);
});

test('the Worktabs update card offers what each state allows', () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const calls = [];
  const host = new Proxy({}, { get: (_target, name) => () => calls.push(name) });
  const card = createAppUpdateCard({ element, host, dom: { el }, t, listText: (items) => items.join(', '), clock: () => 1500 });
  const labels = () => element.querySelectorAll('.update-actions button').map((button) => button.textContent);
  const base = { version: '0.6.0', from: '0.5.2', notesUrl: 'https://example.test' };
  card.render(null);
  assert.equal(element.hidden, true);
  card.render({ status: 'none' });
  assert.equal(element.hidden, true);

  card.render({ status: 'available', ...base, canApply: true, detail: '' });
  assert.equal(element.hidden, false);
  assert.equal(element.className, 'update available');
  assert.match(element.textContent, /Worktabs 0\.6\.0 is available.*Worktabs.*0\.5\.2 → 0\.6\.0/);
  assert.deepEqual(labels(), ['Update', 'Release notes', 'Skip this version']);
  assertCardButtons(element, ['close', 'text-button primary', 'text-button', 'text-button']);
  for (const button of element.querySelectorAll('button')) button.click();
  assert.deepEqual(calls, ['dismissAppUpdate', 'startAppUpdate', 'openAppReleaseNotes', 'skipAppUpdate']);

  card.render({ status: 'available', ...base, canApply: false, detail: 'Worktabs is at the root of a drive.' });
  assert.deepEqual(labels(), ['Release page', 'Skip this version']);
  assert.equal(element.querySelector('.update-detail').textContent, 'Worktabs is at the root of a drive.\nDownload it from the release page.');

  card.render({ status: 'downloading', ...base, detail: '' });
  assert.equal(element.className, 'update preparing');
  assert.equal(element.querySelector('.update-progress').style.values['--phase'], '-100ms');
  card.render({ status: 'downloading', ...base, detail: '5 / 100 MB', progress: 0.05 });
  assert.equal(element.querySelector('.update-progress').style.values['--done'], '5%');
  assert.equal(element.querySelector('.update-progress').getAttribute('aria-valuenow'), '5');
  assert.deepEqual(labels(), []);

  card.render({ status: 'ready', ...base });
  assert.match(element.textContent, /installs when Worktabs quits/);
  assert.deepEqual(labels(), ['Restart now', 'Release notes']);
  assert.equal(element.querySelector('.close'), null);

  card.render({ status: 'waiting', ...base, busy: ['a', 'b'], detail: 'Wait.' });
  assert.equal(element.querySelector('.update-detail').textContent, 'Waiting for: a, b\nWait.');
  assert.deepEqual(labels(), ['Cancel the restart']);

  card.render({ status: 'failed', ...base, canApply: true, detail: 'HTTP 404' });
  assert.deepEqual(labels(), ['Try again', 'Release page']);
  card.render({ status: 'done', version: '0.6.0', from: '', notesUrl: '' });
  assert.match(element.textContent, /Updated to Worktabs 0\.6\.0/);
  assert.equal(element.querySelector('.update-items'), null);
});

test('the page theme puts a theme\'s colors on the root, and follows the system without one', () => {
  const { document } = dom();
  let change;
  const media = { matches: true, addEventListener: (_type, fn) => { change = fn; } };
  const applyTheme = createPageTheme({ document, window: { matchMedia: () => media } });
  const root = document.documentElement;
  assert.equal(root.dataset.scheme, 'dark');
  applyTheme({ scheme: 'light', contrast: true, vars: { '--bg': '#fff' } });
  assert.equal(root.dataset.scheme, 'light');
  assert.equal(root.style.values['--bg'], '#fff');
  assert.notEqual(root.getAttribute('data-contrast'), null);
  // A change of the system's scheme matters only without a theme of VS Code's.
  media.matches = false;
  change();
  assert.equal(root.dataset.scheme, 'light');
  applyTheme(null);
  assert.equal(root.dataset.scheme, 'light');
  media.matches = true;
  change();
  assert.equal(root.dataset.scheme, 'dark');
});

test('dragging the edge resizes within the limits, and a double click resets', async () => {
  const { document } = dom();
  const edge = document.createElement('div');
  const calls = [];
  const host = {
    startResize: async () => { calls.push(['start']); return { min: 200, max: 400 }; },
    resize: (width) => calls.push(['resize', width]),
    endResize: async (width) => { calls.push(['end', width]); return width ?? 260; },
    resetWidth: async () => { calls.push(['reset']); return 260; },
  };
  const window = fakeWindow();
  attachSidebarResize({ edge, host, window, document });
  edge.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 258, pointerId: 1 });
  assert.equal(document.body.style.width, '260px');
  assert.ok(document.documentElement.classList.contains('resizing'));
  await settle();
  window.emit('pointermove', { clientX: 500, buttons: 1 });
  window.emit('pointermove', { clientX: 100, buttons: 1 });
  window.emit('pointermove', { clientX: 298, buttons: 1 });
  window.emit('pointerup');
  await settle();
  assert.deepEqual(calls, [['start'], ['resize', 400], ['resize', 200], ['resize', 300], ['end', 300]]);
  assert.equal(document.body.style.width, '');
  assert.ok(!document.documentElement.classList.contains('resizing'));
  edge.dispatchEvent({ type: 'dblclick' });
  await settle();
  assert.deepEqual(calls.at(-1), ['reset']);
});

test('the GitHub bar shows the repository\'s pages and its approved pull requests, and closes', () => {
  const { document, el, icon } = dom();
  const reposEl = document.createElement('div');
  reposEl.setAttribute('id', 'repos');
  document.body.append(reposEl);
  const row = el('div', 'row');
  const mark = el('span', 'gh-mark');
  mark.dataset.key = 'repo';
  mark.append(icon('github'));
  row.append(mark);
  reposEl.append(row);
  const barEl = document.createElement('div');
  barEl.hidden = true;
  document.body.append(barEl);
  const group = { key: 'repo', path: '/repo' };
  const state = { github: new Map([['repo', { slug: 'o/repo', url: 'https://github.com/o/repo' }]]) };
  const calls = [];
  const host = { openGithub: (...args) => calls.push(['github', ...args]), openPull: (...args) => calls.push(['pull', ...args]) };
  // Shows and hides at once, in place of hover.js's delays.
  let shown = null;
  const hoverIntent = ({ show, hide }) => ({
    get shown() { return shown; },
    enter: (key) => { shown = key; show(key); },
    enterBar: () => {},
    leave: () => {},
    close: () => { if (shown !== null) { shown = null; hide(); } },
  });
  const loads = [];
  const window = fakeWindow();
  const bar = createGithubBar({
    barEl, reposEl, state, host, dom: { el, icon }, t,
    buttons: [{ page: 'repo', icon: 'repo', title: 'Repository' }, { page: 'pulls', icon: 'pulls', title: 'Pull requests' }],
    groups: () => [group], load: (g) => loads.push(g.key), approvedOf: () => [{ number: 7, title: 'Fix' }], hoverIntent, document, window,
  });
  reposEl.dispatchEvent({ type: 'pointerover', target: mark.firstElementChild });
  assert.deepEqual(loads, ['repo']);
  assert.equal(barEl.hidden, false);
  assert.equal(barEl.getAttribute('aria-label'), 'GitHub（o/repo）');
  assert.ok(mark.classList.contains('open'));
  const buttons = barEl.querySelectorAll('button');
  assert.deepEqual(buttons.map((button) => button.getAttribute('aria-label')), ['Repository', 'Pull requests', 'PR #7 approved']);
  buttons[2].click();
  assert.deepEqual(calls, [['pull', '/repo', 7]]);
  assert.equal(barEl.hidden, true);
  assert.ok(!mark.classList.contains('open'));

  reposEl.dispatchEvent({ type: 'pointerleave' });
  reposEl.dispatchEvent({ type: 'pointerover', target: mark });
  assert.equal(barEl.hidden, false);
  window.emit('keydown', { key: 'Escape' });
  assert.equal(barEl.hidden, true);
  // A repository found not to be on GitHub after all takes the bar away as the page redraws.
  reposEl.dispatchEvent({ type: 'pointerleave' });
  reposEl.dispatchEvent({ type: 'pointerover', target: mark });
  state.github.set('repo', null);
  bar.place();
  assert.equal(barEl.hidden, true);
});

test('icons are 16px line drawings, logos fill a 24px box, and every icon the page asks for exists', () => {
  const document = new Document();
  const { icon, logo, agentIcon } = createIcons({ document });
  const pulls = icon('pulls');
  assert.equal(pulls.getAttribute('class'), 'icon');
  assert.equal(pulls.getAttribute('viewBox'), '0 0 16 16');
  assert.equal(pulls.getAttribute('aria-hidden'), 'true');
  assert.deepEqual(pulls.children.map((part) => part.localName), ['circle', 'circle', 'circle', 'path']);
  assert.equal(pulls.children[0].getAttribute('r'), '1.5');
  assert.equal(icon('issues').children[1].getAttribute('class'), 'fill');

  const github = logo('github');
  assert.equal(github.getAttribute('viewBox'), '0 0 24 24');
  assert.equal(github.firstElementChild.getAttribute('d'), LOGOS.github);
  assert.deepEqual([...agentIcon('codex').classList], ['icon', 'agent-icon', 'codex']);
  // Another agent never takes Claude's mark.
  assert.deepEqual([...agentIcon('other').classList], ['icon', 'agent-icon', 'other']);

  const dir = path.join(__dirname, '..', 'src', 'sidebar');
  const source = fs.readdirSync(dir).filter((file) => file.endsWith('.js')).map((file) => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
  // icon('name'), rowButton('name', ...), and tables of { icon: 'name' } or { logo: 'name' }.
  const asked = [...source.matchAll(/\b(?:icon|logo|rowButton)(?:\(|: )'(\w+)'/g)].map((match) => match[1]);
  assert.ok(asked.length > 20);
  for (const name of new Set(asked)) assert.ok(ICONS[name] || LOGOS[name], `no icon "${name}"`);
});

test('the section of the repositories not cloned lists them under their owners, and clones from a row', () => {
  const document = pageDocument('sidebar');
  const { el, icon } = dom();
  const logo = (name) => el('span', `logo ${name}`);
  const rowButton = (name, title, onClick) => {
    const button = el('button', `gh ${name}`);
    button.title = title;
    button.addEventListener('click', onClick);
    return button;
  };
  const me = { key: 'github.com/me', owner: 'me', host: 'github.com', type: 'user' };
  const org = { key: 'ghe.example/org', owner: 'org', host: 'ghe.example', type: 'org' };
  const tool = { key: 'tool', name: 'tool', url: 'https://github.com/me/tool', description: 'A tool', visibility: 'private', fork: true, pushedAt: new Date(2026, 9, 15).getTime() };
  const site = { key: 'site', name: 'site', url: 'https://ghe.example/org/site', visibility: 'public' };
  const state = { uncloned: [me, org], cloning: new Set(['site']), folded: new Set(), filter: '' };
  let shown = [{ group: me, repos: [tool], expanded: true }, { group: org, repos: [site], expanded: true }];
  const calls = [];
  const host = new Proxy({}, { get: (_target, name) => (...args) => calls.push([name, ...args]) });
  // The owner rows are those of the other sections (rows.js).
  const { renderOwner } = createSidebarRows({ state, host, dom: { el, icon, logo, rowButton }, select: {}, actions: {}, text: { LABELS: {} }, t });
  const section = createUnclonedSection({
    state, host, document, dom: { el, logo, rowButton, ownerRow: renderOwner },
    select: { shownOwners: () => shown, visibilityMark: ({ label }) => el('span', 'visibility', label) },
    actions: { toggleOwner: (group) => calls.push(['toggle', group.key]) },
    visibilities: { public: { label: 'Public' }, private: { icon: 'lock', label: 'Private' } }, t,
  });
  section.render();
  assert.equal(document.getElementById('uncloned-toggle').getAttribute('aria-expanded'), 'true');
  const tree = document.getElementById('uncloned-tree');
  const rows = tree.children;
  assert.deepEqual(rows.map((row) => row.className), ['row repo owner', 'row uncloned', 'row repo owner', 'row uncloned removing']);
  assert.equal(document.getElementById('uncloned-count').textContent, '2');
  assert.equal(document.getElementById('uncloned-section').hidden, false);
  assert.equal(rows[0].title, 'me (your account)\ngithub.com\nRepositories not cloned: 1');
  assert.equal(rows[2].querySelector('.detail').textContent, 'ghe.example');
  assert.match(rows[2].title, /^org \(organization\)/);
  assert.equal(rows[1].title, 'https://github.com/me/tool\nA tool\nFork\nGitHub: Private\nLast push: 2026/10/15');
  assert.equal(rows[1].querySelector('.visibility').textContent, 'Private');
  // A public one says so only in its title, and one being cloned has no button.
  assert.equal(rows[3].querySelector('.visibility'), null);
  assert.equal(rows[3].querySelector('.state').textContent, 'Cloning…');
  assert.equal(rows[3].querySelector('button'), null);

  rows[1].querySelector('button').click();
  rows[0].click();
  rows[1].dispatchEvent({ type: 'contextmenu' });
  rows[2].dispatchEvent({ type: 'contextmenu' });
  assert.deepEqual(calls, [['cloneRepo', tool.url], ['toggle', me.key], ['showUnclonedMenu', tool.url], ['showOwnerMenu', org.key]]);

  // Folded, it keeps its count; filtering opens it up.
  state.folded.add('uncloned');
  section.render();
  assert.equal(tree.children.length, 0);
  assert.equal(document.getElementById('uncloned-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(document.getElementById('uncloned-count').textContent, '2');
  state.filter = 'nothing';
  shown = [];
  section.render();
  assert.equal(document.getElementById('uncloned-section').hidden, true);
  state.filter = '';
  state.uncloned = [];
  section.render();
  assert.equal(document.getElementById('uncloned-section').hidden, true);
});

test('the new distribution card asks about one at a time and says how many more wait', () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const calls = [];
  const host = { answerDistro: (...args) => calls.push(['answer', ...args]), putOffDistros: () => calls.push(['later']) };
  const card = createDistroCard({ element, host, dom: { el }, t });
  card.render([]);
  assert.equal(element.hidden, true);
  card.render(['Debian', 'Ubuntu-22.04', 'Kali']);
  assert.equal(element.hidden, false);
  assert.equal(element.querySelector('.update-title').textContent, 'New WSL distribution');
  assert.equal(element.querySelector('.distro-items .name').textContent, 'Debian');
  assert.equal(element.querySelector('.distro-items .detail').textContent, '2 more');
  const buttons = element.querySelectorAll('.update-actions button');
  assert.deepEqual(buttons.map((button) => button.textContent), ['Scan', "Don't scan"]);
  assertCardButtons(element, ['close', 'text-button primary', 'text-button']);
  buttons[0].click();
  buttons[1].click();
  element.querySelector('.close').click();
  assert.deepEqual(calls, [['answer', 'Debian', true], ['answer', 'Debian', false], ['later']]);
  // The last one: nothing more waits.
  card.render(['Kali']);
  assert.equal(element.querySelector('.distro-items .detail'), null);
  card.render(null);
  assert.equal(element.hidden, true);
  assert.equal(element.children.length, 0);
});

test('the card of failed extension installs lists each with where it failed, links to Settings, and closes', async () => {
  const { document, el } = dom();
  const element = document.createElement('section');
  const calls = [];
  const host = { showExtensions: async () => calls.push('extensions'), dismissInstallFailures: () => calls.push('dismiss') };
  const card = createInstallFailuresCard({ element, host, dom: { el }, t });
  card.render([]);
  assert.equal(element.hidden, true);
  card.render([{ id: 'golang.go', target: 'win32-x64', local: true }, { id: 'rust-lang.rust-analyzer', target: 'linux-x64', local: false, distros: ['Ubuntu', 'Debian'] }]);
  assert.equal(element.hidden, false);
  assert.equal(element.className, 'update failed');
  assert.equal(element.querySelector('.update-title').textContent, 'Could not install extensions');
  const rows = element.querySelectorAll('.update-items li');
  assert.deepEqual(rows.map((row) => [row.querySelector('.name').textContent, row.querySelector('.detail').textContent, row.querySelector('.detail').title]),
    [['golang.go', 'This computer', 'This computer (win32-x64)'], ['rust-lang.rust-analyzer', 'WSL', 'WSL (linux-x64): Ubuntu, Debian']]);
  const [extensions] = element.querySelectorAll('.update-actions button');
  assert.equal(extensions.textContent, 'Extensions and updates');
  extensions.click();
  await settle();
  element.querySelector('.close').click();
  assert.deepEqual(calls, ['extensions', 'dismiss']);
  // None left, or closed until the next failure (failedInstalls is then empty): it goes.
  card.render([]);
  assert.equal(element.hidden, true);
  assert.equal(element.children.length, 0);
});
