// Only the local Worktabs launch can opt in. The extension owns every
// user message and decision. The single additional RPC carries tool output.
const http = require('node:http');
const { Transform } = require('node:stream');

function createDelivery(observer, write, receipt) {
  const pending = new Map();
  const submitting = new Map();
  const opened = new Map();
  let partial = false;

  function client(message) {
    if (message.method === 'turn/start') submitting.set(message.id, message.params?.threadId);
    observer.client(message);
  }

  function server(message) {
    const { method, params: p, id } = message;
    const own = !method && pending.get(id);
    if (own) {
      own.answer = message.result?.turn?.id;
      if (!own.answer) own.finish('uncertain');
      else own.check();
      return true;
    }
    if (!method && message.error) submitting.delete(id);
    const request = !method && observer.requests.get(id);
    observer.server(message);
    const thread = message.result?.thread;
    if (request && thread && observer.threads.has(thread.id)) {
      // A new wrapper has not seen completion events for historical turns.
      // Trust only a completed turn in an explicit idle resume snapshot.
      const last = Array.isArray(thread.turns) && thread.turns.at(-1);
      const idle = request.method === 'thread/resume' && request.threadId === thread.id &&
        thread.status?.type === 'idle' && last?.status === 'completed';
      opened.set(thread.id, idle ? last.id : null);
    }
    if (method === 'turn/started') {
      for (const [key, value] of submitting) if (value === p?.threadId) submitting.delete(key);
    }
    if (method === 'thread/closed' || method === 'thread/archived' || method === 'thread/deleted') opened.delete(p?.threadId);
    if (method !== 'item/completed' || p?.item?.type !== 'functionCallOutput') return false;
    for (const task of pending.values()) {
      if (task.threadId !== p.threadId || p.item.name !== 'worktabs_message' ||
          p.item.output !== task.output) continue;
      task.observed = p.turnId;
      task.check();
    }
    return false;
  }

  function dispatch(command) {
    const { id, threadId, turnId, content, until } = command;
    const thread = observer.threads.get(threadId);
    if (!Number.isSafeInteger(until) || !opened.has(threadId) || !thread?.conversation || thread.ephemeral || thread.subagent ||
        thread.turnId !== turnId || Date.now() > until) return receipt(id, 'unavailable');
    const resumed = turnId && opened.get(threadId) === turnId && thread.state === 'idle' && !thread.started;
    if (partial || (!thread.terminal && !resumed) || thread.pending.size || observer.waiting(thread) ||
        [...submitting.values()].includes(threadId) || [...pending.values()].some(task => task.threadId === threadId)) {
      return receipt(id, 'busy');
    }
    const rpc = 'worktabs-' + id;
    const timer = setTimeout(() => finish('uncertain'), 8000);
    function finish(status, turn = undefined) {
      if (!pending.delete(rpc)) return;
      clearTimeout(timer);
      receipt(id, status, turn);
    }
    const output = JSON.stringify({ delivery: id, ...content });
    pending.set(rpc, {
      id, threadId, output, finish,
      check() {
        if (this.observed && this.answer) {
          if (this.observed === this.answer) finish('delivered', this.observed);
          else finish('uncertain');
        }
      },
    });
    write(JSON.stringify({ id: rpc, method: 'turn/start', params: {
      threadId, input: [], toolOutput: { name: 'worktabs_message', output },
    } }) + '\n');
  }

  return { client, server, dispatch, boundary: complete => { partial = !complete; } };
}

// Pass the original bytes through. Consume only our own RPC replies. An
// oversized protocol line streams straight through without buffering it.
function serverOutput(consume) {
  let parts = [], size = 0;
  return new Transform({
    transform(chunk, _, done) {
      for (let offset = 0; offset < chunk.length;) {
        const end = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, end < 0 ? chunk.length : end + 1);
        parts.push(part);
        size += part.length;
        if (size > 4 * 1024 * 1024) {
          for (const piece of parts) this.push(piece);
          parts = [];
        }
        if (end < 0) break;
        if (parts.length) {
          const line = Buffer.concat(parts);
          let value;
          try { value = JSON.parse(line.toString('utf8')); } catch {}
          if (!value || !consume(value)) this.push(line);
        }
        parts = [];
        size = 0;
        offset = end + 1;
      }
      done();
    },
    flush(done) { for (const piece of parts) this.push(piece); done(); },
  });
}

function connectDelivery(key, procId, observer, write, scanner, env = process.env) {
  const { WORKTABS_HOOK_URL: url, WORKTABS_HOOK_TOKEN: token, WORKTABS_TAB_ID: tab } = env;
  if (!key || !url || !token || !tab || new URL(url).hostname !== '127.0.0.1') return null;
  function post(route, extra, receive) {
    const headers = { 'X-Wrapper-Token': token, 'X-Wrapper-Tab': tab, 'X-Wrapper-Proc': procId, 'X-Delivery-Key': key, ...extra };
    const request = http.request(new URL(route, url), { method: 'POST', headers }, res => {
      res.on('error', () => {});
      if (res.statusCode === 200 && receive) res.on('data', scanner(receive));
      else res.resume();
    });
    request.on('error', () => {});
    request.end();
    return request;
  }
  const delivery = createDelivery(observer, write, (id, status, turn) => {
    post('/receipt', { 'X-Delivery-Id': id, 'X-Delivery-Status': status, 'X-Delivery-Turn': turn || '' }, null);
  });
  const channel = post('/deliveries', {}, delivery.dispatch);
  return { ...delivery, close: () => channel.destroy() };
}

module.exports = { createDelivery, serverOutput, connectDelivery };
