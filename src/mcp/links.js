// A local code-server launch gets its own capability. The wrapper opens
// the response stream, so Worktabs never dials a client-supplied address.
// In WSL the distribution's agent holds that stream for the app (wsl-agent.js
// relayDelivery), which reaches it through open() and receipt().
const crypto = require('node:crypto');

/**
 * @typedef {{ write: (command: { until: number, [key: string]: unknown }) => void, end: () => void, closed: () => boolean }} Stream
 *   A wrapper's open delivery stream: an HTTP response here, or one the WSL agent holds. A
 *   command's until is this machine's time; the agent turns it into the distribution's, whose
 *   clock can differ.
 */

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
    const key = req.headers['x-delivery-key'];
    if (!this.authorized(tabId, proc, key)) return res.writeHead(404).end();
    req.resume();
    if (req.url === '/receipt') {
      this.receipt(tabId, proc, key, req.headers['x-delivery-id'], req.headers['x-delivery-status'], req.headers['x-delivery-turn'],
        req.headers['x-delivery-thread']);
      return res.writeHead(204).end();
    }
    const link = this.open(tabId, proc, key, { write: command => res.write(JSON.stringify(command) + '\n'), end: () => res.end(),
      closed: () => res.destroyed || res.writableEnded });
    if (!link) return res.writeHead(409).end();
    res.once('close', link.close);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    res.flushHeaders();
    this.connected?.();
  }

  authorized(tabId, proc, key) {
    const run = this.runs.get(tabId);
    return !!proc && !!run && typeof key === 'string' && run.key === key;
  }

  // A receipt from the wrapper of `proc`, which names its delivery key. False when the key is not
  // the tab's.
  receipt(tabId, proc, key, id, status, turn, thread) {
    if (!this.authorized(tabId, proc, key)) return false;
    this.runs.get(tabId).links.get(proc)?.receipt(id, status, turn, thread);
    return true;
  }

  /**
   * Links the delivery stream of the wrapper of `proc`, which names its delivery key. Null when
   * the key is not the tab's, or that wrapper has a stream already. The caller calls the link's
   * close when the stream closes, and connected once it is open.
   * @param {string} tabId @param {string | null} proc @param {unknown} key @param {Stream} stream
   */
  open(tabId, proc, key, stream) {
    if (!this.authorized(tabId, proc, key)) return null;
    const run = this.runs.get(tabId);
    if (run.links.has(proc)) return null;
    const pending = new Map();
    const link = {
      id: crypto.randomUUID(),
      send: command => new Promise(resolve => {
        if (stream.closed() || run.links.get(proc) !== link) return resolve({ status: 'unavailable' });
        const id = crypto.randomUUID();
        const timer = setTimeout(() => finish({ status: 'uncertain' }), 10000);
        function finish(result) {
          clearTimeout(timer);
          pending.delete(id);
          resolve(result);
        }
        pending.set(id, finish);
        stream.write({ ...command, id, until: Date.now() + 3000 });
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
        stream.end();
      },
    };
    run.links.set(proc, link);
    return link;
  }
}

module.exports = { DeliveryLinks };
