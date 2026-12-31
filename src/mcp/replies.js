const { digest } = require('./ledger');
const { eligible, sameFolder } = require('./delivery');

function report(id, outcome, text) {
  if (outcome === 'failed') return 'failure: The provider reported a failed turn.';
  if (outcome !== 'completed' || typeof text !== 'string' || text.length > 580 ||
      /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(text)) return;
  const match = /^Worktabs ([a-f0-9-]{36}) ((?:result|question|failure): (.{1,512}))$/.exec(text);
  if (match && match[1] === id && match[3].trim()) return match[2];
}

// One explicit report per assignment. A successful receipt, never a change
// in sidebar activity, advances sibling assignments to the new parent turn.
class Replies {
  constructor(router, identity) {
    this.router = router;
    this.identity = identity;
    this.delivery = router.delivery;
    this.ledger = router.ledger;
    this.busy = new Set();
    this.closed = false;
  }

  client(entry, config = this.delivery.read()) {
    const found = config?.clients.find(c => digest(c.tokenHash) === entry.returns);
    const client = found && this.router.owner(found, entry);
    if (!client || config.port !== this.delivery.port) return;
    const access = this.router.authorized(client, entry);
    if (access?.scope.actions.includes('return_events') && access.current.workspaces.some(scope =>
      scope.alias === access.current.parent.workspace && scope.actions.includes('send_message'))) return access.current;
  }

  child(client, entry) {
    return [...this.router.discover.conversations(client, 'return_events')].find(t =>
      this.identity(t) === entry.child && sameFolder(t.row.cwd, t.tab.folder));
  }

  capture(tab, session, proc, turn, outcome, text) {
    this.ledger.load();
    const expected = digest(turn);
    for (const entry of this.ledger.entries.values()) {
      if (!entry.returns || entry.status !== 'started' || entry.reply || entry.childTurn !== expected) continue;
      const message = report(entry.id, outcome, text);
      if (!message) continue;
      const client = this.client(entry);
      const child = client && this.child(client, entry);
      if (child?.tab.id !== tab || child.row.id !== session || child.live.owner !== proc || child.live.turnId !== turn) continue;
      const state = this.finished(child, outcome) ? 'queued' : 'finishing';
      this.ledger.save(entry, { reply: { state, outcome, message } });
    }
  }

  finished(child, outcome) {
    const { live, row } = child;
    return live.lastOutcome?.status === outcome && live.lastOutcome.turnId === live.turnId &&
      !row.display.children && live.currentState === 'idle';
  }

  schedule() {
    // The ledger calls this again once it can write.
    if (this.scheduled || this.closed || this.ledger.unsaved) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = null;
      let config;
      for (const entry of this.ledger.entries.values()) {
        if (!['finishing', 'queued'].includes(entry.reply?.state) || this.closed || this.ledger.unsaved) continue;
        if (config === undefined) config = this.delivery.read();
        const client = this.client(entry, config);
        if (!client) {
          this.ledger.save(entry, { reply: { state: 'revoked' } });
          continue;
        }
        if (entry.reply.state === 'finishing') {
          const child = this.child(client, entry);
          if (!child || digest(child.live.turnId) !== entry.childTurn || !this.finished(child, entry.reply.outcome)) continue;
          this.ledger.save(entry, { reply: { ...entry.reply, state: 'queued' } });
        }
        if (this.busy.has(entry.parent)) continue;
        const parent = this.target(entry, client);
        if (parent) {
          this.busy.add(entry.parent);
          this.deliver(entry, parent).catch(() => this.complete(entry, 'uncertain'));
        }
      }
    });
  }

  target(entry, client = this.client(entry)) {
    if (this.closed || entry.status !== 'started') return;
    const target = client && this.router.parent(client);
    const child = client && this.child(client, entry);
    if (child?.live.turnId && digest(child.live.turnId) !== entry.childTurn) return;
    if (target && !eligible(target) && this.identity(target) === entry.parent &&
        digest(target.live.turnId) === entry.parentTurn) return target;
  }

  async deliver(entry, parent) {
    const frame = await this.delivery.inspect(parent).catch(() => null);
    await this.delivery.settled();
    const client = this.client(entry);
    const target = this.target(entry, client);
    const destination = frame && target && this.delivery.address(target, frame);
    if (!destination || parent.id !== target.id || parent.live.owner !== target.live.owner ||
        entry.reply?.state !== 'queued' || !this.ledger.reserve(entry, { reply: { ...entry.reply, state: 'sending' } })) {
      this.busy.delete(entry.parent);
      if (entry.status === 'cancelled') this.schedule();
      return;
    }
    const message = 'Worktabs assignment ' + entry.id + ' ' + entry.reply.message;
    const receipt = {
      assignment: entry.id, target: target.id, current: () => !!this.target(entry),
      complete: (status, turn) => this.complete(entry, status, turn),
    };
    await this.delivery.dispatch(receipt, client, { destination, message }, target, frame);
  }

  complete(entry, status, turn = undefined) {
    this.busy.delete(entry.parent);
    if (entry.reply?.state !== 'sending') return;
    if (status === 'delivered' && !turn) status = 'uncertain';
    if (status === 'delivered') {
      for (const sibling of this.ledger.entries.values()) {
        if (sibling !== entry && sibling.returns && sibling.parent === entry.parent &&
            sibling.parentTurn === entry.parentTurn && sibling.owner === entry.owner && sibling.returns === entry.returns) {
          sibling.parentTurn = digest(turn);
        }
      }
    }
    const state = ['busy', 'unavailable'].includes(status) ? 'queued' : status;
    const reply = ['delivered', 'declined', 'cancelled'].includes(state) ? { state } : { ...entry.reply, state };
    this.ledger.save(entry, { reply });
    if (state !== 'queued') this.schedule();
  }
}

module.exports = { Replies };
