// The Harness report's page (harness-view.js) with data as the main process sends it: which
// agents it lists, and whose parts it shows for each choice of its Agent filter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { harnessViewData } = require('../src/harness/harness-view-data');
const harnessModel = require('../src/harness-view/model');
const { AGENT_NAMES } = require('../src/agents/agent-names');
const { t } = require('../src/i18n');
const { tempDir } = require('./support');
const { overlappingActivity } = require('./support/harness-activity');

const ROOT = path.join(__dirname, '../src/harness-view');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

class Option {
  constructor(text, value) {
    this.text = text;
    this.value = value;
  }
}

// Only what the page's script asks of an element. A select keeps its options as `children`.
function element() {
  const listeners = {};
  return {
    hidden: false, innerHTML: '', textContent: '', title: '', value: '', children: [], scrollTop: 0, clientWidth: 0, selectedOptions: [],
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type, fn) { listeners[type] = fn; },
    change() { listeners.change(); },
    get options() { return this.children; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; this.innerHTML = ''; },
    querySelectorAll: () => [], removeAttribute() {}, scrollIntoView() {},
  };
}

// The options index.html itself gives a select, which the script may add to.
function staticOptions(id) {
  const [, body] = new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`).exec(read('index.html'));
  return [...body.matchAll(/<option value="([^"]*)"(?: data-i18n="([^"]*)")?[^>]*>([^<]*)<\/option>/g)]
    .map(([, value, label, text]) => new Option(label ? t(label) : text, value));
}

async function report(data) {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const provider = get('provider');
  provider.append(...staticOptions('provider'));
  provider.value = 'all';
  get('period').value = '30';
  let show;
  const context = vm.createContext({
    window: { host: { get: async () => data, onShow: (fn) => { show = fn; }, open() {} } },
    document: { getElementById: get, querySelectorAll: () => [], activeElement: null },
    t, pageLanguage: 'en', AGENT_NAMES, harnessModel, Option, attachHeader() {}, Intl, ResizeObserver: class { observe() {} },
  });
  vm.runInContext(read('instruction-map.js'), context);
  vm.runInContext(read('harness-view.js'), context);
  await show();
  await new Promise((resolve) => setImmediate(resolve));
  return {
    $: get,
    provider,
    // Reads the report again, as opening it or Read again does.
    async reload() {
      await show();
      await new Promise((resolve) => setImmediate(resolve));
    },
    choose(value) {
      provider.value = value;
      provider.change();
    },
  };
}

test('the Agent filter lists Claude Code and Codex, and each choice shows only the parts of its agents', async (ctx) => {
  const dir = tempDir(ctx);
  const { record, now, excludedDays } = overlappingActivity();
  record.days['2026-12-13'].hooks = { 'Stop\tchecks.js': { runs: 2, ms: 30, results: { hook_success: 2 } } };
  record.days['2026-12-13'].denials = { Bash: 2 };
  record.days['2026-12-13'].permissions = { Bash: 3 };
  record.codexDays['2026-12-13'].permissions = { commandExecution: 5 };
  record.codexDays['2026-12-13'].tokens = 1000;
  record.rebuilt = { until: new Date(2026, 11, 8).toISOString() };
  record.days['2026-12-07'] = { turns: 9 };
  const runGit = async (folder, args) => (args.includes('--format=%h %ct') ? `abc1234 ${Math.floor(new Date(2026, 11, 11, 12).getTime() / 1000)}\n` : '');
  const data = { ...await harnessViewData({ repo: dir, record, home: path.join(dir, 'home'), runGit }), repos: [], files: [], folder: dir, now };
  assert.deepEqual(data.excludedDays, excludedDays);
  const page = await report(data);
  const { $ } = page;
  const options = () => page.provider.children.map((option) => [option.value, option.text]);
  assert.deepEqual(options(), [['all', 'All agents'], ['claude', 'Claude Code'], ['codex', 'Codex']]);

  const shown = () => ({
    claude: [!$('claude-report').hidden, !$('costs').hidden],
    codex: [!$('agent-detail').hidden, !$('codex-tokens').hidden],
    columns: [...$('coverage').innerHTML.split('</thead>')[0].matchAll(/<th>([^<]*)<\/th>/g)].map((match) => match[1]),
    notes: ['Claude Code counts tool starts.', 'Codex counts completed tool items.'].filter((note) => $('coverage').innerHTML.includes(note)),
    hooks: $('change-results').innerHTML.includes('Claude hooks · '),
    denials: $('approval-title').textContent,
  });
  $('change').value = '2026-12-11';
  const everything = {
    claude: [true, true], codex: [true, true], columns: ['Recorded activity', 'Claude Code', 'Codex'],
    notes: ['Claude Code counts tool starts.', 'Codex counts completed tool items.'], hooks: true,
    denials: 'Approval requests 8 · denials 2 · questions 0',
  };
  page.choose('all');
  assert.deepEqual(shown(), everything);
  assert.match($('approval-body').innerHTML, /Claude Code · Bash<\/td><td data-label="Requests">3<\/td><td data-label="Claude denials">2</);
  assert.match($('approval-body').innerHTML, /Codex · commandExecution<\/td><td data-label="Requests">5<\/td><td data-label="Claude denials">—</);
  assert.match($('recording-body').innerHTML, /Excluded Claude Code dates/);

  page.choose('claude');
  assert.deepEqual(shown(), {
    claude: [true, true], codex: [false, false], columns: ['Recorded activity', 'Claude Code'],
    notes: ['Claude Code counts tool starts.'], hooks: true, denials: 'Approval requests 3 · denials 2 · questions 0',
  });
  assert.equal($('token-body').innerHTML, '');
  assert.match($('agent-detail').innerHTML, /recorded days 0 · reported tokens —/);

  page.choose('codex');
  assert.deepEqual(shown(), {
    claude: [false, false], codex: [true, true], columns: ['Recorded activity', 'Codex'],
    notes: ['Codex counts completed tool items.'], hooks: false, denials: 'Approval requests 5 · denials — · questions 0',
  });
  assert.match($('agent-detail').innerHTML, /recorded days 2 · reported tokens 1,000/);
  assert.match($('cost-title').textContent, /Recorded time —/);

  // The choice survives reading the report again, and the filter is not filled twice.
  const chosen = shown();
  await page.reload();
  assert.equal(page.provider.value, 'codex');
  assert.deepEqual(shown(), chosen);
  assert.deepEqual(options(), [['all', 'All agents'], ['claude', 'Claude Code'], ['codex', 'Codex']]);
});

test('another agent the data names is listed under its own name, and nothing of it counts as Claude Code or Codex', async (ctx) => {
  const dir = tempDir(ctx);
  const { record, now } = overlappingActivity();
  record.counting.sample = record.counting.turns;
  record.days['2026-12-13'].permissions = { Bash: 3 };
  record.sampleDays = { '2026-12-13': { turns: 6, tools: { run: 2 }, permissions: { run: 4 }, denials: { run: 9 } } };
  const sent = { ...await harnessViewData({ repo: dir, record, home: path.join(dir, 'home'), runGit: async () => '' }), repos: [], files: [], folder: dir, now };
  // The model and the page's script both read the names the page loads (agent-names.js).
  AGENT_NAMES.sample = { label: 'Sample Agent', short: 'Sample' };
  ctx.after(() => delete AGENT_NAMES.sample);
  const page = await report({ ...sent, agents: [...sent.agents, { id: 'sample', daysKey: 'sampleDays', counters: ['sample'] }] });
  const { $ } = page;
  assert.deepEqual(page.provider.children.map((option) => option.value), ['all', 'claude', 'codex', 'sample']);
  const columns = () => [...$('coverage').innerHTML.split('</thead>')[0].matchAll(/<th>([^<]*)<\/th>/g)].map((match) => match[1]);
  assert.deepEqual(columns(), ['Recorded activity', 'Claude Code', 'Codex', 'Sample Agent']);
  assert.equal($('approval-title').textContent, 'Approval requests 7 · denials 0 · questions 0');

  page.choose('sample');
  assert.deepEqual(columns(), ['Recorded activity', 'Sample Agent']);
  assert.equal($('approval-title').textContent, 'Approval requests 4 · denials — · questions 0');
  assert.match($('approval-body').innerHTML, /Sample Agent · run<\/td><td data-label="Requests">4<\/td><td data-label="Claude denials">—</);
  // What explains one agent's own records is not shown for it.
  assert.deepEqual(['claude-report', 'costs', 'agent-detail', 'codex-tokens'].map((id) => $(id).hidden), [true, true, true, true]);

  page.choose('claude');
  assert.equal($('approval-title').textContent, 'Approval requests 3 · denials 0 · questions 0');
});
