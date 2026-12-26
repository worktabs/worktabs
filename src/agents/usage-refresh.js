// Short-lived, quota-only CLI connections. No thread, user message or model turn is sent. Each
// agent's usage.js has the arguments and the talk with its CLI; the process, its deadline and its
// end are here.
const { spawn } = require('child_process');
const { resolveAgentCli } = require('./agent-cli');
const { providerOf } = require('./providers');
const { jsonScanner } = require('../codex/codex-wrap');

const REFRESH_EVERY = 5 * 60 * 1000;
const TIMEOUT = 20000;

function usageError(category) {
  const message = category === 'timeout' ? 'Usage refresh timed out' : category === 'cancelled' ? 'Usage refresh cancelled' : 'Usage unavailable';
  return Object.assign(new Error(message), { category });
}

/**
 * @param {string} agent
 * @param {{ extensionsDir?: string, cwd?: string, signal?: AbortSignal, resolve?: typeof resolveAgentCli,
 *   launch?: typeof spawn, timeout?: number, now?: () => number }} [options]
 */
function readUsage(agent, { extensionsDir, cwd, signal, resolve = resolveAgentCli, launch = spawn, timeout = TIMEOUT, now = Date.now } = {}) {
  const usage = providerOf(agent)?.usage;
  // An agent without usage limits: nothing is launched for it.
  if (!usage) return Promise.reject(usageError('resolution'));
  return new Promise((resolveResult, reject) => {
    let child, done = false, timer;
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      // A quota response is the end of this connection. Never keep a helper alive to chat.
      child?.stdin.end();
      child?.kill();
      if (error) reject(usageError(error));
      else resolveResult(result);
    }
    const abort = () => finish('cancelled');
    const conversation = usage.converse({ send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`), finish, now });
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish('timeout'), timeout);
    if (signal?.aborted) return abort();
    // Resolution is inside the deadline too. A late resolver must never launch a helper.
    Promise.resolve().then(() => resolve('', agent, { extensionsDir })).then((binary) => {
      if (done) return;
      try {
        child = launch(binary, [...usage.args], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.on('error', () => finish('process'));
        child.on('error', () => finish('process'));
        child.on('close', () => finish('process'));
        child.stderr.resume(); // Diagnostics can include account information; never forward them.
        child.stdout.on('data', jsonScanner((message) => { if (!done) conversation.receive(message); }));
        conversation.start();
      } catch {
        finish('process');
      }
    }, () => finish('resolution'));
  });
}

module.exports = { REFRESH_EVERY, readUsage };
