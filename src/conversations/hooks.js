// Receives Claude Code hooks and observed Codex app-server state from each tab.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const { ConversationStore, PRIORITY, nextConversation } = require('./conversation-store');
const { nextState } = require('./claude-events');
const { ClaudeObserver } = require('./claude-observer');

const HOOK_EVENTS = [
  'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest',
  'PermissionDenied', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'SubagentStart',
  'SubagentStop', 'Stop', 'StopFailure', 'PreCompact', 'PostCompact', 'InstructionsLoaded',
];
// Events only the harness record takes: they say nothing about a conversation's state, and
// InstructionsLoaded comes before SessionStart, when a new panel has no conversation yet.
const RECORD_ONLY_EVENTS = new Set(['InstructionsLoaded']);

// Loopback HTTP endpoint for the hooks (/hook), for the rate_limit_event lines that
// claude-wrap.exe picks out of claude's output (/usage), and for the helper extension in each
// tab to say where it listens, or that Restricted Mode keeps Codex off (/helper), to have a file shown in File Explorer (/explore) and to
// say that its VS Code's color theme has changed (/theme). The agent wrappers ask it for their
// local MCP token at launch and give it back when their agent ends (/agent-token).
// Every request must carry the per-run token, so other local processes cannot fake tab states.
// The tabs in WSL cannot reach it; their requests come through the distribution's agent
// instead (receive).
class HookServer extends EventEmitter {
  // logFile: optional path; one line per received event, for troubleshooting.
  /** @param {{ logFile?: string }} [options] */
  constructor({ logFile } = {}) {
    super();
    this.token = crypto.randomBytes(24).toString('hex');
    this.port = 0;
    this.delivery = null;
    this.assignments = null;
    /** @type {{ issue: (agent: string, tabId: string, procId: string, key: unknown, url?: string | null) => { token: string, args: string[] } | null,
     *   release: (agent: string, tabId: string, procId: string, key: unknown) => void,
     *   call: (tabId: string, procId: string, input: any) => void } | null} */
    this.agentTokens = null;
    this.logFile = logFile;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/hook`;
  }

  listen() {
    const server = http.createServer((req, res) => {
      if (this.delivery && req.method === 'POST' && req.headers['x-wrapper-token'] === this.token &&
          !req.headers.origin && ['/deliveries', '/receipt'].includes(req.url)) {
        const proc = String(req.headers['x-wrapper-proc'] || '');
        return this.delivery.links.accept(req, res, req.headers['x-wrapper-tab'], /^\d+$/.test(proc) ? proc : null);
      }
      if (req.method === 'POST' && ['/agent-token', '/agent-token/release'].includes(req.url)) return this.agentToken(req, res);
      const route = ['/hook', '/codex', '/usage', '/helper', '/explore', '/theme'].includes(req.url) ? req.url.slice(1) : null;
      if (req.method !== 'POST' || !route || req.headers['x-wrapper-token'] !== this.token) {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', async () => {
        // The claude-wrap.exe that runs the session's claude; empty from an older wrapper.
        // Node joins repeated custom headers into one string, so only set-cookie is an array.
        const procId = /^\d+$/.test(/** @type {string} */ (req.headers['x-wrapper-proc'] || '')) ? req.headers['x-wrapper-proc'] : null;
        const tabId = req.headers['x-wrapper-tab'];
        let context;
        // Only an explicitly reviewed message can accompany a human prompt.
        // All permission hooks always receive an empty response.
        if (route === 'hook' && this.delivery?.inbox.size && procId) {
          try {
            const input = JSON.parse(raw);
            if (input?.hook_event_name === 'UserPromptSubmit') context = await this.delivery.context(tabId, procId, input);
          } catch { /* Never interrupt an ordinary prompt. */ }
        }
        if (context) res.setHeader('Content-Type', 'application/json');
        res.end(context && JSON.stringify(context));
        this.receive(route, tabId, procId, raw, route === 'hook' ? claudeInbox(req.headers) : null);
      });
    });
    this.server = server;
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
      this.port = /** @type {import('net').AddressInfo} */ (server.address()).port;
      resolve(this.port);
    }));
  }

  // A wrapper's request for its agent's token, or its release. The answer is the token, then the
  // arguments to put before the agent's own, one per line (none has a line break), so that the
  // Windows wrapper needs no JSON parser. 204 means none: the agent is off, local MCP is off or
  // not listening, or the tab is not one Worktabs connects. Never logged.
  /** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
  agentToken(req, res) {
    const done = (/** @type {number} */ status, body = '') => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    };
    if (req.headers['x-wrapper-token'] !== this.token || req.headers.origin !== undefined) {
      req.resume();
      return done(404);
    }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { if (raw.length < 1024) raw += chunk; });
    req.on('end', () => {
      const procId = String(req.headers['x-wrapper-proc'] || '');
      // A process of this machine. A WSL agent relays its wrappers' requests, which main.js passes
      // to tokenAnswer.
      const reply = /^\d+$/.test(procId) ? this.tokenAnswer(req.url.slice(1), req.headers['x-wrapper-tab'], procId, req.headers['x-agent-key'], raw)
        : { status: 204 };
      done(reply.status, reply.body);
    });
  }

  // The answer to a token request or release (route agent-token or agent-token/release) whose
  // hook token has been checked: from this machine's wrappers, or relayed by a WSL agent, which
  // passes where its agents reach local MCP (url).
  /**
   * @param {string} route @param {unknown} tabId @param {string} procId @param {unknown} key the agent's key
   * @param {string} raw the body @param {string | null} [url]
   * @returns {{ status: number, body?: string }}
   */
  tokenAnswer(route, tabId, procId, key, raw, url = null) {
    let agent = null;
    try { agent = JSON.parse(raw)?.agent; } catch { /* Answered with no token below. */ }
    if (!this.agentTokens || typeof tabId !== 'string' || !tabId || !procId || typeof agent !== 'string') return { status: 204 };
    if (route === 'agent-token/release') {
      this.agentTokens.release(agent, tabId, procId, key);
      return { status: 204 };
    }
    if (route !== 'agent-token') return { status: 204 };
    // The wrappers announce their process before launching the agent, even with local MCP off.
    this.emit('agent-start', tabId, agent, procId);
    const grant = this.agentTokens.issue(agent, tabId, procId, key, url);
    if (!grant) return { status: 204 };
    return { status: 200, body: [grant.token, ...grant.args].join('\n') };
  }

  // Takes a request whose token has been checked: its route (hook, usage, helper, explore,
  // theme, codex), the tab it comes from, the wrapper process that sent it (null if unknown), its
  // body, and the session's cross-session inbox that the wrapper passes with SessionStart.
  receive(route, tabId, procId, raw, inbox = null) {
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return;
    }
    if (!tabId || !input || typeof input !== 'object') return;
    if (route === 'codex') {
      if (['codex-account', 'codex-usage'].includes(input.type)) {
        if (procId) this.emit('codex-usage', tabId, input, procId);
        return;
      }
      if (input.type === 'codex-harness') {
        if (procId) this.emit('codex-harness', tabId, input);
        return;
      }
      if (input.type === 'codex-observer') {
        if (procId) this.emit('codex-observer', tabId, procId);
        return;
      }
      if (input.type === 'codex-progress') {
        if (procId) this.emit('codex', tabId, input, procId);
        return;
      }
      if (input.type === 'codex-tool-call') {
        if (procId) this.agentTokens?.call(tabId, procId, input);
        return;
      }
      if (typeof input.threadId !== 'string' || !input.threadId || (!input.ended && !input.restoreFailed && !PRIORITY.includes(input.state))) return;
      this.log(tabId, input.threadId, 'codex', input.restoreFailed ? 'restore-failed' : input.ended ? 'ended' : input.state, procId);
      this.emit('codex', tabId, input, procId);
      return;
    }
    if (route === 'helper') {
      if (Number.isInteger(input.port) && typeof input.token === 'string') {
        this.emit('helper', tabId, { port: input.port, token: input.token });
      } else if (input.codexOff === true) this.emit('codex-off', tabId);
      return;
    }
    if (route === 'explore') {
      if (typeof input.path === 'string') this.emit('explore', tabId, input.path);
      return;
    }
    // The app reads the new colors from the tab's page itself.
    if (route === 'theme') {
      this.emit('theme', tabId);
      return;
    }
    if (route === 'usage') {
      if (input.type !== 'rate_limit_event') return;
      const windows = Object.entries(input.rate_limit_info?.unifiedWindows || {})
        .map(([name, window]) => `${name}=${window?.utilization}`)
        .join(' ');
      this.log(tabId, input.session_id, input.type, windows, procId);
      this.emit('usage', input, tabId, procId);
      return;
    }
    if (route !== 'hook') return;
    const detail = input.tool_name || input.notification_type || input.source || input.reason || '';
    this.log(tabId, input.session_id, input.hook_event_name, detail, procId);
    // The token stays in memory: it is never logged or passed with the hook.
    if (inbox && procId && input.hook_event_name === 'SessionStart' && typeof input.session_id === 'string' && input.session_id) {
      this.emit('claude-inbox', tabId, procId, input.session_id, inbox, typeof input.source === 'string' ? input.source : '');
    }
    this.emit('hook', tabId, input, procId);
  }

  close() {
    this.server?.closeAllConnections();
    this.server?.close();
  }

  log(tabId, sessionId, event, detail, procId) {
    if (!this.logFile) return;
    const line = [new Date().toISOString(), tabId, sessionId, event, detail, procId || ''].join('\t');
    fs.appendFile(this.logFile, `${line}\n`, () => {});
  }

  // Settings file that claude-wrap.exe passes to claude with --settings. SessionStart cannot
  // use an http hook, so it goes through `claude-wrap.exe --hook`.
  writeSettings(file, wrapExe) {
    const settings = hookSettings(this.url, `"${wrapExe.replace(/\\/g, '/')}" --hook`);
    fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  }
}

// The cross-session inbox of a Claude Code session, from the headers the wrapper adds to
// SessionStart: a named pipe on Windows or a socket path elsewhere, and its token.
/** @param {import('http').IncomingHttpHeaders} headers */
function claudeInbox(headers) {
  const socket = headers['x-claude-inbox'];
  const token = headers['x-claude-inbox-token'];
  if (typeof socket !== 'string' || typeof token !== 'string') return null;
  if (!socket || socket.length > 1024 || !token || token.length > 512 || /[\x00-\x1f\x7f]/.test(socket + token)) return null;
  const pipe = /^\\\\[.?]\\pipe\\/i.test(socket);
  if (!pipe && !socket.startsWith('/')) return null;
  return { socket, token };
}

// Claude Code settings that send every hook event to `url`, and SessionStart, which cannot use
// an http hook, through the command hook `command`.
function hookSettings(url, command) {
  const hooks = {};
  for (const event of HOOK_EVENTS) {
    const hook = event === 'SessionStart'
      ? { type: 'command', command, timeout: 5 }
      : {
          type: 'http',
          url,
          timeout: 5,
          headers: {
            'X-Wrapper-Token': '$WORKTABS_HOOK_TOKEN',
            'X-Wrapper-Tab': '$WORKTABS_TAB_ID',
            'X-Wrapper-Proc': '$WORKTABS_PROC_ID',
          },
          allowedEnvVars: ['WORKTABS_HOOK_TOKEN', 'WORKTABS_TAB_ID', 'WORKTABS_PROC_ID'],
        };
    hooks[event] = [{ hooks: [hook] }];
  }
  return { hooks };
}

// Existing callers can keep the combined API while new code attaches runtime observation
// explicitly. State-only callers should construct ConversationStore instead.
class SessionTracker extends ConversationStore {
  constructor(options = {}) {
    super(options);
    this.observer = new ClaudeObserver(this, options.observer).start();
  }
  get timer() { return this.observer.timer; }
  poll() { return this.observer.poll(); }
  readTranscript(session, options) { return this.observer.readTranscript(session, options); }
  close() { this.observer.stop(); }
}

module.exports = { HookServer, SessionTracker, RECORD_ONLY_EVENTS, hookSettings, nextConversation, nextState };
