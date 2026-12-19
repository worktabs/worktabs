const crypto = require('node:crypto');
const { DeliveryLinks } = require('./links');
const { shownPanels } = require('../conversations/chat-frames');
const { t } = require('../i18n');

const inputSchema = {
  type: 'object', required: ['destination', 'requestId', 'message'], additionalProperties: false,
  properties: {
    destination: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    requestId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
    message: { type: 'string', minLength: 1, maxLength: 4096 },
  },
};

function valid(args) {
  return args && Object.keys(args).length === 3 &&
    typeof args.destination === 'string' && /^[a-f0-9]{64}$/.test(args.destination) &&
    typeof args.requestId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(args.requestId) &&
    typeof args.message === 'string' && args.message.length <= 4096 && !!args.message.trim() &&
    ![...args.message].some(c => c < ' ' && !['\n', '\t'].includes(c)) && !/[\x7f\u202a-\u202e\u2066-\u2069]/.test(args.message);
}

async function visible(contents) {
  let timer;
  try {
    return await Promise.race([shownPanels(contents), new Promise(resolve => {
      timer = setTimeout(resolve, 1000, []);
    })]);
  } finally { clearTimeout(timer); }
}

async function panel(target, probes = new Map()) {
  const contents = target.tab.view.webContents;
  if (!probes.has(contents)) probes.set(contents, visible(contents));
  const panels = await probes.get(contents);
  const matches = panels.filter(({ conversation: c }) =>
    c?.agent === target.provider && c?.id === (target.row.threadId || target.row.id));
  return matches.length === 1 ? matches[0].frame : null;
}

// VS Code lowercases the Windows drive letter. Preserve the rest of the
// spelling, including case-sensitive directories.
function sameFolder(cwd, folder) {
  if (cwd === folder) return true;
  return process.platform === 'win32' && typeof cwd === 'string' && /^[a-z]:\\/i.test(folder) &&
    cwd[0]?.toLowerCase() === folder[0].toLowerCase() && cwd.slice(1) === folder.slice(1);
}

function eligible(target) {
  const { tab, row, live } = target;
  if (tab.server !== 'running' || !/^\d+$/.test(live.owner) || !live.turnId || !sameFolder(row.cwd, tab.folder)) return 'unavailable';
  if (row.display.state === 'waiting' || live.pendingRequests.length) return 'waiting';
  if (live.currentState !== 'idle' || row.display.state === 'working' || row.display.children) return 'busy';
  return null;
}

class Delivery {
  constructor({ read, port, discover, changed, ask, inspect = panel }) {
    this.links = new DeliveryLinks();
    this.read = read;
    this.port = port;
    this.discover = discover;
    this.changed = changed;
    this.ask = ask;
    this.inspect = inspect;
    this.requests = new Map();
    this.addresses = new Map();
    this.inbox = new Map();
    this.frames = new WeakMap();
    this.key = crypto.randomBytes(32);
  }

  current(client) {
    const config = this.read();
    return config?.port === this.port && config.clients.find(c => c.id === client.id && c.tokenHash === client.tokenHash);
  }

  // Every local tab gets a key while the listener runs, even while local MCP
  // is turned off. Granting send later, turning it on again or opening a
  // folder a grant covers then needs no restart of the tab. The key alone
  // delivers nothing: each message is checked against the grants when sent.
  prepare(tab) {
    return this.links.prepare(tab.id);
  }

  clear(tabId) {
    this.links.clear(tabId);
    for (const entry of this.inbox.values()) if (entry.tabId === tabId) this.finish(entry, entry.status === 'uncertain' ? 'uncertain' : 'unavailable');
  }

  link(target) {
    return this.links.get(target.tab.id, target.live.owner);
  }

  // A status reference alone is never a destination. Bind delivery to
  // this instance of the panel, process and last observed turn as well.
  address(target, frame) {
    if (!this.frames.has(frame)) this.frames.set(frame, crypto.randomUUID());
    const link = this.link(target);
    if (target.provider === 'codex' && !link) return null;
    return crypto.createHmac('sha256', this.key).update(JSON.stringify([target.id, target.live.owner,
      target.live.turnId, this.frames.get(frame), link?.id])).digest('hex');
  }

  async destinations(client, rows) {
    const targets = [...this.discover.conversations(client, 'send_message')];
    if (!targets.length) return rows;
    const probes = new Map();
    const byId = new Map(rows.map(row => [row.id, row]));
    await Promise.all(targets.map(async target => {
      const item = byId.get(target.id);
      if (!item || eligible(target)) return;
      const frame = await this.inspect(target, probes).catch(() => null);
      const address = frame && this.address(target, frame);
      if (!address) return;
      item.destination = address;
      this.addresses.set(address, target.id);
      if (this.addresses.size > 4096) this.addresses.delete(this.addresses.keys().next().value);
    }));
    if (JSON.stringify(this.current(client)) !== JSON.stringify(client)) return [];
    return rows;
  }

  tool(client) {
    return { name: 'send_message', inputSchema, valid,
      description: 'Send machine output once to a listed destination. Reuse the requestId and arguments to check status. Claude requires user review. Never use this for approvals.',
      run: args => this.send(client, args) };
  }

  async send(client, args) {
    const key = JSON.stringify([client.id, client.tokenHash, args.requestId]);
    const hash = crypto.createHash('sha256').update(JSON.stringify([args.destination, args.message])).digest('hex');
    let entry = this.requests.get(key);
    if (entry) {
      if (entry.hash !== hash) return { status: 'conflict' };
      if (entry.target && !this.find(client, entry.target)) return { status: 'unavailable' };
      return { status: entry.status };
    }
    // Never evict a receipt to make room for a retry in this run.
    if (this.requests.size >= 4096) return { status: 'limit' };
    entry = { hash, status: 'checking' };
    this.requests.set(key, entry);
    const candidate = this.find(client, this.addresses.get(args.destination));
    if (!candidate || candidate.tab.server !== 'running') return this.finish(entry, 'unavailable');
    const frame = await this.inspect(candidate).catch(() => null);
    const target = frame && this.find(client, candidate.id);
    if (!target || this.address(target, frame) !== args.destination) return this.finish(entry, 'unavailable');
    entry.target = target.id;
    const reason = eligible(target);
    if (reason) return this.finish(entry, reason);
    return this.dispatch(entry, client, args, target, frame);
  }

  async dispatch(entry, client, args, target, frame) {
    const { tab, row, live } = target;
    const content = { source: 'Worktabs agent', client: client.id, message: args.message };
    if (target.provider === 'codex') {
      entry.status = 'pending';
      const result = await this.link(target).send({ content, threadId: row.threadId, turnId: live.turnId })
        .catch(() => ({ status: 'uncertain' }));
      return this.finish(entry, result.status, result.turn);
    }
    if (this.inbox.has(row.id)) return this.finish(entry, 'busy');
    Object.assign(entry, { client, content, frame, destination: args.destination, session: row.id, tabId: tab.id,
      status: 'review_required', timer: setTimeout(() => this.finish(entry, entry.status === 'uncertain' ? 'uncertain' : 'expired'), 300000) });
    this.inbox.set(row.id, entry);
    this.changed();
    return { status: entry.status };
  }

  find(client, id) {
    const current = this.current(client);
    return current && [...this.discover.conversations(current, 'send_message')].find(target => target.id === id);
  }

  finish(entry, status, turn = entry.prompt) {
    entry.status = status;
    const complete = entry.complete;
    delete entry.complete;
    delete entry.current;
    complete?.(status, turn);
    if (this.inbox.get(entry.session) === entry) {
      clearTimeout(entry.timer);
      this.inbox.delete(entry.session);
      for (const name of ['timer', 'frame', 'content', 'client']) delete entry[name];
      this.changed();
    }
    return { status };
  }

  async checked(entry) {
    if (this.inbox.get(entry.session) !== entry) return;
    const before = this.find(entry.client, entry.target);
    if (!before || eligible(before)) return;
    const frame = await this.inspect(before).catch(() => null);
    if (!frame || this.inbox.get(entry.session) !== entry || frame !== entry.frame) return;
    const target = this.find(entry.client, entry.target);
    if (target && !eligible(target) && this.address(target, frame) === entry.destination &&
        (!entry.current || entry.current())) return target;
  }

  async review(tabId, session) {
    const entry = this.inbox.get(session);
    if (!entry || entry.tabId !== tabId || entry.reviewing || !['review_required', 'awaiting_prompt'].includes(entry.status)) return;
    entry.reviewing = true;
    entry.status = 'review_required';
    const target = await this.checked(entry);
    if (!target) return this.finish(entry, 'unavailable');
    const { response } = await this.ask({
      type: 'question', message: t('Attach this agent message to your next Claude prompt in {workspace}?', { workspace: target.workspace.alias }),
      detail: t('From {client}. Claude will receive this as additional context. This does not approve tools.\n\n{message}',
        { client: entry.client.id, message: entry.content.message }),
      buttons: [t('Discard'), t('Attach once')], defaultId: 0, cancelId: 0,
    });
    entry.reviewing = false;
    if (response !== 1) return this.finish(entry, 'declined');
    if (!await this.checked(entry)) return this.finish(entry, 'unavailable');
    entry.status = 'awaiting_prompt';
    this.changed();
  }

  async context(tabId, proc, input) {
    if (input?.hook_event_name !== 'UserPromptSubmit' || input.agent_id || !input.prompt_id) return;
    const entry = this.inbox.get(input.session_id);
    if (!entry || entry.tabId !== tabId || entry.status !== 'awaiting_prompt') return;
    entry.status = 'checking';
    const target = await this.checked(entry);
    if (!target || target.live.owner !== proc || !sameFolder(input.cwd, target.tab.folder)) {
      this.finish(entry, 'unavailable');
      return;
    }
    entry.marker = crypto.randomUUID();
    entry.prompt = input.prompt_id;
    entry.status = 'uncertain';
    this.changed();
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit',
      additionalContext: JSON.stringify({ delivery: entry.marker, ...entry.content }) } };
  }

  observe(session, records) {
    for (const entry of this.inbox.values()) {
      if (entry.status !== 'uncertain' || session.tabId !== entry.tabId || session.turnId !== entry.prompt || !entry.marker) continue;
      if (records.some(record => record.sessionId === entry.session && record.attachment?.type === 'hook_additional_context' &&
          record.attachment.hookEvent === 'UserPromptSubmit' && JSON.stringify(record.attachment.content || '').includes(entry.marker))) {
        this.finish(entry, 'delivered');
      }
    }
  }
}

module.exports = { Delivery, sameFolder, eligible };
