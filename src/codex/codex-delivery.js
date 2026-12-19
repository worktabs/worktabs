// Only the local Worktabs launch can opt in. The extension owns every
// user message and decision. One additional RPC carries tool output; the
// other starts the conversation of an assignment (see start below).
const http = require('node:http');
const { Transform } = require('node:stream');

function createDelivery(observer, write, receipt) {
  const pending = new Map();
  const late = new Set();
  const submitting = new Map();
  const opened = new Map();
  // Threads resumed idle without their turns, until the extension lists the newest one.
  const listing = new Set();
  let partial = false;
  // Writes that waited for the extension to finish a line it had begun on the same stdin.
  const deferred = [];

  function client(message) {
    if (message.method === 'turn/start') submitting.set(message.id, message.params?.threadId);
    observer.client(message);
  }

  function server(message) {
    const { method, params: p, id } = message;
    const own = !method && pending.get(id);
    if (own?.reply) {
      own.reply(message);
      return true;
    }
    if (own) {
      own.answer = message.result?.turn?.id;
      if (!own.answer) own.finish('uncertain');
      else own.check();
      return true;
    }
    // The reply to a start that gave up waiting is ours all the same.
    if (!method && late.delete(id)) return true;
    if (!method && message.error) submitting.delete(id);
    const request = !method && observer.requests.get(id);
    observer.server(message);
    const thread = message.result?.thread;
    if (request && thread && observer.threads.has(thread.id)) {
      // A new wrapper has not seen completion events for historical turns.
      // Trust only a completed turn in an explicit idle resume snapshot. The panel resumes
      // without the turns and lists the newest one separately, before or after this reply.
      const turns = Array.isArray(thread.turns) ? thread.turns : [];
      const bare = request.method === 'thread/resume' && request.excludeTurns && !turns.length;
      const last = bare ? observer.latest.get(thread.id) : turns.at(-1);
      const resumed = request.method === 'thread/resume' && request.threadId === thread.id && thread.status?.type === 'idle';
      const idle = resumed && last?.status === 'completed';
      opened.set(thread.id, idle ? last.id : null);
      // A list from before may be stale: the next one decides.
      if (resumed && bare && !idle) listing.add(thread.id);
      else listing.delete(thread.id);
    }
    if (request?.method === 'thread/turns/list' && listing.delete(request.threadId) && opened.get(request.threadId) === null) {
      const last = observer.latest.get(request.threadId);
      if (last?.status === 'completed') opened.set(request.threadId, last.id);
    }
    if (method === 'turn/started') {
      for (const [key, value] of submitting) if (value === p?.threadId) submitting.delete(key);
    }
    if (method === 'thread/closed' || method === 'thread/archived' || method === 'thread/deleted') {
      opened.delete(p?.threadId);
      listing.delete(p?.threadId);
    }
    if (method === 'turn/started') listing.delete(p?.threadId);
    if (method !== 'item/completed' || p?.item?.type !== 'functionCallOutput') return false;
    for (const task of pending.values()) {
      if (task.threadId !== p.threadId || p.item.name !== 'worktabs_message' ||
          p.item.output !== task.output) continue;
      task.observed = p.turnId;
      task.check();
    }
    return false;
  }

  // A new thread in the folder, with the panel's default permissions (ask before acting, write
  // only in the workspace), and a first turn with the assignment as its message, as the draft
  // would have sent it. Unavailable while nothing can have started: the app then leaves a draft.
  function start({ id, cwd, text, until, title }) {
    if (!Number.isSafeInteger(until) || Date.now() > until || partial || typeof cwd !== 'string' || !cwd ||
        typeof text !== 'string' || !text) return receipt(id, 'unavailable');
    const rpc = 'worktabs-start-' + id;
    let turnRpc = null;
    // A reply that comes after this is not passed on to the extension, which never asked. Without
    // the turn/start sent, nothing runs.
    let send = null;
    const timer = setTimeout(() => {
      // A turn/start still waiting for the line to end is dropped, so nothing runs.
      if (send && deferred.includes(send)) deferred.splice(deferred.indexOf(send), 1);
      else late.add(turnRpc || rpc);
      finish(turnRpc ? 'uncertain' : 'unavailable');
    }, 8000);
    function finish(status, turn = undefined, thread = undefined) {
      const task = pending.get(rpc) || pending.get(turnRpc);
      if (!task) return;
      pending.delete(rpc);
      if (turnRpc) pending.delete(turnRpc);
      clearTimeout(timer);
      receipt(id, status, turn, thread);
    }
    pending.set(rpc, { reply(message) {
      const thread = message.result?.thread?.id;
      if (typeof thread !== 'string' || !thread) return finish('unavailable');
      send = () => {
        pending.delete(rpc);
        turnRpc = rpc + '-turn';
        pending.set(turnRpc, { threadId: thread, reply(answer) {
          const turn = answer.result?.turn?.id;
          finish(turn ? 'delivered' : 'unavailable', turn, thread);
          if (turn) name(thread, rpc + '-name', title);
        } });
        write(JSON.stringify({ id: turnRpc, method: 'turn/start', params: {
          threadId: thread, input: [{ type: 'text', text }],
        } }) + '\n');
      };
      // The extension may have begun a line since thread/start was written.
      if (partial) deferred.push(send);
      else send();
    } });
    write(JSON.stringify({ id: rpc, method: 'thread/start', params: {
      cwd, approvalPolicy: 'on-request', permissions: ':workspace',
    } }) + '\n');
  }

  // Every assignment would otherwise show its first message, which starts the same way, as its
  // title. Named once its turn has started, when Codex has stored the thread. The reply is
  // ours, and a failure leaves the thread as it is.
  function name(threadId, rpc, title) {
    if (typeof title !== 'string' || !title.trim()) return;
    const send = () => {
      late.add(rpc);
      write(JSON.stringify({ id: rpc, method: 'thread/name/set', params: { threadId, name: title.trim().slice(0, 200) } }) + '\n');
    };
    // Like the first turn, it waits for a line the extension has begun.
    if (partial) deferred.push(send);
    else send();
  }

  function dispatch(command) {
    if (command.type === 'start') return start(command);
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

  // The wrapper reports the boundary before the chunk goes on to stdin, so waiting writes go
  // after it, once the current data event is over.
  function boundary(complete) {
    partial = !complete;
    if (complete && deferred.length) queueMicrotask(() => {
      if (!partial) for (const send of deferred.splice(0)) send();
    });
  }

  return { client, server, dispatch, boundary };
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
  const delivery = createDelivery(observer, write, (id, status, turn, thread) => {
    post('/receipt', { 'X-Delivery-Id': id, 'X-Delivery-Status': status, 'X-Delivery-Turn': turn || '',
      'X-Delivery-Thread': thread || '' }, null);
  });
  const channel = post('/deliveries', {}, delivery.dispatch);
  return { ...delivery, close: () => channel.destroy() };
}

module.exports = { createDelivery, serverOutput, connectDelivery };
