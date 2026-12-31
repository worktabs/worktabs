const crypto = require('node:crypto');
const { DeliveryLinks } = require('./links');
const { sameFolder } = require('../conversations/conversation-values');
const { shownPanels } = require('../conversations/chat-frames');
const { t } = require('../i18n');
const { withParent } = require('./agent-tokens');
const { conversationIdOf, mcpOf } = require('../agents/providers');

const inputSchema = {
  type: 'object', required: ['destination', 'requestId', 'message'], additionalProperties: false,
  properties: {
    destination: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    requestId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
    message: { type: 'string', minLength: 1, maxLength: 4096 },
  },
};

// Whether a person sees a client's text as it is. Control characters other than tabs and line
// breaks can restyle a terminal, and the bidirectional ones reorder what is on screen.
function plainText(text) {
  return !/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(text);
}

function valid(args) {
  return args && Object.keys(args).length === 3 &&
    typeof args.destination === 'string' && /^[a-f0-9]{64}$/.test(args.destination) &&
    typeof args.requestId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(args.requestId) &&
    typeof args.message === 'string' && args.message.length <= 4096 && !!args.message.trim() && plainText(args.message);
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
    c?.agent === target.provider && c?.id === conversationIdOf(target.row));
  return matches.length === 1 ? matches[0].frame : null;
}

function isCaller(client, target) {
  return client.parent?.workspace === target.workspace.alias &&
    client.parent.conversation === target.provider + ':' + conversationIdOf(target.row);
}

function deliveryIssue(target) {
  const { tab, row, live } = target;
  if (tab.server !== 'running') return 'tab_not_running';
  if (!live.owner) return 'not_connected';
  if (!/^(\d+|wsl:[^:]+:\d+)$/.test(live.owner) || !mcpOf(target.provider)?.delivery) return 'unsupported';
  if (!live.turnId) return 'no_turn';
  if (!sameFolder(row.cwd, tab.folder)) return 'folder_changed';
  if (row.display.state === 'waiting' || live.pendingRequests.length) return 'waiting';
  if (live.currentState !== 'idle' || row.display.state === 'working' || row.display.children) return 'busy';
  return null;
}

// Only discovery explains why delivery is unavailable. Receipts keep their existing statuses.
function sendStatus(reason) {
  return !reason || reason === 'waiting' || reason === 'busy' ? reason : 'unavailable';
}

function eligible(target) {
  return sendStatus(deliveryIssue(target));
}

// Whether a pending entry may already have reached its recipient, so it must not be cancelled or
// sent again. A message posted to a session's inbox cannot be recalled, even before the transcript
// confirms it.
function irreversible(entry) {
  return entry.status === 'uncertain' || entry.via === 'inbox';
}

class Delivery {
  constructor({ read, port, discover, changed, ask, inspect = panel, inboxes = new Map(), settled = async () => {},
    policy = (tab, agent) => mcpOf(agent).delivery.policy(tab), wait = 300000 }) {
    this.links = new DeliveryLinks();
    this.read = read;
    this.settled = settled;
    this.port = port;
    this.discover = discover;
    this.changed = changed;
    this.ask = ask;
    this.inspect = inspect;
    this.requests = new Map();
    this.addresses = new Map();
    this.inbox = new Map();
    this.anchors = new WeakMap();
    this.key = crypto.randomBytes(32);
    // By agent, the inboxes of the sessions that have one (McpRules.delivery.inboxes), and how
    // long a message sent to one may take to show up in the transcript before its receipt is
    // uncertain.
    this.inboxes = inboxes;
    this.policy = policy;
    this.wait = wait;
    // What reached each session through its inbox, which its panel does not show.
    /** @type {Map<string, { tabId: string, agent: string, client: string, message: string, at: number, seen: boolean }[]>} */
    this.delivered = new Map();
  }

  // A conversation in the middle of a turn can still take a message through its inbox, where its
  // agent has one: Claude reads it between tool calls.
  inboxFor(target) {
    return this.inboxes.get(target.provider)?.get(target.row.id, target.tab.id, target.live.owner) || null;
  }

  // The inbox of a conversation the client can tell from the others in the tab by its title. Its
  // destination is bound to the inbox, so a message reaches it out of view as well. Without a
  // title of its own the client could only guess, so the panel in view tells which one is meant.
  // A fork can show the same title in Projects while the client may not read it: it counts too.
  namedInbox(client, target) {
    const inbox = this.inboxFor(target);
    const title = inbox && this.discover.title(client, target);
    if (!title) return null;
    const namesakes = [...this.discover.conversations(client, 'list_conversations')]
      .filter(other => other.tab === target.tab && other.row.title === title);
    return namesakes.length === 1 ? inbox : null;
  }

  blocked(target) {
    const reason = deliveryIssue(target);
    return reason === 'busy' && this.inboxFor(target) ? null : reason;
  }

  current(client) {
    const config = this.read();
    const found = config?.port === this.port && config.clients.find(c => c.id === client.id && c.tokenHash === client.tokenHash);
    // An agent's parent is the conversation that called, not part of the grant (agent-tokens.js).
    return found?.agent && client.parent ? withParent(found, client.parent) : found;
  }

  // Every local and WSL tab gets a key while the listener runs, even while local MCP
  // is turned off. Granting send later, turning it on again or opening a
  // folder a grant covers then needs no restart of the tab. The key alone
  // delivers nothing: each message is checked against the grants when sent.
  prepare(tab) {
    return this.links.prepare(tab.id);
  }

  clear(tabId) {
    this.links.clear(tabId);
    for (const inboxes of this.inboxes.values()) inboxes.forget(tabId);
    for (const [session, list] of this.delivered) {
      const rest = list.filter(item => item.tabId !== tabId);
      if (rest.length) this.delivered.set(session, rest); else this.delivered.delete(session);
    }
    for (const entry of this.inbox.values()) if (entry.tabId === tabId) this.finish(entry, irreversible(entry) ? 'uncertain' : 'unavailable');
  }

  link(target) {
    return this.links.get(target.tab.id, target.live.owner);
  }

  // A status reference alone is never a destination. Bind delivery to the process, the last
  // observed turn and the anchor as well: this instance of the panel, or of the inbox (namedInbox).
  address(target, anchor) {
    if (!this.anchors.has(anchor)) this.anchors.set(anchor, crypto.randomUUID());
    const link = this.link(target);
    // An agent that takes no message has no destination, nor one whose stream is not connected.
    const delivery = mcpOf(target.provider)?.delivery;
    if (!delivery || (delivery.send && !link)) return null;
    return crypto.createHmac('sha256', this.key).update(JSON.stringify([target.id, target.live.owner,
      target.live.turnId, this.anchors.get(anchor), link?.id])).digest('hex');
  }

  async destinations(client, rows) {
    const targets = new Map(Array.from(this.discover.conversations(client, 'send_message'), target => [target.id, target]));
    const probes = new Map();
    // Review needs the panel, so an inbox is offered only while its settings accept messages.
    const policies = new Map();
    const accepts = ({ tab, provider }) => {
      const key = tab.id + ' ' + provider;
      if (!policies.has(key)) policies.set(key, this.policy(tab, provider).catch(() => 'unknown'));
      return policies.get(key).then(policy => policy === 'accept');
    };
    await Promise.all(rows.map(async item => {
      const target = targets.get(item.id);
      const reason = !target ? 'not_permitted' : isCaller(client, target) ? 'self' : this.blocked(target);
      if (reason) {
        item.destinationUnavailable = reason;
        return;
      }
      const frame = await this.inspect(target, probes).catch(() => null);
      const named = this.namedInbox(client, target);
      const anchor = named && await accepts(target) ? named : frame;
      const address = anchor && this.address(target, anchor);
      if (!address) {
        item.destinationUnavailable = mcpOf(target.provider).delivery.send && !this.link(target) ? 'restart_tab' : 'not_shown';
        return;
      }
      item.destination = address;
      item.shownInTab = !!frame;
      this.addresses.set(address, target.id);
      if (this.addresses.size > 4096) this.addresses.delete(this.addresses.keys().next().value);
    }));
    if (JSON.stringify(this.current(client)) !== JSON.stringify(client)) return [];
    return rows;
  }

  tool(client) {
    return { name: 'send_message', inputSchema, valid,
      description: 'Send machine output once to a listed destination. Reuse the requestId and arguments to check status. Claude needs user review only when its settings hold or refuse messages from other sessions. Never use this for approvals.',
      run: args => this.send(client, args) };
  }

  async send(client, args) {
    // The conversations of an agent share its client: each keeps its own request IDs.
    const key = JSON.stringify([client.id, client.tokenHash, client.parent?.folder, client.parent?.conversation, args.requestId]);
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
    // The current grant can still hold work in progress. What may be started is in `client`.
    const granted = candidate && client.workspaces.some(scope => scope.folder === candidate.tab.folder);
    if (!granted || isCaller(client, candidate) || candidate.tab.server !== 'running') return this.finish(entry, 'unavailable');
    const named = this.namedInbox(this.current(client), candidate);
    const anchor = named && this.address(candidate, named) === args.destination ? named
      : await this.inspect(candidate).catch(() => null);
    const target = anchor && this.find(client, candidate.id);
    if (!target || this.address(target, anchor) !== args.destination) return this.finish(entry, 'unavailable');
    entry.target = target.id;
    const reason = this.blocked(target);
    if (reason) return this.finish(entry, sendStatus(reason));
    return this.dispatch(entry, client, args, target, anchor);
  }

  // `anchor`: what the destination is bound to (address): the panel in view, or the inbox.
  async dispatch(entry, client, args, target, anchor) {
    const { tab, row } = target;
    const delivery = mcpOf(target.provider)?.delivery;
    if (!delivery) return this.finish(entry, 'unavailable');
    entry.agent = target.provider;
    const content = { source: 'Worktabs agent', client: client.id, message: args.message };
    if (delivery.send) {
      entry.status = 'pending';
      const result = await delivery.send(this.link(target), content, target).catch(() => ({ status: 'uncertain' }));
      return this.finish(entry, result.status, result.turn);
    }
    // One message at a time waits for a session: to be reviewed, or to show up in its transcript.
    if (this.inbox.has(row.id)) return this.finish(entry, 'busy');
    const inbox = this.inboxFor(target);
    if (inbox) {
      const policy = await this.policy(tab, entry.agent).catch(() => 'unknown');
      // While the settings were read, another request may have taken the session, or the tab,
      // its conversation or the grant may have changed: check them all again.
      if (this.inbox.has(row.id)) return this.finish(entry, 'busy');
      const now = this.find(client, target.id);
      if (!now || now.tab !== tab || now.tab.server !== 'running' || this.address(now, anchor) !== args.destination) {
        return this.finish(entry, 'unavailable');
      }
      const reason = this.blocked(now);
      if (reason) return this.finish(entry, sendStatus(reason));
      // The title or the read access may have changed as well.
      const byTitle = anchor === inbox;
      if (byTitle && this.namedInbox(this.current(client), now) !== inbox) return this.finish(entry, 'unavailable');
      if (policy === 'accept' && this.inboxFor(now) === inbox) return this.post(entry, client, content, now, inbox);
      // No panel to review it in. Listing again gives a destination bound to the panel in view.
      if (byTitle) return this.finish(entry, 'unavailable');
      target = now;
    }
    if (eligible(target)) return this.finish(entry, eligible(target));
    Object.assign(entry, { client, content, frame: anchor, destination: args.destination, session: row.id, tabId: tab.id,
      status: 'review_required', timer: setTimeout(() => this.finish(entry, entry.status === 'uncertain' ? 'uncertain' : 'expired'), 300000) });
    this.inbox.set(row.id, entry);
    this.changed();
    return { status: entry.status };
  }

  // Nothing to review: the message goes to the session's inbox, and its receipt is the
  // transcript record that carries the marker.
  async post(entry, client, content, target, inbox) {
    const { tab, row } = target;
    // A parent report checks that the parent's turn is still the one it was queued for.
    if (entry.current && !entry.current()) return this.finish(entry, 'unavailable');
    const marker = crypto.randomUUID();
    Object.assign(entry, { client, content, marker, via: 'inbox', session: row.id, tabId: tab.id, status: 'pending',
      timer: setTimeout(() => this.finish(entry, 'uncertain'), this.wait) });
    this.inbox.set(row.id, entry);
    this.changed();
    try {
      await mcpOf(entry.agent).delivery.post(this.inboxes.get(entry.agent), inbox, content, marker);
    } catch {
      // The lines were never written, so the message did not arrive.
      if (entry.status === 'pending' && this.inbox.get(row.id) === entry) return this.finish(entry, 'unavailable');
    }
    return { status: entry.status };
  }

  // Peer records from a Claude transcript (claude-observer.js).
  observePeer(session, records) {
    for (const entry of this.inbox.values()) {
      if (entry.via !== 'inbox' || entry.status !== 'pending' || session.tabId !== entry.tabId) continue;
      // An idle session records the message as a user prompt that starts a turn. A busy one
      // absorbs it into the running turn as a queued_command attachment without a promptId.
      const record = records.find(item => item.sessionId === entry.session &&
        JSON.stringify(item.message?.content ?? item.attachment?.prompt ?? '').includes(entry.marker));
      if (!record) continue;
      this.keep(entry);
      const turn = typeof record.promptId === 'string' ? record.promptId
        : record.attachment && typeof session.turnId === 'string' ? session.turnId : undefined;
      this.finish(entry, 'delivered', turn);
    }
  }

  keep(entry) {
    const list = this.delivered.get(entry.session) || [];
    list.push({ tabId: entry.tabId, agent: entry.agent, client: entry.client.id, message: entry.content.message, at: Date.now(), seen: false });
    this.delivered.set(entry.session, list.slice(-20));
    if (this.delivered.size > 256) this.delivered.delete(this.delivered.keys().next().value);
  }

  // Unread messages that reached a session through its inbox.
  unread(tabId, session) {
    return (this.delivered.get(session) || []).some(item => item.tabId === tabId && !item.seen);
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
      for (const name of ['timer', 'frame', 'content', 'client', 'marker']) delete entry[name];
      this.changed();
    }
    return { status };
  }

  async checked(entry) {
    await this.settled();
    if (this.inbox.get(entry.session) !== entry) return;
    const before = this.find(entry.client, entry.target);
    if (!before || eligible(before)) return;
    const frame = await this.inspect(before).catch(() => null);
    if (!frame || this.inbox.get(entry.session) !== entry || frame !== entry.frame) return;
    const target = this.find(entry.client, entry.target);
    if (target && !eligible(target) && this.address(target, frame) === entry.destination &&
        (!entry.current || entry.current())) return target;
  }

  // Shows what reached a session through its inbox, since its panel does not.
  async show(tabId, session) {
    const items = (this.delivered.get(session) || []).filter(item => item.tabId === tabId);
    if (!items.length) return;
    const unread = items.filter(item => !item.seen);
    for (const item of items) item.seen = true;
    this.changed();
    const shown = (unread.length ? unread : items.slice(-1)).map(item =>
      t('From {client} through Worktabs:\n{message}', { client: item.client, message: item.message }));
    await this.ask({
      type: 'info', message: mcpOf(items[0].agent).delivery.words.taken(),
      detail: shown.join('\n\n'), buttons: [t('OK')], defaultId: 0, cancelId: 0,
    });
  }

  async review(tabId, session) {
    const entry = this.inbox.get(session);
    if (!entry && this.unread(tabId, session)) return this.show(tabId, session);
    if (!entry || entry.tabId !== tabId || entry.reviewing || !['review_required', 'awaiting_prompt'].includes(entry.status)) return;
    entry.reviewing = true;
    entry.status = 'review_required';
    const target = await this.checked(entry);
    if (!target) return this.finish(entry, 'unavailable');
    const { words } = mcpOf(entry.agent).delivery;
    const { response } = await this.ask({
      type: 'question', message: words.attach({ workspace: target.workspace.alias }),
      detail: words.context({ client: entry.client.id, message: entry.content.message }),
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

module.exports = { Delivery, sameFolder, eligible, irreversible, plainText };
