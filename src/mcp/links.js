// A local code-server launch gets its own capability. The wrapper opens
// the response stream, so Worktabs never dials a client-supplied address.
const crypto = require('node:crypto');

class DeliveryLinks {
  constructor() {
    this.connected = null;
    this.runs = new Map();
  }

  prepare(tabId) {
    this.clear(tabId);
    const key = crypto.randomBytes(32).toString('hex');
    this.runs.set(tabId, { key, links: new Map() });
    return key;
  }

  clear(tabId) {
    const run = this.runs.get(tabId);
    this.runs.delete(tabId);
    for (const link of run?.links.values() || []) link.close();
  }

  get(tabId, proc) {
    return this.runs.get(tabId)?.links.get(proc);
  }

  // The authenticated hook listener handles only registration and receipts
  // here. It never takes a message or an approval from this route.
  accept(req, res, tabId, proc) {
    const run = this.runs.get(tabId);
    if (!proc || !run || run.key !== req.headers['x-delivery-key']) return res.writeHead(404).end();
    req.resume();
    if (req.url === '/receipt') {
      const link = run.links.get(proc);
      link?.receipt(req.headers['x-delivery-id'], req.headers['x-delivery-status'], req.headers['x-delivery-turn'],
        req.headers['x-delivery-thread']);
      return res.writeHead(204).end();
    }
    if (run.links.has(proc)) return res.writeHead(409).end();
    const pending = new Map();
    const link = {
      id: crypto.randomUUID(),
      send: command => new Promise(resolve => {
        if (res.destroyed || res.writableEnded || run.links.get(proc) !== link) return resolve({ status: 'unavailable' });
        const id = crypto.randomUUID();
        const timer = setTimeout(() => finish({ status: 'uncertain' }), 10000);
        function finish(result) {
          clearTimeout(timer);
          pending.delete(id);
          resolve(result);
        }
        pending.set(id, finish);
        res.write(JSON.stringify({ ...command, id, until: Date.now() + 3000 }) + '\n');
      }),
      // A started conversation (codex-delivery.js) names its thread as well.
      receipt(id, status, turn, thread) {
        const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
        if (status === 'delivered' && valid(turn)) {
          pending.get(id)?.(valid(thread) ? { status, turn, thread } : { status, turn });
        } else if (['busy', 'unavailable', 'uncertain'].includes(status)) pending.get(id)?.({ status });
      },
      close() {
        if (run.links.get(proc) === link) run.links.delete(proc);
        for (const done of pending.values()) done({ status: 'uncertain' });
        res.end();
      },
    };
    run.links.set(proc, link);
    res.once('close', link.close);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    res.flushHeaders();
    this.connected?.();
  }
}

module.exports = { DeliveryLinks };
