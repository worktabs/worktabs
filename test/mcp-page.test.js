// Settings → Local MCP as its page draws it, from what the app's side answers: a card for each
// agent, in order, with its words, and the setup help for other clients.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { tempDir } = require('./support');
const { pageDocument } = require('./support/sidebar-dom');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { discovery } = require('../src/mcp/discovery');
const { LocalMcpSettings } = require('../src/mcp/settings');
const { AgentTokens } = require('../src/mcp/agent-tokens');

const src = path.join(__dirname, '..', 'src');
const SCRIPTS = ['i18n/translate.js', 'agents/agent-names.js', 'button-feedback.js', 'text-element.js', 'dialog/elements.js', 'dialog/mcp-setup.js', 'dialog/local-mcp.js'];
const ENDPOINT = 'http://127.0.0.1:48741/mcp';

/** The page over `settings`, as index.html loads it. */
function page(settings, targets = []) {
  const document = pageDocument('dialog');
  const root = document.getElementById('settings-mcp');
  // As a browser does with the focus of an element that leaves the page.
  const { replaceChildren } = root;
  root.replaceChildren = (...nodes) => {
    if (root.contains(document.activeElement)) document.body.focus();
    replaceChildren.call(root, ...nodes);
  };
  // What main.js answers (localMcpState).
  const state = () => {
    const status = settings.status();
    return structuredClone({ ...status, agentWords: settings.agentWords(status), targets });
  };
  // Replies come one after the other, each only when `turn` lets it.
  let turn = async () => {};
  const issued = action => async (...args) => {
    await turn();
    return { ...action(...args), state: state() };
  };
  const context = vm.createContext({
    document, setTimeout: (action, ms) => { if (!ms) setImmediate(action); return 0; }, clearTimeout: () => {},
    window: { host: { mcp: { state: async () => state(), add: issued((...args) => settings.addClient(...args)),
      agent: issued((...args) => settings.setAgent(...args)), update: issued((...args) => settings.updateClient(...args)) } } },
  });
  for (const script of SCRIPTS) {
    const file = path.join(src, script);
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    if (script === 'i18n/translate.js') vm.runInContext('var t = translator({})', context);
  }
  const all = selector => root.querySelectorAll(selector);
  const click = async (text) => {
    const button = all('button').find(each => each.textContent === text);
    assert.ok(button, `a button ${text}`);
    button.click();
    await new Promise(setImmediate);
  };
  const cards = () => all('.mcp-agent').map(card => ({
    label: card.querySelector('.agent-name').textContent,
    access: card.querySelector('select').getAttribute('aria-label'),
    facts: card.querySelector('.facts').children.map(fact => fact.textContent),
  }));
  return { show: () => context.showLocalMcp(), reset: () => context.resetLocalMcp(), document, all, click, cards, hold: (wait) => { turn = wait; } };
}

function setup(t, procs = () => []) {
  const file = path.join(tempDir(t), 'local-mcp.json');
  const tokens = new AgentTokens();
  const settings = new LocalMcpSettings({ file, tabs: new Map(), discover: discovery(new Map(), new ConversationStore()),
    listener: () => ({ port: 48741, state: 'listening', code: null }), tokens, agentProcs: procs });
  return { settings, tokens };
}

const scope = 'Scope: All repositories and folders · Choose exclusions…';

test('each agent has its card, Claude Code first, that says what turning it on does', async (t) => {
  const { settings } = setup(t);
  settings.setEnabled(true);
  const shown = page(settings);
  await shown.show();
  assert.deepEqual(shown.cards(), [
    { label: 'Allow Claude Code to use Worktabs tools', access: 'Access for Claude Code',
      facts: ['When on, Worktabs gives each Claude Code it starts its own token and connects it. Nothing to copy or edit.'] },
    { label: 'Allow Codex to use Worktabs tools', access: 'Access for Codex',
      facts: ['When on, Worktabs gives each Codex it starts its own token and connects it. Nothing to copy or edit.'] },
  ]);
});

test('a card says how that agent\'s sessions get access', async (t) => {
  let procs = [];
  const { settings, tokens } = setup(t, () => procs);
  settings.setEnabled(true);
  settings.setAgent('claude', { enabled: true });
  settings.setAgent('codex', { enabled: true, preset: 'send' });
  const facts = async () => {
    const shown = page(settings);
    await shown.show();
    return shown.cards().map(card => card.facts.slice(1));
  };
  assert.deepEqual(await facts(), [
    [scope, '0 connected · Conversations you start from now on connect.'],
    [scope, '0 connected · Codex connects when it starts in a tab.'],
  ]);
  procs = [{ agent: 'claude', tabId: 'a', procId: '1' }, { agent: 'codex', tabId: 'a', procId: '2' }, { agent: 'codex', tabId: 'b', procId: '3' }];
  tokens.issue('codex', 'a', '2');
  assert.deepEqual(await facts(), [
    [scope, '0 connected · 1 started before this was turned on. Start a new conversation to connect it.'],
    [scope, '1 connected · 1 started before this was turned on. Restart its tab to connect it.'],
  ]);
});

test('setup help for another client gives each agent\'s own settings, and a generic form', async (t) => {
  const { settings } = setup(t);
  settings.setEnabled(true);
  const shown = page(settings);
  await shown.show();
  await shown.click('+ Add client');
  shown.all('.mcp-grid input')[0].value = 'Helper';
  await shown.click('Add and show token');
  const [token] = shown.all('.mcp-token .mcp-code').map(node => node.textContent);
  assert.match(token, /^[0-9a-f]{64}$/);
  const help = () => [shown.all('.mcp-steps-head .hint')[0].textContent, shown.all('pre')[0].textContent];
  assert.deepEqual(shown.all('.mcp-seg button').map(button => button.textContent), ['Claude Code', 'Codex', 'Antigravity', 'Other']);
  assert.deepEqual(help(), ['Add an HTTP (Streamable HTTP) MCP server:', `URL: ${ENDPOINT}\nAuthorization: Bearer ${token}`]);
  await shown.click('Claude Code');
  assert.deepEqual(help(), ['Add to "mcpServers" in ~/.claude.json:',
    JSON.stringify({ worktabs: { type: 'http', url: ENDPOINT, headers: { Authorization: `Bearer ${token}` } } }, null, 2)]);
  await shown.click('Codex');
  assert.deepEqual(help(), ['Add to ~/.codex/config.toml:',
    `[mcp_servers.worktabs]\nurl = "${ENDPOINT}"\nhttp_headers = { Authorization = "Bearer ${token}" }`]);
  await shown.click('Antigravity');
  assert.deepEqual(help(), ['Add to "mcpServers" in ~/.gemini/config/mcp_config.json. This grants access across Antigravity projects.',
    JSON.stringify({ worktabs: { serverUrl: ENDPOINT, headers: { Authorization: 'Bearer ' + token } } }, null, 2)]);
});

test('read access is independent for each agent and client, including before first use', async t => {
  const { settings } = setup(t);
  settings.setEnabled(true);
  const shown = page(settings);
  await shown.show();
  const change = async (select, value) => {
    select.value = value;
    select.dispatchEvent({ type: 'change' });
    await new Promise(setImmediate);
  };
  const [claude] = shown.all('.mcp-agent .mcp-grid select');
  assert.equal(claude.value, 'overview');
  await change(claude, 'status');
  assert.equal(settings.status().agents.claude.read, 'status');
  assert.equal(settings.status().agents.claude.enabled, false);
  assert.equal(settings.status().agents.codex.read, 'overview');
  await shown.click('+ Add client');
  const [preset, read] = shown.all('.mcp-card select');
  assert.equal(preset.value, 'view');
  assert.equal(read.value, 'overview');
  await change(read, 'recent');
  shown.all('.mcp-card input')[0].value = 'Stand-up';
  await shown.click('Add and show token');
  assert.equal(settings.status().clients[0].read, 'recent');
  await shown.click('Edit');
  await change(shown.all('.mcp-card select')[1], 'status');
  assert.equal(settings.status().clients[0].read, 'status');
  assert.equal(settings.status().clients[0].preset, 'view');
});

test('a box in the exclusion list stands for every spelling of its path, and quick changes add up', async t => {
  const { settings } = setup(t);
  settings.setEnabled(true);
  const [app, alias, notes, plans] = ['app', 'alias', 'notes', 'plans'].map(name => path.resolve('work', name));
  const target = (folder, paths = [folder]) => ({ path: folder, name: path.basename(folder), kind: 'repository', open: 0, paths });
  settings.setAgent('claude', { enabled: true, exclude: [alias] });
  const shown = page(settings, [target(app, [app, alias]), target(notes), target(plans)]);
  await shown.show();
  await shown.click('Choose exclusions…');
  const boxes = () => shown.all('.mcp-list input');
  const set = (box, checked) => {
    box.checked = checked;
    box.dispatchEvent({ type: 'change' });
  };
  assert.deepEqual(boxes().map(box => box.checked), [true, false, false]);
  const [, second, third] = boxes();
  set(second, true);
  set(third, true);
  await new Promise(setImmediate);
  assert.deepEqual(settings.status().agents.claude.exclude, [alias, notes, plans]);
  set(boxes()[0], false);
  await new Promise(setImmediate);
  assert.deepEqual(settings.status().agents.claude.exclude, [notes, plans]);
});

test('a box checked between two replies keeps the changes still on their way', async t => {
  const { settings } = setup(t);
  settings.setEnabled(true);
  settings.setAgent('claude', { enabled: true });
  const folders = ['a', 'b', 'c'].map(name => path.resolve('work', name));
  const shown = page(settings, folders.map(folder => ({ path: folder, name: path.basename(folder), kind: 'repository', open: 0, paths: [folder] })));
  await shown.show();
  await shown.click('Choose exclusions…');
  const waiting = [];
  shown.hold(() => new Promise(resolve => { waiting.push(resolve); }));
  const check = index => {
    const box = shown.all('.mcp-list input')[index];
    box.checked = true;
    box.dispatchEvent({ type: 'change' });
  };
  const reply = async () => {
    waiting.shift()();
    await new Promise(setImmediate);
  };
  check(0);
  check(1);
  await reply();
  // Drawn again from a state that has none of them.
  await shown.click('Done');
  await shown.click('Choose exclusions…');
  assert.deepEqual(shown.all('.mcp-list input').map(box => box.checked), [true, true, false]);
  check(2);
  await reply();
  await reply();
  assert.deepEqual(settings.status().agents.claude.exclude, folders);
  assert.deepEqual(shown.all('.mcp-list input').map(box => box.checked), [true, true, true]);
  // A change that was not saved does not look saved.
  shown.hold(async () => { throw new Error('EPERM'); });
  const box = shown.all('.mcp-list input')[0];
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  await new Promise(setImmediate);
  assert.deepEqual(shown.all('.mcp-list input').map(item => item.checked), [true, true, true]);
});

/** The form for a new client: what it shows, and a user's changes to it. */
function addForm(shown) {
  const fields = () => {
    const card = shown.all('.mcp-card').find(each => each.textContent.includes('Add and show token'));
    assert.ok(card, 'the form is open');
    const [access, read] = card.querySelectorAll('select');
    return { name: card.querySelector('input'), access, read };
  };
  return {
    fields,
    values: () => Object.fromEntries(Object.entries(fields()).map(([key, field]) => [key, field.value])),
    help: () => shown.all('.mcp-card .hint').slice(0, 2).map(hint => hint.textContent),
    enter: (values) => {
      for (const [key, value] of Object.entries(values)) {
        const field = fields()[key];
        field.value = value;
        for (const type of ['input', 'change']) field.dispatchEvent({ type });
      }
    },
  };
}

const added = settings => settings.status().clients.map(({ name, preset, read }) => ({ name, access: preset, read }));
const DEFAULTS = { name: '', access: 'view', read: 'overview' };

async function openForm(t) {
  const { settings } = setup(t);
  settings.setEnabled(true);
  const shown = page(settings);
  await shown.show();
  await shown.click('+ Add client');
  // The reply to another change on the page, which draws it again.
  const redraw = async () => {
    const [box] = shown.all('.mcp-agent input');
    box.checked = !box.checked;
    box.dispatchEvent({ type: 'change' });
    await new Promise(setImmediate);
    // A focus set from a zero timer would show by now.
    await new Promise(setImmediate);
    assert.equal(settings.status().agents.claude.enabled, box.checked);
  };
  return { settings, shown, form: addForm(shown), redraw };
}

for (const [field, value] of [['name', 'Meeting'], ['access', 'send'], ['read', 'status'], ['read', 'recent']]) {
  test(`a new client's ${field} "${value}" is kept and saved when other changes draw the page again`, async t => {
    const { settings, shown, form, redraw } = await openForm(t);
    form.enter({ [field]: value });
    const [values, help] = [form.values(), form.help()];
    assert.deepEqual(values, { ...DEFAULTS, [field]: value });
    await redraw();
    await redraw();
    assert.deepEqual(form.values(), values);
    assert.deepEqual(form.help(), help);
    const name = values.name || 'Helper';
    form.enter({ name });
    await shown.click('Add and show token');
    assert.deepEqual(added(settings), [{ ...values, name }]);
  });
}

test('a refused add keeps the choices for the corrected one', async t => {
  const { settings, shown, form } = await openForm(t);
  const scrolledTo = [];
  t.mock.method(shown.document.body.constructor.prototype, 'scrollIntoView', function scrollIntoView() { scrolledTo.push(this.textContent); });
  form.enter({ access: 'send', read: 'status' });
  await shown.click('Add and show token');
  assert.deepEqual(added(settings), []);
  assert.equal(shown.all('.error').length, 1);
  assert.deepEqual(form.values(), { name: '', access: 'send', read: 'status' });
  // The error is at the top of the page, which can be out of view.
  assert.deepEqual(scrolledTo, shown.all('.error').map(error => error.textContent));
  form.enter({ name: 'Helper' });
  shown.hold(async () => { throw new Error('EPERM'); });
  await shown.click('Add and show token');
  assert.deepEqual(added(settings), []);
  shown.hold(async () => {});
  await shown.click('Add and show token');
  assert.deepEqual(added(settings), [{ name: 'Helper', access: 'send', read: 'status' }]);
});

test('the form for a new client is away while local MCP is off or its file is damaged, and comes back as it was', async t => {
  const { settings, shown, form } = await openForm(t);
  const chosen = { name: 'Helper', access: 'send', read: 'status' };
  const before = form.help();
  form.enter(chosen);
  const help = form.help();
  assert.ok(help.every((text, i) => text !== before[i]), 'each help text follows its choice');
  const text = fs.readFileSync(settings.file, 'utf8');
  const shows = async (open) => {
    await shown.show();
    assert.equal(shown.all('button').some(button => button.textContent === 'Add and show token'), open);
  };
  settings.setEnabled(false);
  await shows(false);
  settings.setEnabled(true);
  await shows(true);
  fs.writeFileSync(settings.file, '{');
  await shows(false);
  fs.writeFileSync(settings.file, text);
  await shows(true);
  assert.deepEqual(form.values(), chosen);
  assert.deepEqual(form.help(), help);
  await shown.click('Add and show token');
  assert.deepEqual(added(settings), [chosen]);
});

test('the form for a new client starts from the defaults after Cancel, an add and closing Settings', async t => {
  const { settings, shown, form } = await openForm(t);
  const chosen = { name: 'First', access: 'send', read: 'recent' };
  const again = {
    Cancel: () => shown.click('Cancel'),
    add: () => shown.click('Add and show token'),
    close: async () => { shown.reset(); await shown.show(); },
  };
  for (const [how, leave] of Object.entries(again)) {
    form.enter(chosen);
    await leave();
    assert.equal(shown.all('button').some(button => button.textContent === 'Add and show token'), false, how);
    await shown.click('+ Add client');
    assert.deepEqual(form.values(), DEFAULTS, how);
  }
  form.enter({ name: 'Second' });
  await shown.click('Add and show token');
  assert.deepEqual(added(settings), [chosen, { ...DEFAULTS, name: 'Second' }]);
});

/** Holds each change until `reply` lets the one that has waited longest go on. False when none waits. */
function holdReplies(shown) {
  const waiting = [];
  shown.hold(() => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); }));
  return async (error) => {
    if (!waiting.length) return false;
    const { resolve, reject } = waiting.shift();
    if (error) reject(new Error(error));
    else resolve();
    await new Promise(setImmediate);
    return true;
  };
}

test('an add on its way sends what the form showed at the click, once', async t => {
  const { settings, shown, form } = await openForm(t);
  const reply = holdReplies(shown);
  const sent = { name: 'Helper', access: 'send', read: 'status' };
  form.enter(sent);
  const [box] = shown.all('.mcp-agent input');
  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  await shown.click('Add and show token');
  await reply();
  assert.deepEqual(form.values(), sent);
  await shown.click('Add and show token');
  form.enter({ access: 'view', read: 'recent' });
  while (await reply());
  assert.deepEqual(added(settings), [sent]);
  shown.hold(async () => {});
  await shown.click('+ Add client');
  assert.deepEqual(form.values(), DEFAULTS);
});

test('changes made while an add is on its way are kept when it is refused', async t => {
  const { settings, shown, form } = await openForm(t);
  const reply = holdReplies(shown);
  form.enter({ name: 'Helper', access: 'send', read: 'recent' });
  await shown.click('Add and show token');
  form.enter({ name: 'Meeting', read: 'status' });
  await reply('EPERM');
  assert.deepEqual(form.values(), { name: 'Meeting', access: 'send', read: 'status' });
  shown.hold(async () => {});
  await shown.click('Add and show token');
  assert.deepEqual(added(settings), [{ name: 'Meeting', access: 'send', read: 'status' }]);
});

test('an earlier add that succeeds leaves the form opened after it alone', async t => {
  const { settings, shown, form } = await openForm(t);
  const reply = holdReplies(shown);
  form.enter({ name: 'First' });
  await shown.click('Add and show token');
  await shown.click('Cancel');
  await shown.click('+ Add client');
  form.enter({ name: 'Second', read: 'status' });
  await reply();
  assert.deepEqual(form.values(), { name: 'Second', access: 'view', read: 'status' });
  shown.hold(async () => {});
  await shown.click('Add and show token');
  assert.deepEqual(added(settings), [{ name: 'First', access: 'view', read: 'overview' }, { name: 'Second', access: 'view', read: 'status' }]);
});

test('the form for a new client takes the focus once, and keeps it only if it had it', async t => {
  const { shown, form, redraw } = await openForm(t);
  const { document } = shown;
  const outside = document.createElement('button');
  document.body.append(outside);
  const focused = () => Object.entries({ ...form.fields(), outside }).find(([, element]) => element === document.activeElement)?.[0];
  assert.equal(focused(), 'name');
  for (const [key, element] of [['name', form.fields().name], ['read', form.fields().read], ['outside', outside]]) {
    element.focus();
    await redraw();
    assert.equal(focused(), key);
  }
});
