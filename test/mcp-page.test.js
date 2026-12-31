// Settings → Local MCP as its page draws it, from what the app's side answers: a card for each
// agent, in order, with its words, and the setup help for other clients.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { tempDir } = require('./support');
const { Document } = require('./support/sidebar-dom');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { discovery } = require('../src/mcp/discovery');
const { LocalMcpSettings } = require('../src/mcp/settings');
const { AgentTokens } = require('../src/mcp/agent-tokens');

const src = path.join(__dirname, '..', 'src');
const SCRIPTS = ['i18n/translate.js', 'agents/agent-names.js', 'button-feedback.js', 'text-element.js', 'dialog/mcp-setup.js', 'dialog/local-mcp.js'];
const ENDPOINT = 'http://127.0.0.1:48741/mcp';

/** The page over `settings`, as index.html loads it. */
function page(settings, targets = []) {
  const document = new Document();
  const root = document.createElement('div');
  root.setAttribute('id', 'settings-mcp');
  document.body.append(root);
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
    document, setTimeout: () => 0, clearTimeout: () => {},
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
  return { show: () => context.showLocalMcp(), all, click, cards, hold: (wait) => { turn = wait; } };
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
  assert.deepEqual(shown.all('.mcp-seg button').map(button => button.textContent), ['Claude Code', 'Codex', 'Other']);
  assert.deepEqual(help(), ['Add an HTTP (Streamable HTTP) MCP server:', `URL: ${ENDPOINT}\nAuthorization: Bearer ${token}`]);
  await shown.click('Claude Code');
  assert.deepEqual(help(), ['Add to "mcpServers" in ~/.claude.json:',
    JSON.stringify({ worktabs: { type: 'http', url: ENDPOINT, headers: { Authorization: `Bearer ${token}` } } }, null, 2)]);
  await shown.click('Codex');
  assert.deepEqual(help(), ['Add to ~/.codex/config.toml:',
    `[mcp_servers.worktabs]\nurl = "${ENDPOINT}"\nhttp_headers = { Authorization = "Bearer ${token}" }`]);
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
