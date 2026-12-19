// The Local MCP page in Settings. Each change is saved at once, so the page has no Save.
// A token appears only in the reply to the change that issued it, and the page keeps it only
// until the dialog closes.

/** @typedef {{ id: string, name: string, managed: boolean, preset: string | null, exclude: string[],
 *   visible: { repositories: number, workspaces: number, conversations: number, waiting: number, tools: number } }} McpClient */
/** @typedef {{ file: string, enabled: boolean, port: number, defaultPort: number, state: string, endpoint: string,
 *   clients: McpClient[], targets: { path: string, name: string, kind: string, open: number }[] }} McpState */

const MCP_CHECK = 'M3.5 8.5 6.5 11.5 12.5 4.75';

/** @param {'claude' | 'codex' | 'other'} kind */
function mcpSetupWhere(kind) {
  if (kind === 'claude') return t('Add to "mcpServers" in ~/.claude.json:');
  if (kind === 'codex') return t('Add to ~/.codex/config.toml:');
  return t('Add an HTTP (Streamable HTTP) MCP server:');
}

function mcpPresetLabel(preset) {
  return preset === 'send' ? t('View and send') : t('View only');
}

function mcpPresetHelp(preset) {
  return preset === 'send'
    ? t('Lists conversations and sends them messages. Codex receives a message directly; Claude Code asks you first.')
    : t('Lists open repositories, folders and the state of their conversations.');
}

/** @param {McpClient['visible']} visible */
function mcpVisibleText(visible) {
  return t('{repositories} repositories · {workspaces} workspaces · {conversations} conversations', visible);
}

const localMcp = {
  /** @type {McpState | null} */
  state: null,
  /** @type {HTMLElement} */
  root: /** @type {HTMLElement} */ (document.getElementById('settings-mcp')),
  /** Tokens issued while this dialog is open, by client ID. */
  tokens: new Map(),
  /** @type {Map<string, 'claude' | 'codex' | 'other'>} */
  setupKind: new Map(),
  /** @type {Set<string>} */
  setupOpen: new Set(),
  /** @type {Map<string, { text: string, ok: boolean, note?: string }>} */
  results: new Map(),
  /** @type {string | null} */
  editing: null,
  adding: false,
  /** @type {Set<string>} */
  pasting: new Set(),
  /** @type {string | null} */
  error: null,
  run: 0,
};

function resetLocalMcp() {
  localMcp.state = null;
  localMcp.tokens.clear();
  localMcp.setupKind.clear();
  localMcp.setupOpen.clear();
  localMcp.results.clear();
  localMcp.pasting.clear();
  localMcp.editing = null;
  localMcp.adding = false;
  localMcp.error = null;
  localMcp.run++;
  localMcp.root.replaceChildren();
}

async function showLocalMcp() {
  const run = localMcp.run;
  const reply = await window.host.mcp.state();
  if (run !== localMcp.run) return;
  if (reply?.error) localMcp.error = reply.error;
  else localMcp.state = reply;
  renderLocalMcp();
}

/**
 * Applies one change and shows its result. The reply carries the new state, and a token when
 * the change issued one.
 * @param {() => Promise<any>} change
 */
async function changeLocalMcp(change) {
  const run = localMcp.run;
  const reply = await change().catch((error) => ({ error: error.message }));
  if (run !== localMcp.run) return reply;
  localMcp.error = reply?.error || null;
  if (reply?.state) localMcp.state = reply.state;
  if (reply?.issued) {
    localMcp.tokens.set(reply.issued.id, reply.issued.token);
    localMcp.setupOpen.add(reply.issued.id);
    localMcp.results.delete(reply.issued.id);
  }
  renderLocalMcp();
  return reply;
}

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 */
function mcpEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {string} label
 * @param {(button: HTMLButtonElement) => any} onClick
 * @param {string} [className]
 */
function mcpButton(label, onClick, className = 'button') {
  const button = /** @type {HTMLButtonElement} */ (mcpEl('button', className, label));
  button.type = 'button';
  button.addEventListener('click', () => onClick(button));
  return button;
}

/** @param {boolean} checked @param {(checked: boolean) => void} onChange */
function mcpCheckbox(checked, onChange) {
  const box = mcpEl('span', 'checkbox');
  const input = /** @type {HTMLInputElement} */ (mcpEl('input'));
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  box.innerHTML = `<svg class="check" viewBox="0 0 16 16" aria-hidden="true"><path d="${MCP_CHECK}" /></svg>`;
  box.prepend(input);
  return box;
}

/**
 * A button that asks for a second click before an action that cannot be undone.
 * @param {string} label
 * @param {string} confirm
 * @param {() => any} action
 */
function mcpConfirmButton(label, confirm, action) {
  let armed = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  return mcpButton(label, (button) => {
    if (!armed) {
      armed = true;
      button.textContent = confirm;
      timer = setTimeout(() => { armed = false; button.textContent = label; }, 4000);
      return;
    }
    clearTimeout(timer);
    runPending(button, null, action);
  });
}

function mcpStateLabel(state) {
  switch (state) {
    case 'listening': return [t('Listening'), 'on'];
    case 'restart': return [t('Waiting for restart'), 'warn'];
    case 'starting': return [t('Starting'), 'warn'];
    case 'port-in-use': case 'failed': case 'control-port': return [t('Not listening'), 'error'];
    case 'invalid': return [t('File needs fixing'), 'error'];
    default: return [t('Off'), ''];
  }
}

function renderLocalMcp() {
  const root = localMcp.root;
  const state = localMcp.state;
  root.replaceChildren();
  if (!state) {
    if (localMcp.error) root.append(mcpEl('div', 'hint error', localMcp.error));
    return;
  }
  const top = mcpEl('div', 'mcp-top');
  const enable = mcpEl('label', 'mcp-enable');
  enable.append(mcpCheckbox(state.enabled, (on) => changeLocalMcp(() => window.host.mcp.enable(on))),
    mcpEl('span', '', t('Turn on local MCP')));
  if (state.file === 'invalid') enable.querySelector('input').disabled = true;
  const [label, tone] = mcpStateLabel(state.state);
  const status = mcpEl('span', 'mcp-state');
  status.append(mcpEl('span', `mcp-dot ${tone}`), label);
  top.append(enable, status);
  root.append(top);
  if (localMcp.error) root.append(mcpEl('div', 'hint error', localMcp.error));
  if (state.file === 'invalid') {
    root.append(mcpEl('div', 'note', t('local-mcp.json has an entry Worktabs cannot read, so local MCP refuses every request. Open the file to fix or remove it.')));
    return;
  }
  if (!state.enabled) {
    root.append(mcpEl('div', 'note', t('Lets Claude Code, Codex and other clients on this computer read the state of your Worktabs conversations and send them messages. Worktabs listens on 127.0.0.1 only.')));
    root.append(mcpPortRow(state));
    root.append(mcpEl('div', 'hint mcp-gap', state.clients.length
      ? t('Your clients and their tokens are kept while local MCP is off.')
      : t('Turning it on creates a first client that can only view, and shows its token once.')));
    return;
  }
  root.append(mcpBanner(state));
  root.append(mcpPortRow(state));
  const section = mcpEl('div', 'mcp-section');
  section.append(mcpEl('strong', '', t('Clients')));
  if (!localMcp.adding) section.append(mcpButton(t('+ Add client'), () => { localMcp.adding = true; renderLocalMcp(); }));
  root.append(section);
  if (localMcp.adding) root.append(mcpAddForm());
  if (!state.clients.length && !localMcp.adding) root.append(mcpEl('div', 'hint', t('No client can connect. Add one to get a token.')));
  for (const client of state.clients) root.append(localMcp.editing === client.id ? mcpEditCard(client) : mcpCard(client));
}

/** @param {McpState} state */
function mcpBanner(state) {
  if (state.state === 'listening') {
    const row = mcpEl('div', 'mcp-status');
    row.append(mcpEl('span', 'mcp-code', state.endpoint), mcpButton(t('Copy'), () => window.host.mcp.copy(state.endpoint)),
      mcpEl('span', 'hint', t('Turning it off refuses connections at once. Your clients are kept.')));
    return row;
  }
  const messages = {
    restart: t('Worktabs starts listening after a restart.'),
    starting: t('Worktabs is starting to listen.'),
    'port-in-use': t('Another program uses port {port}. Choose another port, then restart.', { port: state.port }),
    'control-port': t('Port {port} is Worktabs\' control port. Choose another port.', { port: state.port }),
    failed: t('Worktabs could not listen on port {port}. Choose another port, then restart.', { port: state.port }),
  };
  const banner = mcpEl('div', `mcp-banner ${state.state === 'restart' || state.state === 'starting' ? '' : 'error'}`);
  banner.append(mcpEl('span', `mcp-dot ${state.state === 'restart' || state.state === 'starting' ? 'warn' : 'error'}`),
    mcpEl('span', '', messages[state.state] || ''));
  if (state.state !== 'starting' && state.state !== 'control-port') {
    banner.append(mcpButton(t('Restart now'), (button) => runPending(button, t('Checking tabs…'), () => window.host.mcp.restart())));
  }
  return banner;
}

/** @param {McpState} state */
function mcpPortRow(state) {
  const row = mcpEl('div', 'mcp-row');
  const input = /** @type {HTMLInputElement} */ (mcpEl('input', 'field port'));
  input.type = 'number';
  input.min = '1024';
  input.max = '65535';
  input.value = String(state.port);
  input.id = 'mcp-port';
  input.addEventListener('change', () => {
    if (Number(input.value) !== state.port) changeLocalMcp(() => window.host.mcp.port(Number(input.value)));
  });
  const label = /** @type {HTMLLabelElement} */ (mcpEl('label', 'label', t('Port')));
  label.htmlFor = input.id;
  row.append(label, input, mcpEl('span', 'hint', state.enabled
    ? t('A new port takes effect after a restart.')
    : t('Choose a number no other program uses.')));
  return row;
}

function mcpPresetSelect(value, onChange) {
  const select = /** @type {HTMLSelectElement} */ (mcpEl('select', 'field'));
  for (const preset of ['view', 'send']) {
    const item = /** @type {HTMLOptionElement} */ (mcpEl('option', '', mcpPresetLabel(preset)));
    item.value = preset;
    select.append(item);
  }
  select.value = value;
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

function mcpAddForm() {
  const card = mcpEl('div', 'mcp-card');
  const grid = mcpEl('div', 'mcp-grid');
  const name = /** @type {HTMLInputElement} */ (mcpEl('input', 'field'));
  name.value = 'Codex';
  name.maxLength = 64;
  const help = mcpEl('div', 'hint mcp-indent', mcpPresetHelp('view'));
  const preset = mcpPresetSelect('view', (value) => { help.textContent = mcpPresetHelp(value); });
  grid.append(mcpEl('span', 'label', t('Name')), name, mcpEl('span', 'label', t('Access')), preset);
  const actions = mcpEl('div', 'mcp-actions');
  actions.append(
    mcpButton(t('Add and show token'), (button) => runPending(button, null, () =>
      changeLocalMcp(() => window.host.mcp.add(name.value, preset.value)).then((reply) => {
        if (!reply?.error) { localMcp.adding = false; renderLocalMcp(); }
      })), 'button primary'),
    mcpButton(t('Cancel'), () => { localMcp.adding = false; renderLocalMcp(); }));
  card.append(grid, help, actions);
  setTimeout(() => name.select(), 0);
  return card;
}

/** @param {McpClient} client */
function mcpCard(client) {
  const card = mcpEl('div', 'mcp-card');
  const head = mcpEl('div', 'mcp-card-head');
  head.append(mcpEl('span', 'name', client.name),
    mcpEl('span', 'preset', client.managed ? t('Set up in local-mcp.json') : mcpPresetLabel(client.preset)));
  const facts = mcpEl('dl');
  const scope = client.managed ? t('The folders listed in local-mcp.json')
    : client.exclude.length ? t('Everything except {count} excluded', { count: client.exclude.length })
      : t('All repositories and folders, including ones opened later');
  facts.append(mcpEl('dt', '', t('Scope')), mcpEl('dd', '', scope),
    mcpEl('dt', '', t('Visible now')), mcpEl('dd', '', mcpVisibleText(client.visible)));
  card.append(head, facts);
  const token = localMcp.tokens.get(client.id);
  if (token) card.append(mcpTokenBox(token));
  if (localMcp.setupOpen.has(client.id)) card.append(mcpSteps(client, token));
  const actions = mcpEl('div', 'mcp-actions');
  actions.append(mcpButton(t('Test connection'), (button) => runPending(button, t('Testing…'), () => mcpTest(client, token || null))));
  if (!client.managed) actions.append(mcpButton(t('Edit'), () => { localMcp.editing = client.id; renderLocalMcp(); }));
  actions.append(
    mcpButton(localMcp.setupOpen.has(client.id) ? t('Hide setup') : t('Setup'), () => {
      if (!localMcp.setupOpen.delete(client.id)) localMcp.setupOpen.add(client.id);
      renderLocalMcp();
    }),
    mcpConfirmButton(t('Issue a new token'), t('The old token stops working. Click again'), () =>
      changeLocalMcp(() => window.host.mcp.rotate(client.id))),
    mcpConfirmButton(t('Remove'), t('Click again to remove'), () => {
      localMcp.tokens.delete(client.id);
      return changeLocalMcp(() => window.host.mcp.remove(client.id));
    }));
  card.append(actions);
  const result = localMcp.results.get(client.id);
  if (result) card.append(mcpResult(client, result));
  if (localMcp.pasting.has(client.id)) card.append(mcpPasteRow(client));
  return card;
}

/** @param {string} token */
function mcpTokenBox(token) {
  const box = mcpEl('div', 'mcp-token');
  const warn = mcpEl('div', 'warn');
  warn.append(mcpEl('strong', '', t('This token is shown only now.')), ' ', t('After you close Settings, it cannot be shown again.'));
  const value = mcpEl('div', 'value');
  value.append(mcpEl('span', 'mcp-code', token), mcpButton(t('Copy'), () => window.host.mcp.copy(token)));
  box.append(warn, value);
  return box;
}

/** @param {McpClient} client @param {string | undefined} token */
function mcpSteps(client, token) {
  const steps = mcpEl('div', 'mcp-steps');
  const kind = localMcp.setupKind.get(client.id) || (/codex/i.test(client.name) ? 'codex' : /claude/i.test(client.name) ? 'claude' : 'other');
  const tabs = mcpEl('div', 'mcp-seg');
  tabs.setAttribute('role', 'tablist');
  for (const [value, label] of /** @type {const} */ ([['claude', 'Claude Code'], ['codex', 'Codex'], ['other', t('Other')]])) {
    const tab = mcpButton(label, () => { localMcp.setupKind.set(client.id, value); renderLocalMcp(); }, value === kind ? 'on' : '');
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(value === kind));
    tabs.append(tab);
  }
  const text = mcpSetup(kind, localMcp.state.endpoint, token || t('<token>'));
  const pre = mcpEl('pre', '', text);
  const row = mcpEl('div', 'mcp-steps-head');
  row.append(mcpEl('span', 'hint', mcpSetupWhere(kind)), mcpButton(t('Copy'), () => window.host.mcp.copy(text)));
  steps.append(tabs, row, pre, mcpEl('div', 'hint', t('Keep the token out of shared settings, project files and command lines. Use a separate client for each program.')));
  return steps;
}

/** @param {McpClient} client @param {string | null} token */
async function mcpTest(client, token) {
  const run = localMcp.run;
  const reply = await window.host.mcp.test(client.id, token).catch((error) => ({ error: error.message }));
  if (run !== localMcp.run) return;
  localMcp.results.set(client.id, mcpTestResult(reply));
  if (reply?.result === 'ok') localMcp.pasting.delete(client.id);
  renderLocalMcp();
}

/** @param {any} reply */
function mcpTestResult(reply) {
  if (reply?.error) return { ok: false, text: reply.error };
  switch (reply?.result) {
    case 'ok': {
      const text = reply.waiting
        ? t('{tools} tools · {workspaces} workspaces · {conversations} conversations ({waiting} waiting for you)', reply)
        : t('{tools} tools · {workspaces} workspaces · {conversations} conversations', reply);
      return { ok: true, text, note: reply.authenticated ? undefined : t('Token not checked') };
    }
    case 'off': return { ok: false, text: t('Local MCP is off.') };
    case 'restart': return { ok: false, text: t('Not listening yet. Restart Worktabs first.') };
    case 'port-in-use': return { ok: false, text: t('Another program uses this port.') };
    case 'not-listening': case 'failed': case 'starting': case 'control-port': return { ok: false, text: t('Worktabs is not listening on this port.') };
    case 'wrong-token': return { ok: false, text: t('That is not this client\'s current token.') };
    case 'unauthorized': return { ok: false, text: t('The token was refused.') };
    case 'missing': return { ok: false, text: t('This client no longer exists.') };
    default: return { ok: false, text: t('Something else answered on this port.') };
  }
}

/** @param {McpClient} client @param {{ text: string, ok: boolean, note?: string }} result */
function mcpResult(client, result) {
  const row = mcpEl('div', 'mcp-result');
  row.setAttribute('role', 'status');
  row.append(mcpEl('span', result.ok ? 'ok' : 'fail', result.ok ? t('✓ Connected') : t('✕ Could not connect')), mcpEl('span', '', result.text));
  if (result.note) {
    row.append(mcpEl('span', 'muted', result.note));
    if (!localMcp.pasting.has(client.id)) {
      row.append(mcpButton(t('Test with a token…'), () => { localMcp.pasting.add(client.id); renderLocalMcp(); }, 'link'));
    }
  }
  return row;
}

/** @param {McpClient} client */
function mcpPasteRow(client) {
  const row = mcpEl('div', 'mcp-row');
  const input = /** @type {HTMLInputElement} */ (mcpEl('input', 'field mcp-paste'));
  input.type = 'password';
  input.autocomplete = 'off';
  input.placeholder = t('Paste the token this client uses');
  input.setAttribute('aria-label', t('Token'));
  row.append(input, mcpButton(t('Test'), (button) => runPending(button, t('Testing…'), async () => {
    const token = input.value;
    input.value = '';
    await mcpTest(client, token);
  })));
  setTimeout(() => input.focus(), 0);
  return row;
}

/** @param {McpClient} client */
function mcpEditCard(client) {
  const state = /** @type {McpState} */ (localMcp.state);
  const card = mcpEl('div', 'mcp-card');
  const grid = mcpEl('div', 'mcp-grid');
  const name = /** @type {HTMLInputElement} */ (mcpEl('input', 'field'));
  name.value = client.name;
  name.maxLength = 64;
  name.addEventListener('change', () => changeLocalMcp(() => window.host.mcp.update(client.id, { name: name.value })));
  const help = mcpEl('div', 'hint mcp-indent', mcpPresetHelp(client.preset));
  const preset = mcpPresetSelect(client.preset, (value) => changeLocalMcp(() => window.host.mcp.update(client.id, { preset: value })));
  grid.append(mcpEl('span', 'label', t('Name')), name, mcpEl('span', 'label', t('Access')), preset);
  const scope = mcpEl('div', 'mcp-grid mcp-top-aligned');
  const list = mcpEl('div', 'mcp-list');
  const excluded = new Set(client.exclude);
  for (const target of state.targets) {
    const row = mcpEl('label', 'agent-row');
    row.title = target.path;
    const meta = target.kind === 'folder' ? t('Folder')
      : target.kind === 'other' ? t('Not open')
        : target.open ? t('{count} open', { count: target.open }) : t('Repository');
    row.append(mcpCheckbox(excluded.has(target.path), (checked) => {
      const next = new Set(client.exclude);
      if (checked) next.add(target.path); else next.delete(target.path);
      changeLocalMcp(() => window.host.mcp.update(client.id, { exclude: [...next] }));
    }), mcpEl('span', '', target.name), mcpEl('span', 'meta', meta));
    list.append(row);
  }
  if (!state.targets.length) list.append(mcpEl('div', 'hint mcp-empty', t('No repositories or folders yet.')));
  const scopeBody = mcpEl('div');
  scopeBody.append(mcpEl('div', 'hint mcp-flush', t('The client sees every repository and folder, including worktrees and clones you open later, except the ones you check.')), list);
  scope.append(mcpEl('span', 'label', t('Exclude')), scopeBody);
  const actions = mcpEl('div', 'mcp-actions');
  actions.append(mcpButton(t('Done'), () => { localMcp.editing = null; renderLocalMcp(); }, 'button primary'));
  card.append(grid, help, scope, actions);
  return card;
}
