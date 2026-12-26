// What each agent's CLI is asked in the background (a branch name, the sign-in state, usage), and
// what the side bar's footer then shows. The arguments keep the user's hooks, MCP servers, tools and
// settings out of these calls, so they are pinned in full.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const os = require('os');
const path = require('path');
const { PassThrough, Writable } = require('node:stream');
const test = require('node:test');
const commands = require('../src/commands');
const wsl = require('../src/wsl/wsl');
const worktrees = require('../src/repos/worktrees');
const agentCli = require('../src/agents/agent-cli');
const { tempDir } = require('./support');
const { makeDocument } = require('./support/sidebar-dom');

// The modules below take these as they load, so the fakes go in first. Nothing here runs git,
// wsl.exe or a CLI.
const calls = [];
const fake = { run: async () => '' };
commands.runAt = async (...args) => { calls.push(['run', ...args]); return fake.run(...args); };
agentCli.resolveAgentCli = async (...args) => { calls.push(['resolve', ...args]); return `/bundled/${args[1]}`; };
worktrees.repositoryOf = async (folder) => ({ repo: folder });
worktrees.recentBranches = async () => ['main'];
wsl.wslDistro = (name) => ({ exec: async (...args) => { calls.push(['distro', name, ...args]); return args[0] === 'sh' ? '/home/example' : ''; } });

const { createAccountProfiles } = require('../src/agents/account-profiles');
const { createProjectAccounts } = require('../src/agents/project-accounts');
const { suggestBranch } = require('../src/repos/task');
const { readUsage } = require('../src/agents/usage-refresh');
const { AccountUsage } = require('../src/agents/usage-accounts');
const { UsagePolling } = require('../src/agents/usage-polling');
const { UsageTracker } = require('../src/agents/usage');
const { CodexUsageTracker } = require('../src/codex/codex-usage');
const { createUsageFooter } = require('../src/sidebar/usage-footer');

const HOMES = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
const CONFLICTS = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL'],
};
const WSL_FOLDER = wsl.windowsPath('Ubuntu', '/home/example/repo with spaces');

// ---- A name for the branch -------------------------------------------------------------------

// The arguments each agent is asked a branch name with; `instruction` is the shared wording.
const NAMING_ARGS = {
  claude: (instruction, prompt) => ['-p', prompt, '--model', 'sonnet', '--system-prompt', instruction, '--no-session-persistence',
    '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', ''],
  codex: (instruction, prompt) => ['exec', '--sandbox', 'read-only', `${instruction}\n\n${prompt}`],
};

test('a branch name question has these arguments, folder, options and timeout, here and in WSL', async () => {
  const prompt = 'The work: Widen (recent branches, newest first: main)';
  const local = path.join(os.tmpdir(), 'repo');
  const instructions = [];
  for (const agent of ['claude', 'codex']) {
    for (const folder of [local, WSL_FOLDER]) {
      const linux = folder === WSL_FOLDER;
      for (const accountEnv of [undefined, { [HOMES[agent]]: linux ? '/home/example/account' : path.join(os.tmpdir(), 'account') }]) {
        calls.length = 0;
        let asked;
        const run = async (...args) => { asked = args; return 'feat/widen'; };
        assert.deepEqual(await suggestBranch(folder, { kind: 'text', text: 'Widen' }, { agent, extensionsDir: 'ext', accountEnv, run }), { name: 'feat/widen' });
        assert.deepEqual(calls, [['resolve', folder, agent, { extensionsDir: 'ext' }]]);
        const [ranIn, command, args, timeout, options] = asked;
        const own = linux ? args.slice(5) : args;
        const instruction = agent === 'claude' ? own[5] : own[3].slice(0, -prompt.length - 2);
        instructions.push(instruction);
        const cwd = agent === 'claude' ? (linux ? '/tmp' : os.tmpdir()) : (linux ? '/home/example/repo with spaces' : folder);
        const env = accountEnv && { env: accountEnv };
        assert.equal(ranIn, folder);
        assert.equal(command, linux ? 'sh' : `/bundled/${agent}`);
        assert.deepEqual(args, linux ? ['-c', 'cd "$1" && shift && exec "$@"', 'sh', cwd, `/bundled/${agent}`, ...NAMING_ARGS[agent](instruction, prompt)]
          : NAMING_ARGS[agent](instruction, prompt));
        assert.equal(timeout, 90000);
        assert.deepEqual(options, { shellEnv: true, input: '', ...env, ...(!linux && { cwd }) });
      }
    }
  }
  assert.equal(new Set(instructions).size, 1);
  assert.match(instructions[0], /^You name a git branch for a piece of work\. .*Examples: feat\/12-dark-mode-toggle, fix\/31-reveal-long-titles, docs\/install-steps\.$/);
});

// ---- The sign-in state -----------------------------------------------------------------------

function accountsSetup(t, agent, options = {}) {
  const dataDir = tempDir(t);
  const profiles = createAccountProfiles({ dataDir });
  profiles.edit({ action: 'add', name: 'Work', agent });
  const [{ id }] = profiles.list();
  const accounts = createProjectAccounts({ dataDir, profiles, openTabs: () => [], busy: () => false, warn: () => {}, env: {},
    extensionsDir: 'ext', member: async () => true, ...options });
  return { dataDir, profiles, accounts, id };
}

test('a named account is checked with these arguments and options, here and in WSL', async (t) => {
  for (const [agent, args] of [['claude', ['auth', 'status', '--json']], ['codex', ['login', 'status']]]) {
    fake.run = async () => '{"loggedIn":true}';
    for (const linux of [false, true]) {
      const { dataDir, profiles, accounts, id } = accountsSetup(t, agent);
      const folder = linux ? WSL_FOLDER : path.join(dataDir, 'repo');
      profiles.assign(folder, agent, id);
      calls.length = 0;
      const home = linux ? `/home/example/.worktabs/agent-profiles/${id}` : path.join(dataDir, 'agent-profiles', id);
      const env = { [HOMES[agent]]: home };
      assert.deepEqual(await accounts.suggestionEnv(folder, agent), env);
      const flags = CONFLICTS[agent].map((key) => '${' + key + ':+set}').join('');
      const script = `if [ -n "${flags}" ]; then printf conflict; else printf %s "$HOME"; fi`;
      assert.deepEqual(calls, [
        ...(linux ? [
          ['distro', 'Ubuntu', 'sh', ['-c', script], { shellEnv: false, timeout: 10000 }],
          ['distro', 'Ubuntu', 'sh', ['-c', script], { shellEnv: true, timeout: 10000 }],
          ['distro', 'Ubuntu', 'mkdir', ['-p', '-m', '700', '--', home]],
        ] : []),
        ['resolve', folder, agent, { extensionsDir: 'ext' }],
        ['run', folder, `/bundled/${agent}`, args, 15000, { shellEnv: true, input: '', env }],
      ]);
    }
  }
});

test('how each agent answers that it is signed in', async (t) => {
  const failure = Object.assign(new Error('exit 1'), { code: 1 });
  for (const [agent, signedIn, signedOut] of [
    ['claude', ['{"loggedIn":true,"other":1}'], ['{"loggedIn":false}', '{"loggedIn":"true"}', '{}', 'Logged in', '', failure]],
    ['codex', ['', 'Logged in using ChatGPT', '{"loggedIn":false}'], [failure]],
  ]) {
    const { dataDir, profiles, accounts, id } = accountsSetup(t, agent);
    const folder = path.join(dataDir, 'repo');
    profiles.assign(folder, agent, id);
    for (const answer of [...signedIn, ...signedOut]) {
      fake.run = async () => { if (answer instanceof Error) throw answer; return answer; };
      const asked = accounts.suggestionEnv(folder, agent);
      if (signedIn.includes(answer)) assert.ok((await asked)[HOMES[agent]]);
      else await assert.rejects(asked, /Sign in to .* in a tab using “Work”/);
    }
  }
});

test('each agent\'s own variables, in any case, keep its named account from being used', async (t) => {
  fake.run = async () => '{"loggedIn":true}';
  for (const [agent, other] of [['claude', 'codex'], ['codex', 'claude']]) {
    for (const [keys, conflicts] of [[CONFLICTS[agent], true], [CONFLICTS[other], false]]) {
      for (const key of keys) {
        const { dataDir, profiles, accounts, id } = accountsSetup(t, agent, { env: { [key.toLowerCase()]: 'set' } });
        const folder = path.join(dataDir, 'repo');
        profiles.assign(folder, agent, id);
        if (conflicts) await assert.rejects(accounts.suggestionEnv(folder, agent), /environment conflicts/);
        else assert.ok(await accounts.suggestionEnv(folder, agent));
      }
    }
  }
});

// ---- Usage -----------------------------------------------------------------------------------

// A CLI that answers each line written to it with `respond`'s messages.
function connection(agent, respond) {
  const seen = { written: '', ended: false, killed: false, launched: null };
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { seen.killed = true; };
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      seen.written += chunk;
      const message = JSON.parse(chunk.toString());
      queueMicrotask(() => { for (const answer of [respond(message)].flat()) if (answer) child.stdout.write(`${JSON.stringify(answer)}\n`); });
      callback();
    },
    final(callback) { seen.ended = true; callback(); },
  });
  const read = readUsage(agent, {
    extensionsDir: 'ext', cwd: 'data', timeout: 500, now: () => Date.UTC(2026, 9, 10),
    resolve: async (...args) => { calls.push(['resolve', ...args]); return '/bundled/cli'; },
    launch: (...args) => { seen.launched = args; return child; },
  });
  return { read, seen };
}

const lines = (...messages) => messages.map((message) => `${JSON.stringify(message)}\n`).join('');
const control = (id, request) => ({ type: 'control_request', request_id: id, request });
const answered = (id, response = {}, subtype = 'success') => ({ type: 'control_response', response: { request_id: id, subtype, response } });
const LAUNCH = { cwd: 'data', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };

test('a Claude Code usage read launches with these arguments and asks these two things', async () => {
  calls.length = 0;
  const { read, seen } = connection('claude', (message) => [
    { type: 'system' }, answered('another', {}, 'error'),
    answered(message.request_id, message.request_id === 'quota' ? { rate_limits_available: true } : {}),
  ]);
  assert.deepEqual(await read, { windows: {}, spend: null });
  assert.deepEqual(calls, [['resolve', '', 'claude', { extensionsDir: 'ext' }]]);
  assert.deepEqual(seen.launched, ['/bundled/cli', [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--tools', '',
  ], LAUNCH]);
  assert.equal(seen.written, lines(control('init', { subtype: 'initialize' }), control('quota', { subtype: 'get_usage', skip_behaviors: true })));
  assert.deepEqual([seen.ended, seen.killed], [true, true]);
});

const HELLO = { id: 'init', method: 'initialize', params: { clientInfo: { name: 'worktabs_usage', version: '1' }, capabilities: {} } };
const ACCOUNT = { id: 'account', method: 'account/read', params: { refreshToken: false } };
const QUOTA = { id: 'quota', method: 'account/rateLimits/read', params: {} };
const chatgpt = { account: { type: 'chatgpt', email: 'user@example.test' } };

test('a Codex usage read launches the app server and asks who is signed in before the quota', async () => {
  calls.length = 0;
  const { read, seen } = connection('codex', (message) => (message.id === undefined ? null
    : { id: message.id, result: message.id === 'account' ? chatgpt : {} }));
  assert.equal((await read).events.length, 2);
  assert.deepEqual(calls, [['resolve', '', 'codex', { extensionsDir: 'ext' }]]);
  assert.deepEqual(seen.launched, ['/bundled/cli', ['app-server'], LAUNCH]);
  assert.equal(seen.written, lines(HELLO, { method: 'initialized' }, ACCOUNT, QUOTA));
  assert.deepEqual([seen.ended, seen.killed], [true, true]);
});

test('which answers end a usage read, and as what', async () => {
  const codex = (answers) => connection('codex', (message) => answers[message.id]).read;
  const hello = { id: 'init', result: {} };
  const account = { id: 'account', result: chatgpt };
  await assert.rejects(codex({ init: { id: 'init', error: {} } }), { category: 'initialization' });
  await assert.rejects(codex({ init: { id: 'init' } }), { category: 'initialization' });
  await assert.rejects(codex({ init: hello, account: { id: 'account', error: {} } }), { category: 'account-read' });
  await assert.rejects(codex({ init: hello, account: { id: 'account' } }), { category: 'account-read' });
  const failed = await codex({ init: hello, account, quota: { id: 'quota', error: {} } });
  assert.deepEqual([failed.unavailable, failed.category, failed.events.length], [true, 'quota-read', 1]);
  const claude = (init, quota) => connection('claude', (message) => (message.request_id === 'init' ? init : quota)).read;
  await assert.rejects(claude(answered('init', {}, 'error')), { category: 'initialization' });
  await assert.rejects(claude(answered('init'), answered('quota', {}, 'error')), { category: 'quota-read' });
  await assert.rejects(claude(answered('init'), answered('quota', { rate_limits_available: false })), { category: 'quota-read' });
});

test('a scheduled refresh reads the agents turned on in their order, and records each agent\'s own facts', async () => {
  const usage = new UsageTracker(), codexUsage = new CodexUsageTracker();
  const reads = [], records = [];
  let enabled = ['codex', 'claude'], now = 1000, finish = {};
  const polling = new UsagePolling({ trackers: { claude: usage, codex: codexUsage }, enabled: () => enabled, options: () => ({}), changed: () => {},
    now: () => now, log: (record) => records.push(record),
    read: (agent) => new Promise((resolve, reject) => { reads.push(agent); finish[agent] = { resolve, reject }; }) });
  codexUsage.take('tab', '1', { type: 'codex-account', authMode: 'chatgpt', accountKey: 'a'.repeat(64), at: 1000, receivedAt: 1000, seq: 1 }, 1000);
  codexUsage.take('tab', '1', { type: 'codex-usage', accountKey: 'a'.repeat(64), at: 1000, receivedAt: 1000, seq: 2, buckets: [] }, 1000);
  usage.take({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 9999 } } } }, 1000);
  polling.refreshAll();
  assert.deepEqual(reads, ['codex', 'claude']);
  assert.deepEqual(records.map((record) => [record.provider, record.outcome, record.lastReceivedAt]),
    [['codex', 'started', 1000], ['claude', 'started', null]]);
  // A newer report while Claude's read is out: its failure says nothing about that.
  usage.take({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.6, resetsAt: 9999 } } } }, 1001);
  finish.claude.reject(new Error('private'));
  finish.codex.reject(new Error('private'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(usage.status, '');
  // The next refresh is noted on Codex's last attempt even while Codex is turned off.
  enabled = ['claude'];
  now = 5000;
  polling.refreshAll();
  assert.equal(codexUsage.refresh.nextAt, 5000 + 5 * 60 * 1000);
  assert.deepEqual(reads, ['codex', 'claude', 'claude']);
  finish.claude.reject(new Error('private'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(usage.status, 'Usage unavailable');
});

// ---- The footer ------------------------------------------------------------------------------

// What the footer shows, one line per agent: its icon, heading, status and rows.
function shownBy(state) {
  const document = makeDocument();
  const element = document.createElement('footer');
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const t = (key, params = {}) => key.replace(/\{(\w+)\}/g, (_, name) => params[name]);
  createUsageFooter({ element, dom: { el, agentIcon: (agent) => el('span', `agent-icon ${agent}`) }, t }).render(state);
  assert.equal(element.hidden, !element.children.length);
  return element.children.map((group) => {
    const [heading] = group.children;
    const icon = heading.children[0].className.split(' ')[1];
    const rest = group.children.slice(1).map((node) => (node.className === 'usage-status' ? node.textContent
      : `${node.children[0].textContent} ${node.children[2].textContent}`));
    return [icon, heading.textContent, ...rest].join(' | ');
  });
}

const KEY = 'a'.repeat(64);
const reportsOf = (accountUsage, tab, percent, key = KEY, authMode = 'chatgpt') => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const at = Date.now() - 100;
  accountUsage.started(tab, 'claude', 'claude-proc');
  accountUsage.started(tab, 'codex', 'codex-proc');
  if (percent !== null) accountUsage.source(tab, 'claude', 'claude-proc').take({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: percent / 100, resetsAt } } } });
  const codex = accountUsage.source(tab, 'codex', 'codex-proc');
  codex.take(tab.id, 'codex-proc', { type: 'codex-account', authMode, accountKey: key, at, receivedAt: at, seq: 1 });
  codex.take(tab.id, 'codex-proc', { type: 'codex-usage', accountKey: key, at, receivedAt: at, seq: 2, complete: true,
    buckets: percent === null ? [] : [{ id: 'codex', primary: { usedPercent: percent, resetsAt, windowDurationMins: 300 } }] });
};

function footerSetup() {
  const usage = new UsageTracker(), codexUsage = new CodexUsageTracker();
  const state = { beta: true };
  const accountUsage = new AccountUsage({ trackers: { claude: usage, codex: codexUsage }, betaEnabled: () => state.beta });
  const tab = (id, selection, names = {}, folder = `C:/project/${id}`) => ({ id, folder, accountNames: names,
    ...(selection !== undefined && { accountIds: { claude: selection, codex: selection } }) });
  return { accountUsage, state, tab };
}

test('the footer for every choice of agents, account and project accounts setting', () => {
  const { accountUsage, state, tab } = footerSetup();
  const own = tab('default', '');
  const named = tab('named', 'one', { claude: 'Office', codex: 'Team' });
  reportsOf(accountUsage, own, 40);
  reportsOf(accountUsage, named, 70);
  const tabs = { none: null, default: own, named, unknown: tab('unknown', undefined) };
  const rows = {
    claude: (name, value) => `claude | ${name} · Used | ${value}`,
    codex: (name, value) => `codex | ${name} · Used | ${value}`,
  };
  for (const beta of [false, true]) {
    state.beta = beta;
    for (const [kind, each] of Object.entries(tabs)) {
      const account = beta && kind === 'named';
      const gone = beta && (kind === 'none' || kind === 'unknown');
      const value = gone ? 'Usage unavailable' : account ? '5 hours 70%' : '5 hours 40%';
      const all = { claude: rows.claude(account ? 'Claude · Office' : 'Claude', value), codex: rows.codex(account ? 'Codex · Team' : 'Codex', value) };
      for (const enabled of [[], ['claude'], ['codex'], ['claude', 'codex'], ['codex', 'claude']]) {
        // Claude Code's comes first, however the agents turned on are listed.
        const expected = ['claude', 'codex'].filter((agent) => enabled.includes(agent)).map((agent) => all[agent]);
        assert.deepEqual(shownBy(accountUsage.view(each, enabled)), expected, `${beta} ${kind} ${enabled}`);
      }
    }
  }
});

test('a sign-in that nothing polls shows only what can be told to be its own', () => {
  for (const [percent, key, authMode, claude, codex] of [
    [null, KEY, 'chatgpt', 'Usage unavailable', 'Usage unavailable'],
    [30, null, 'chatgpt', '5 hours 30%', 'Usage unavailable'],
    [null, null, 'apikey', 'Usage unavailable', 'Usage unavailable with API key'],
    [null, null, null, 'Usage unavailable', 'Signed out'],
    [null, null, 'changing', 'Usage unavailable', 'Waiting for account'],
  ]) {
    const { accountUsage, tab } = footerSetup();
    for (const each of [tab('named', 'one'), tab('linux', '', {}, '//wsl.localhost/Ubuntu/home/a')]) {
      reportsOf(accountUsage, each, percent, key, authMode);
      assert.deepEqual(shownBy(accountUsage.view(each, ['claude', 'codex'])),
        [`claude | Claude · Used | ${claude}`, `codex | Codex · Used | ${codex}`]);
    }
  }
});
