// The Codex extension runs this in place of its bundled CLI. Pipes and arguments stay the
// extension's. A local launch can also opt into Worktabs tool output.
// The extension still handles all approvals. When Settings lets Codex use local MCP, the app
// gives the app-server a token at launch (src/mcp/agent-tokens.js). It goes only into Codex's
// environment, with -c overrides that name the variable, and is given back when Codex ends.
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { CodexObserver } = require('./codex-events');

// Protocol lines may split anywhere, including inside a UTF-8 character. Oversized lines are
// still forwarded, but need not be held in memory for observation.
function jsonScanner(onMessage, maxBytes = 4 * 1024 * 1024) {
  let parts = [], length = 0, keep = true;
  return (chunk) => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (keep) {
        length += end - start;
        keep = length <= maxBytes;
        if (keep) parts.push(chunk.subarray(start, end));
        else parts = [];
      }
      if (newline < 0) break;
      if (keep) {
        let value;
        try { value = JSON.parse(Buffer.concat(parts, length).toString('utf8')); } catch {}
        if (value) onMessage(value);
      }
      parts = []; length = 0; keep = true;
      start = newline + 1;
    }
  };
}

// Calls `onLine` with each line of the chunks that is not empty, without its line end. readline
// would also end a line at U+2028 and U+2029, which JSON may hold unescaped.
function lineReader(onLine) {
  let parts = [];
  const flush = () => {
    const line = Buffer.concat(parts).toString('utf8').replace(/\r$/, '');
    parts = [];
    if (line) onLine(line);
  };
  return {
    push(chunk) {
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        parts.push(chunk.subarray(start, end));
        flush();
        start = end + 1;
      }
      parts.push(chunk.subarray(start));
    },
    end: flush,
  };
}

// The variable agent-tokens.js names in the overrides it hands out. This file is copied out with
// only its two neighbours, so it cannot require that module; the tests check that they agree.
const TOKEN_ENV = 'WORKTABS_AGENT_MCP_TOKEN';
// Its key, which proves to the app that Codex's wrapper asks, and Claude Code's. Neither goes on
// to Codex, so nothing Codex runs can ask for either agent's token.
const KEY_ENV = 'WORKTABS_CODEX_MCP_KEY';
const KEY_ENVS = ['WORKTABS_CLAUDE_MCP_KEY', KEY_ENV];

// Posts to a route of the app's hook server. Resolves however it goes, with what `read` makes of
// the answer or null. An answer that breaks off has no 'end', and the request may have no error.
/** @param {string} route @param {object} body @param {string} procId @param {Record<string, string>} [headers]
 *  @param {(res: http.IncomingMessage, resolve: (value?: any) => void) => void} [read] @returns {Promise<any>} */
function post(route, body, procId, headers = {}, read = (res, resolve) => { res.resume(); res.on('close', resolve); }) {
  const { WORKTABS_HOOK_URL: url, WORKTABS_HOOK_TOKEN: token, WORKTABS_TAB_ID: tab } = process.env;
  if (!url || !token || !tab) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = http.request(new URL(route, url), {
      method: 'POST', timeout: 2000,
      headers: { 'Content-Type': 'application/json', 'X-Wrapper-Token': token, 'X-Wrapper-Tab': tab, 'X-Wrapper-Proc': procId, ...headers },
    }, (res) => read(res, resolve));
    req.on('error', () => resolve(null));
    req.on('timeout', () => req.destroy());
    req.end(JSON.stringify(body));
  });
}

// Asks the app for Codex's local MCP token. Resolves with the token and the arguments to put
// before app-server, or null: the agent is off, or the app does not answer in time.
/** @param {string} procId @returns {Promise<{ token: string, args: string[] } | null>} */
function agentToken(procId, route = 'agent-token') {
  return post(route, { agent: 'codex' }, procId, { 'X-Agent-Key': process.env[KEY_ENV] || '' }, (res, resolve) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { if (text.length < 64 * 1024) text += chunk; });
    res.on('end', () => {
      const [value, ...args] = text.split('\n');
      resolve(res.statusCode === 200 && /^[0-9a-f]{64}$/.test(value) ? { token: value, args } : null);
    });
    res.on('error', () => resolve(null));
  });
}

// Keep events ordered while HTTP runs independently of the protocol pipes. Repeated metadata
// for the same thread can be folded when the app is slow, without losing state transitions.
function eventQueue(send) {
  const queue = [];
  let draining = null;
  function push(event) {
    const last = queue[queue.length - 1];
    // Each tool call names its own thread: never folded.
    if (event.threadId && event.type !== 'codex-tool-call' && last?.type !== 'codex-tool-call'
      && last?.threadId === event.threadId && last.state === event.state && last.ended === event.ended
      && last.cwd === event.cwd && last.verifiedTitle === event.verifiedTitle
      && !last.submitted && !event.submitted
      && !last.activityEvent && !event.activityEvent && last.type !== 'codex-progress' && event.type !== 'codex-progress'
      && last.turnId === event.turnId && !last.outcome && !event.outcome && !last.started && !event.started
      && JSON.stringify(last.pending) === JSON.stringify(event.pending)
      && last.reason === event.reason && last.restoreFailed === event.restoreFailed) {
      // A folded thread load still tells the app to read the chat.
      queue[queue.length - 1] = last.loaded ? { ...event, loaded: true } : event;
    }
    else queue.push(event);
    if (!draining) draining = drain();
  }
  async function drain() {
    while (queue.length) await send(queue.shift()).catch(() => {});
    draining = null;
  }
  return { push, flush: () => draining || Promise.resolve() };
}

// The supervisor chooses the binary, account and private socket. A 204
// explicitly indicates a CLI without Unix transport. Errors are not a cue
// to run another copy, which could leave two owners for an active turn.
function serverSocket(ssh, binary, args) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath: ssh.WORKTABS_CODEX_SOCKET, method: 'POST', timeout: 25000,
      headers: { 'X-Wrapper-Token': ssh.WORKTABS_CODEX_TOKEN },
    }, response => {
      let file = '';
      response.on('data', chunk => { file += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode === 204) resolve(null);
        else if (response.statusCode === 200 && path.isAbsolute(file)) resolve(file);
        else reject(new Error('Codex service unavailable'));
      });
    });
    request.on('timeout', () => request.destroy(new Error('Codex startup timed out')));
    request.on('error', reject);
    request.end(JSON.stringify({ binary, args }));
  });
}

// Translate one JSON line per WebSocket message. Codex owns thread/resume
// and pending requests. The bridge never saves or repeats client input.
function bridge(WebSocket, file, input, output, observer) {
  const ws = new WebSocket('ws+unix://' + file + ':/');
  const client = jsonScanner(message => observer.client(message));
  const server = jsonScanner(message => observer.server(message));
  return new Promise(resolve => {
    let code = 1;
    const stop = () => {
      code = 0;
      ws.close();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    const lines = lineReader(line => {
      client(Buffer.from(line + '\n'));
      ws.send(line, error => { if (error) ws.terminate(); });
    });
    const end = () => {
      lines.end();
      stop();
    };
    ws.on('open', () => {
      input.on('data', lines.push);
      input.once('end', end);
      input.on('error', () => ws.terminate());
    });
    ws.on('message', data => {
      const line = Buffer.from(data.toString() + '\n');
      server(line);
      if (!output.write(line)) {
        ws.pause();
        output.once('drain', () => ws.resume());
      }
    });
    ws.on('error', () => ws.terminate());
    ws.once('close', () => {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
      input.removeListener('data', lines.push);
      input.removeListener('end', end);
      resolve(code);
    });
  });
}

async function run({ binary, args, input = process.stdin, output = process.stdout, error = process.stderr,
  send = (event, id) => post('/codex', event, id), deliveryKey = undefined,
  procId = String(process.pid), token = agentToken, ssh = process.env, WebSocket = undefined }) {
  const events = eventQueue((event) => send(event, procId));
  const observer = new CodexObserver(events.push, events.push, !!deliveryKey);
  const watching = args.includes('app-server');
  if (watching && !deliveryKey && ssh.WORKTABS_CODEX_SOCKET && ssh.WORKTABS_CODEX_TOKEN &&
      args.slice(args.indexOf('app-server') + 1).every(arg => arg === '--analytics-default-enabled')) {
    try {
      const file = await serverSocket(ssh, binary, args);
      if (file) {
        const Socket = WebSocket || require(path.join(path.dirname(process.execPath), '..', 'node_modules', 'ws'));
        const code = await bridge(Socket, file, input, output, observer);
        await events.flush();
        return code;
      }
    } catch {
      error.write('Could not connect to the supervised Codex app-server.\n');
      return 1;
    }
  }
  // Only the app-server runs the conversations; other subcommands get no access.
  const mcp = watching ? await token(procId) : null;
  // -c goes before the subcommand, as an option of codex's own.
  const at = args.indexOf('app-server');
  const launch = mcp ? [...args.slice(0, at), ...mcp.args, ...args.slice(at)] : args;
  const env = { ...process.env };
  // Only the token the app gave this launch; never one inherited from another session.
  delete env[TOKEN_ENV];
  delete env.WORKTABS_CODEX_SOCKET;
  delete env.WORKTABS_CODEX_TOKEN;
  for (const name of KEY_ENVS) delete env[name];
  if (mcp) env[TOKEN_ENV] = mcp.token;
  const child = spawn(binary, launch, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  const delivery = watching && deliveryKey ? require('./codex-delivery').connectDelivery(
    deliveryKey, procId, observer, line => child.stdin.write(line), jsonScanner) : null;
  const scan = jsonScanner(msg => delivery ? delivery.client(msg) : observer.client(msg));
  const onClient = chunk => {
    delivery?.boundary(chunk.at(-1) === 10);
    scan(chunk);
  };
  const onServer = jsonScanner((msg) => observer.server(msg));
  if (watching) {
    input.on('data', onClient);
    if (!delivery) child.stdout.on('data', onServer);
  }
  input.pipe(child.stdin);
  const stdout = delivery ? child.stdout.pipe(require('./codex-delivery').serverOutput(delivery.server)) : child.stdout;
  stdout.pipe(output, { end: false });
  child.stderr.pipe(error, { end: false });
  child.stdin.on('error', () => {});
  const stop = () => child.kill();
  const onEnd = () => { if (watching) stop(); };
  input.once('end', onEnd);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return new Promise((resolve) => {
    child.once('error', (err) => { error.write(`${err.message}\n`); });
    child.once('close', async (code) => {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
      input.removeListener('end', onEnd);
      input.removeListener('data', onClient);
      child.stdout.removeListener('data', onServer);
      input.unpipe(child.stdin);
      delivery?.close();
      // The token stops working with Codex.
      if (mcp) await token(procId, 'agent-token/release');
      await events.flush();
      resolve(code ?? 1);
    });
  });
}

if (require.main === module) {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'codex-launch.json'), 'utf8'));
  run({ binary: config.binary, deliveryKey: config.deliveryKey, args: process.argv.slice(2), procId: process.env.WORKTABS_CODEX_PROC_ID || String(process.pid) })
    .then((code) => process.exit(code));
}

module.exports = { KEY_ENVS, TOKEN_ENV, agentToken, eventQueue, jsonScanner, run };
