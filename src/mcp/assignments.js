const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { addWorktree, mainWorktree, planCheckout, repoRoot, currentBranch } = require('../repos/worktrees');
const { sameFolder, irreversible } = require('./delivery');
const { Replies } = require('./replies');
const { Ledger, digest } = require('./ledger');
const { inboxText } = require('./claude-inbox');
const { withParent } = require('./agent-tokens');
const { branchName } = require('./grants');
const { parseWslPath } = require('../wsl/wsl');

const id = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' };
const request = { requestId: id, workspace: id };
// How many worktrees one turn of an agent's conversation may create: enough to fan work out, not
// enough for a loop to fill the disk with checkouts.
const branchesPerTurn = 5;

function operation(name, description, properties, run) {
  const required = Object.keys(properties);
  const valid = args => Object.keys(args).length === required.length && required.every(key => {
    const value = args[key], rule = properties[key];
    if (typeof value !== 'string') return false;
    if (rule.pattern) return new RegExp(rule.pattern).test(value);
    if (rule.enum) return rule.enum.includes(value);
    return value.trim().length > 0 && value.length <= rule.maxLength && !value.includes('\0');
  });
  return { name, description, inputSchema: { type: 'object', properties, additionalProperties: false, required }, valid, run };
}

// No remote paths, aliases through links, or resolving a user-supplied path.
// Check again at the point where a draft is put into the editor.
function local(folder) {
  if (!folder || path.resolve(folder) !== folder || /^[\\/]{2}/.test(folder)) return false;
  try { return fs.statSync(folder).isDirectory() && sameFolder(fs.realpathSync.native(folder), folder); }
  catch { return false; }
}

// A parent its report can reach: a local folder, or a Claude Code conversation in a WSL folder.
function reachable(parent) {
  return local(parent.tab.folder) || (parent.provider === 'claude' && !!parseWslPath(parent.tab.folder));
}

function selector(target) {
  return target.provider + ':' + (target.row.threadId || target.row.id);
}

function identity(target) {
  return digest(target.tab.folder, selector(target));
}

function scopeKey(scope, client) {
  // An agent's scopes are the open folders, whose aliases change as folders with the same name
  // open and close: its assignments follow the folder.
  if (client?.agent) return digest('folder', scope.folder);
  return digest(scope.alias, scope.folder, scope.checkout?.repository, scope.checkout?.branch);
}

function ownerKey(client) {
  const { parent } = client;
  // An agent's parent is a conversation in a folder, whatever alias that folder has now.
  if (client.agent) return digest(client.id, 'folder', parent.folder, parent.conversation);
  return digest(client.id, parent.workspace, parent.conversation);
}

// A conversation title from an assignment: its first line, shortened.
function titleOf(text) {
  const line = text.split('\n').map(part => part.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
  return line.length > 80 ? line.slice(0, 79).trimEnd() + '…' : line;
}

class Assignments {
  // `timing`: how long a new Claude conversation's start must be quiet before its inbox is taken,
  // how long to wait for one at most, and how long the posted assignment may take to show up in
  // its transcript.
  constructor({ file, delivery, tabs, sessions, runtime, timing = { quiet: 1500, limit: 30000, confirm: 300000 } }) {
    this.timing = timing;
    this.ledger = new Ledger(file);
    this.delivery = delivery;
    this.discover = delivery.discover;
    this.tabs = tabs;
    this.sessions = sessions;
    this.runtime = runtime;
    this.pending = new Map();
    // The parent an agent's conversation asked from, by ledger key (agent-tokens.js). Only memory
    // holds it: the ledger keeps digests, and an agent's client is new in each run anyway.
    /** @type {Map<string, { folder: string, conversation: string }>} */
    this.callers = new Map();
    this.replies = new Replies(this, identity);
  }

  tools(client) {
    // An agent lists its tools before any conversation calls them: Codex when its app-server
    // starts, Claude Code possibly before its hooks name the conversation. Each call finds its
    // parent (agent-tokens.js callerOf), and is unavailable without one.
    if (!client.parent && !client.agent) return [];
    const allowed = name => client.workspaces.some(scope => scope.actions.includes(name));
    const tools = [];
    if (allowed('create_worktree')) tools.push(client.agent ? operation('create_worktree',
      'Create a new branch, and its worktree next to a listed repository, from the default branch. Opens its tab without focusing it; the result has the new workspace alias for start_conversation. Reuse the request ID on retry.',
      { requestId: id, repository: id, branch: { type: 'string', pattern: branchName.source } },
      args => this.start(client, 'create_worktree', args)) : operation('create_worktree',
      'Create the exact new branch and worktree configured for the destination alias. Reuse the request ID on retry.',
      request, args => this.start(client, 'create_worktree', args)));
    if (allowed('start_conversation')) tools.push(operation('start_conversation',
      'Open a new conversation with an attributed first message. Claude receives it as a message from another session; Codex starts a new thread with it. When that cannot happen, as for a Claude whose settings hold those messages, the target gets a draft a human submits. Repeat the same request for its actual conversation reference.',
      { ...request, provider: { type: 'string', enum: ['codex', 'claude'] }, message: { type: 'string', minLength: 1, maxLength: 4096 } },
      args => this.start(client, 'start_conversation', args)));
    if (allowed('return_events')) tools.push(operation('cancel_assignment',
      'Stop tracking an assignment and suppress its unsent report. Does not interrupt the provider or undo work.',
      { requestId: id }, ({ requestId }) => this.cancel(client, requestId)));
    return tools;
  }

  cancel(client, requestId) {
    if (!client.parent) return { status: 'unavailable' };
    const entry = this.ledger.entries.get(digest(ownerKey(client), requestId));
    if (!entry?.returns || !this.replies.client(entry) || !this.access(client, entry)) return { status: 'unavailable' };
    if (entry.reply?.state === 'sending') {
      const pending = [...this.delivery.inbox.values()].find(item => item.assignment === entry.id);
      if (!pending || irreversible(pending)) return { status: 'sending' };
      this.delivery.finish(pending, 'cancelled');
    }
    if (!['delivered', 'uncertain'].includes(entry.reply?.state)) {
      delete entry.reply;
      this.finish(entry, 'cancelled');
    }
    return this.result(client, entry);
  }

  // The client as its assignment's parent conversation saw it.
  owner(client, entry) {
    return client.agent ? withParent(client, this.callers.get(entry.key)) : client;
  }

  parent(client) {
    return [...this.discover.conversations(client, 'list_conversations')].find(target =>
      target.workspace.alias === client.parent.workspace && selector(target) === client.parent.conversation);
  }

  access(client, entry) {
    return this.authorized(this.delivery.current(client), entry);
  }

  authorized(current, entry) {
    if (!current?.parent || ownerKey(current) !== entry.owner) return;
    const scope = current.workspaces.find(s => (current.agent ? scopeKey(s, current) === entry.scope : s.alias === entry.alias) &&
      s.actions.includes(entry.action));
    if (!scope || scopeKey(scope, current) !== entry.scope || (entry.provider && !scope.providers?.includes(entry.provider))) return;
    const root = current.workspaces.find(s => s.alias === current.parent.workspace);
    if (!root || digest(root.folder, current.parent.conversation) !== entry.parent) return;
    return { scope, current };
  }

  result(client, entry) {
    const access = this.access(client, entry);
    if (!access) return { status: 'unavailable' };
    const { current } = access;
    // A worktree an agent named is its own workspace once its tab is open.
    const workspace = entry.created
      ? [...this.discover.workspaces(current, 'list_workspaces')].find(item => digest(item.tab.folder) === entry.created)
      : [...this.discover.workspaces(current, entry.action)].find(item =>
        current.agent ? scopeKey(item.scope, current) === entry.scope : item.workspace.alias === entry.alias);
    const target = entry.child && [...this.discover.conversations(current, entry.action)].find(t => identity(t) === entry.child);
    return { assignment: entry.id, status: this.ledger.failed ? 'storage_error' : entry.status,
      ...(entry.returns ? { reply: entry.reply?.state || (entry.status === 'started' ? 'waiting' : null) } : {}),
      workspace: workspace?.workspace.id || null, ...(entry.created ? { alias: workspace?.workspace.alias || null } : {}),
      conversation: target?.id || null };
  }

  async start(client, action, args) {
    if (!client.parent) return { status: 'unavailable' };
    const owner = ownerKey(client);
    const key = digest(owner, args.requestId);
    // A branch an agent names is part of its request. Requests without one keep their old digest.
    const hash = digest(action, args.workspace, args.provider, args.message, ...(args.branch === undefined ? [] : [args.repository, args.branch]));
    const existing = this.ledger.entries.get(key);
    if (existing) return existing.hash === hash ? this.result(client, existing) : { status: 'conflict' };
    const scope = client.workspaces.find(s => s.alias === (args.repository ?? args.workspace) && s.actions.includes(action));
    const parent = this.parent(client);
    // The parent runs on this machine, or is a Claude Code conversation in WSL, whose report the
    // distribution's agent delivers. Codex in WSL cannot be reached yet.
    if (!scope || !parent?.live.owner || !parent.live.turnId || parent.tab.server !== 'running' ||
        !sameFolder(parent.row.cwd, parent.tab.folder) || !reachable(parent)) return { status: 'unavailable' };
    if (args.provider && (!scope.providers?.includes(args.provider) || !this.runtime.providers().includes(args.provider))) {
      return { status: 'unsupported_provider' };
    }
    const entry = { key, hash, owner, action, alias: scope.alias, scope: scopeKey(scope, client), provider: args.provider,
      id: crypto.randomUUID(), parent: identity(parent), parentTurn: digest(parent.live.turnId) };
    if (client.agent && action === 'create_worktree' && [...this.ledger.entries.values()].filter(other => other.owner === owner &&
        other.action === action && other.parentTurn === entry.parentTurn && !['unavailable', 'branch_unavailable'].includes(other.status)).length >= branchesPerTurn) {
      return { status: 'limit' };
    }
    if (client.agent) this.callers.set(key, { folder: client.parent.folder, conversation: client.parent.conversation });
    const refuse = () => {
      this.callers.delete(key);
      return { status: 'unavailable' };
    };
    if (args.provider && scope.actions.includes('return_events')) {
      entry.returns = digest(client.tokenHash);
      if (!this.replies.client(entry)) return refuse();
    }
    const valid = () => {
      if (entry.status === 'cancelled') return false;
      if (entry.returns && !this.replies.client(entry)) return false;
      const access = this.access(client, entry);
      const live = access && this.parent(access.current);
      if (args.provider && !this.runtime.providers().includes(args.provider)) return false;
      if (!live || live.tab.server !== 'running' || !sameFolder(live.row.cwd, live.tab.folder)) return false;
      return live?.id === parent.id && live.live.owner === parent.live.owner && digest(live.live.turnId) === entry.parentTurn;
    };
    if (!valid()) return refuse();
    const create = action === 'create_worktree';
    if (!this.ledger.save(entry, { status: create ? 'creating' : 'opening' })) return { status: 'storage_error' };
    try {
      if (create && client.agent) await this.branch(client, scope, entry, valid, args.branch);
      else if (create) await this.checkout(client, scope, entry, valid);
      else await this.open(client, scope, entry, valid, args.message);
    } catch {
      // A failed command can leave a branch, tab or draft behind.
      if (['opening', 'creating'].includes(entry.status)) this.finish(entry, 'inspect_target');
    }
    return this.result(client, entry);
  }

  finish(entry, status) {
    // A Git check or draft operation can finish after cancellation.
    if (entry.status === 'cancelled') return;
    clearTimeout(this.pending.get(entry.id)?.timer);
    this.pending.delete(entry.id);
    this.ledger.save(entry, { status });
  }

  async checkout(client, scope, entry, valid) {
    const { repository, branch } = scope.checkout;
    const root = client.workspaces.find(s => s.alias === repository && s.actions.includes('list_workspaces'));
    if (!root || !local(root.folder) || !sameFolder(await mainWorktree(root.folder), root.folder) ||
        !sameFolder(await repoRoot(root.folder), root.folder)) return this.finish(entry, 'unavailable');
    const guard = plan => {
      const access = this.access(client, entry);
      return valid() && access?.current.workspaces.some(s => s.alias === repository && s.folder === root.folder &&
        s.actions.includes('list_workspaces')) && local(root.folder) && plan.from === 'new' &&
        plan.branch === branch && plan.folder === scope.folder && !fs.lstatSync(scope.folder, { throwIfNoEntry: false });
    };
    const created = await addWorktree(root.folder, branch, null, guard);
    this.finish(entry, 'created');
    this.runtime.refresh(root.folder, created.folder);
  }

  // A branch an agent names, from a repository it may list. Worktabs picks the folder, as for a
  // worktree added from the side bar, and refuses a branch or folder that exists. Only the
  // folder's digest is kept. Its tab opens, so that the agent can start a conversation there.
  async branch(client, scope, entry, valid, wanted) {
    const root = scope.folder;
    if (!local(root) || !sameFolder(await mainWorktree(root), root) || !sameFolder(await repoRoot(root), root)) {
      return this.finish(entry, 'unavailable');
    }
    const plan = await planCheckout(root, wanted).catch(() => null);
    if (!plan?.branch || plan.from !== 'new' || plan.branch !== wanted) return this.finish(entry, 'branch_unavailable');
    const guard = next => valid() && this.access(client, entry)?.scope.folder === root && local(root) &&
      next.from === 'new' && next.branch === wanted && next.folder === plan.folder &&
      !fs.lstatSync(next.folder, { throwIfNoEntry: false });
    const created = await addWorktree(root, wanted, null, guard);
    entry.created = digest(created.folder);
    this.runtime.refresh(root, created.folder);
    // With exclusions, a tab is granted only once Worktabs knows its repository: the receipt
    // waits for that, so that it has the alias.
    await this.runtime.add(created.folder).catch(() => {});
    this.finish(entry, 'created');
  }

  async open(client, scope, entry, valid, message) {
    const { folder } = scope;
    if (!local(folder) || !valid() || !this.runtime.providers().includes(entry.provider)) return this.finish(entry, 'unavailable');
    if (scope.checkout) {
      const root = client.workspaces.find(s => s.alias === scope.checkout.repository);
      if (!root || !local(root.folder) || !sameFolder(await mainWorktree(folder), root.folder) ||
          !sameFolder(await repoRoot(folder), folder) || await currentBranch(folder) !== scope.checkout.branch ||
          !valid() || !local(folder)) return this.finish(entry, 'unavailable');
    }
    // Opening by path may otherwise reuse the wrong case-folded tab ID.
    const previous = this.tabs.get(this.runtime.tabId(folder));
    if ((previous && previous.folder !== folder) || [...this.pending.values()].some(p => p.tab.folder === folder)) {
      return this.finish(entry, 'busy');
    }
    const tab = this.runtime.open(folder, entry.provider);
    if (!tab || tab.folder !== folder) return this.finish(entry, 'unavailable');
    const active = () => this.tabs.get(tab.id) === tab && valid() && local(folder) &&
      this.runtime.providers().includes(entry.provider);
    const text = message.replace(/\r\n/g, '\n').trim();
    // Codex renders newlines as paragraphs and can submit different spacing.
    // Quote multiline content so the reviewed draft has an exact fingerprint.
    const body = entry.provider === 'codex' && /[\r\n]/.test(text) ? JSON.stringify(text) : text;
    const instruction = entry.returns
      ? 'Reply with one line "Worktabs ' + entry.id + ' result: your summary" (max 512 characters). Use question or failure instead of result when needed. '
      : '';
    const prompt = '[Worktabs assignment ' + entry.id + ' from ' + client.id + '] ' + instruction + body;
    const pending = { entry, tab, client, timer: null, after: this.sessions.seq, fingerprint: digest(prompt), active, title: titleOf(text) };
    this.pending.set(entry.id, pending);
    const current = () => this.pending.get(entry.id) === pending && active();
    if (entry.provider === 'claude' && this.delivery.claude && await this.inboxStart(entry, pending, prompt, current)) return;
    if (entry.provider === 'codex' && this.runtime.showCodex && await this.codexStart(entry, pending, prompt, current)) return;
    if (entry.status !== 'opening') return;
    const opened = await this.runtime.first(tab, prompt, entry.provider, current);
    if (entry.status !== 'opening') return;
    if (!opened || !current()) return this.finish(entry, 'inspect_target');
    pending.timer = setTimeout(() => this.finish(entry, 'interrupted'), 30 * 60 * 1000);
    pending.timer.unref();
    this.ledger.save(entry, { status: 'review_required' });
  }

  // A Claude child gets its assignment through the inbox of a new, empty conversation, so nobody
  // has to submit a draft. Resolves false to fall back to the draft: when the folder's settings
  // hold or refuse messages from other sessions, no new conversation turns up, or nothing could
  // be written to its inbox. Only a conversation that started fresh after the request counts: a
  // resumed one has a history the assignment was not meant to see.
  async inboxStart(entry, pending, prompt, current) {
    const { tab, client } = pending;
    const claude = this.delivery.claude;
    if (await this.delivery.policy(tab.folder).catch(() => 'unknown') !== 'accept' || !current()) return false;
    const known = new Set([...this.sessions.sessions.keys(), ...claude.sessions.keys()]);
    const arrivals = [];
    const listen = (tabId, proc, session, source) => {
      if (tabId === tab.id && source === 'startup' && !known.has(session)) arrivals.push({ proc, session, at: Date.now() });
    };
    claude.on('session', listen);
    let chosen = null;
    try {
      const opened = await this.runtime.fresh(tab, current);
      if (opened === null) {
        this.finish(entry, 'inspect_target');
        return true;
      }
      if (!opened) return false;
      // The chat of a tab just opened can start an empty conversation of its own as well. The one
      // asked for starts last.
      for (const end = Date.now() + this.timing.limit; current() && Date.now() < end;) {
        const last = arrivals.at(-1);
        if (last && Date.now() - last.at >= this.timing.quiet) { chosen = last; break; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } finally {
      claude.off('session', listen);
    }
    if (!chosen || !current() || entry.status !== 'opening') return false;
    const inbox = claude.get(chosen.session, tab.id, chosen.proc);
    if (!inbox || this.sessions.sessions.get(chosen.session)?.turnId) return false;
    Object.assign(pending, { session: chosen.session, proc: chosen.proc, marker: crypto.randomUUID() });
    try {
      await claude.post(inbox, inboxText({ source: 'Worktabs assignment', client: client.id, message: prompt }, pending.marker));
    } catch {
      delete pending.marker;
      return false;
    }
    // The transcript may have confirmed it already.
    if (entry.status !== 'opening') return true;
    pending.timer = setTimeout(() => this.finish(entry, 'inspect_target'), this.timing.confirm);
    pending.timer.unref();
    this.ledger.save(entry, { status: 'pending' });
    return true;
  }

  // A Codex child starts in a new thread that its wrapper opens (codex-delivery.js), with the
  // assignment as its first message, so nobody has to submit a draft. Resolves false to fall back
  // to the draft: when the tab's Codex is not connected to Worktabs, as with a wrapper from before
  // this version or more than one Codex process, or when nothing could start.
  async codexStart(entry, pending, prompt, current) {
    const { tab } = pending;
    const shown = await this.runtime.showCodex(tab, current);
    if (shown === null) {
      this.finish(entry, 'inspect_target');
      return true;
    }
    if (!shown) return false;
    let found = null;
    for (const end = Date.now() + this.timing.limit; current() && Date.now() < end;) {
      const links = this.delivery.links.runs.get(tab.id)?.links;
      if (links && links.size > 1) return false;
      if (links?.size === 1) {
        found = [...links][0];
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!found || !current() || entry.status !== 'opening') return false;
    const [proc, link] = found;
    const result = await link.send({ type: 'start', cwd: tab.folder, text: prompt, title: pending.title });
    if (entry.status !== 'opening') {
      // Its prompt can turn up before the receipt and start the assignment first: show it all the same.
      if (entry.status === 'started' && result.status === 'delivered' && result.thread) this.runtime.reveal?.(tab, result.thread);
      return true;
    }
    if (['unavailable', 'busy'].includes(result.status)) return false;
    // It may have started: a draft could start the same work twice.
    if (result.status !== 'delivered' || !result.thread || !current()) {
      this.finish(entry, 'inspect_target');
      return true;
    }
    // The conversation store keys a Codex thread by its tab as well.
    Object.assign(pending, { session: `codex:${tab.id}:${result.thread}`, proc, turn: result.turn, direct: true });
    this.runtime.reveal?.(tab, result.thread);
    this.claim(pending);
    if (entry.status !== 'opening') return true;
    pending.timer = setTimeout(() => this.finish(entry, 'inspect_target'), this.timing.confirm);
    pending.timer.unref();
    this.ledger.save(entry, { status: 'pending' });
    return true;
  }

  // The thread of a Codex start turns up in the tab's conversations a little after its receipt.
  changed(tabId) {
    for (const pending of this.pending.values()) if (pending.direct && pending.tab.id === tabId) this.claim(pending);
  }

  // Peer records from a Claude transcript (claude-observer.js): the one with an assignment's
  // marker shows that its conversation took it.
  observePeer(session, records) {
    for (const pending of this.pending.values()) {
      if (!pending.marker || pending.turn || session.tabId !== pending.tab.id) continue;
      const record = records.find(record => record.sessionId === pending.session &&
        JSON.stringify(record.message?.content ?? record.attachment?.prompt ?? '').includes(pending.marker));
      if (!record) continue;
      // A message read mid-turn joins the turn that was running.
      pending.turn = record.promptId ?? session.turnId;
      this.claim(pending);
    }
  }

  // The end of a turn in the conversation an assignment was sent to, kept until the transcript
  // confirms the assignment: a quick child can report before that.
  ended(tabId, session, proc, turn, outcome, text) {
    for (const pending of this.pending.values()) {
      if ((pending.marker || pending.direct) && pending.tab.id === tabId && pending.session === session && pending.proc === proc) {
        pending.ended = [tabId, session, proc, turn, outcome, text];
      }
    }
  }

  // The assignment starts with the turn its message started in that conversation, as a submitted
  // draft would. Until that turn is the conversation's current one, it waits: another turn there
  // is not the assignment's.
  claim(pending) {
    const { entry, tab, client, after, active } = pending;
    if (!pending.turn || this.pending.get(entry.id) !== pending) return;
    const target = [...this.discover.conversations(client, entry.action)].find(t => t.tab === tab && t.row.id === pending.session);
    if (!target || !active() || target.live.seq <= after || target.live.owner !== pending.proc ||
        target.live.turnId !== pending.turn || target.provider !== entry.provider || !sameFolder(target.row.cwd, tab.folder)) return;
    entry.child = identity(target);
    entry.childTurn = digest(target.live.turnId);
    this.finish(entry, 'started');
    // Replies checks that the turn is still the conversation's current one. No session change
    // follows to schedule the delivery.
    if (pending.ended && digest(pending.ended[3]) === entry.childTurn) {
      this.replies.capture(...pending.ended);
      this.replies.schedule();
    }
  }

  submitted(tabId, sessionId, proc, prompt) {
    if (!this.pending.size || typeof prompt !== 'string') return;
    for (const pending of this.pending.values()) {
      const { entry, tab, client, after, fingerprint, active } = pending;
      // An assignment sent to an inbox is claimed by its marker, once the turn it started is known;
      // one a Codex wrapper started, by the turn it reported.
      // The prompt of that turn can carry the marker before the transcript does.
      if (pending.marker || pending.direct) {
        if (tab.id !== tabId || pending.session !== sessionId || proc !== pending.proc) continue;
        if (pending.marker && prompt.includes(pending.marker)) pending.turn = this.sessions.sessions.get(sessionId)?.turnId;
        this.claim(pending);
        continue;
      }
      if (tab.id !== tabId || digest(prompt.replace(/\r\n/g, '\n').trim()) !== fingerprint) continue;
      const target = [...this.discover.conversations(client, entry.action)].find(t => t.tab === tab && t.row.id === sessionId);
      if (!target || !active() || target.live.seq <= after || target.live.owner !== proc || !target.live.turnId ||
          target.provider !== entry.provider || !sameFolder(target.row.cwd, tab.folder)) return;
      entry.child = identity(target);
      entry.childTurn = digest(target.live.turnId);
      this.finish(entry, 'started');
    }
  }

  clear(tabId) {
    for (const { tab, entry } of this.pending.values()) if (tab.id === tabId) this.finish(entry, 'interrupted');
  }
}

module.exports = { Assignments, identity, ownerKey };
