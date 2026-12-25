// Delivery to a Claude Code session through its cross-session inbox
// (https://code.claude.com/docs/en/cross-session-messaging). Claude Code
// exports the inbox's pipe or socket and a token only to hooks, so the
// wrapper passes them with SessionStart. They stay in memory here.
//
// The session's own token marks a message as coming from one of its own
// child processes, which Claude Code delivers unless `crossSessionInbound`
// says otherwise. Claude Code tells the sender nothing about a held or
// refused message, so Worktabs reads that setting first and leaves those
// sessions to the review flow.
const { EventEmitter } = require('node:events');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { parseWslPath, windowsPath } = require('../wsl/wsl');
const { readText } = require('../wsl/wsl-files');

/**
 * @typedef {{ tabId: string, proc: string, socket: string, token: string, post?: (text: string) => Promise<unknown> }} Inbox
 *   post: an inbox in a WSL distribution, which only the distribution's agent can open
 */

// Emits 'session' (tabId, proc, sessionId) for each inbox it learns: a new assignment waits
// for the one of the conversation it opened (assignments.js).
class ClaudeInboxes extends EventEmitter {
  /**
   * @param {{ connect?: (socket: string) => import('node:net').Socket, timeout?: number }} [options]
   */
  constructor({ connect = socket => net.connect(socket), timeout = 5000 } = {}) {
    super();
    /** @type {Map<string, Inbox>} */
    this.sessions = new Map();
    this.connect = connect;
    this.timeout = timeout;
  }

  /**
   * A session's inbox, from its SessionStart. A resumed session in another
   * process replaces the old one.
   * @param {string} tabId @param {string} proc @param {string} sessionId
   * @param {{ socket: string, token: string, post?: (text: string) => Promise<unknown> }} inbox
   * @param {string} [source] How the session started: startup, resume, clear or compact.
   */
  remember(tabId, proc, sessionId, { socket, token, post }, source = '') {
    this.sessions.set(sessionId, { tabId, proc, socket, token, ...(post ? { post } : {}) });
    if (this.sessions.size > 1024) this.sessions.delete(this.sessions.keys().next().value);
    this.emit('session', tabId, proc, sessionId, source);
  }

  /** @param {string} tabId */
  forget(tabId) {
    for (const [id, inbox] of this.sessions) if (inbox.tabId === tabId) this.sessions.delete(id);
  }

  /**
   * The inbox of a session only while that tab's same process runs it.
   * @param {string} sessionId @param {string} tabId @param {string} proc
   */
  get(sessionId, tabId, proc) {
    const inbox = this.sessions.get(sessionId);
    return inbox && inbox.tabId === tabId && inbox.proc === proc ? inbox : null;
  }

  /**
   * Writes the auth line and one message, then closes. Resolves once both
   * lines are flushed: whether Claude took the message shows in its
   * transcript, not on this connection. Rejects only when the lines could
   * not be written, so the message cannot have arrived.
   * @param {Inbox} inbox
   * @param {string} text
   */
  post(inbox, text) {
    if (inbox.post) return inbox.post(text).then(() => undefined);
    return new Promise((resolve, reject) => {
      const socket = this.connect(inbox.socket);
      let settled = false;
      const settle = (/** @type {Error | null} */ error) => {
        if (settled) return;
        settled = true;
        if (error) { socket.destroy(); reject(error); } else resolve(undefined);
      };
      socket.setTimeout(this.timeout, () => { socket.destroy(); settle(new Error('timeout')); });
      // An error after the flush changes nothing: the lines are already with Claude Code.
      socket.on('error', error => settle(error));
      socket.on('finish', () => settle(null));
      socket.on('connect', () => {
        socket.end(JSON.stringify({ type: 'auth', token: inbox.token }) + '\n' +
          JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
      });
    });
  }
}

/**
 * The settings files that can set `crossSessionInbound` for a session in
 * `folder`: managed, user, project and local. A folder in WSL has the
 * distribution's managed and user settings, by their \\wsl.localhost paths;
 * null while its Claude Code settings folder is not known, since a file that
 * cannot be checked keeps the review flow.
 * @param {string} folder
 * @param {{ home?: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv,
 *   wslClaudeDir?: (distro: string) => string | null | undefined }} [options] wslClaudeDir:
 *   the Linux path of Claude Code's settings folder in the distribution
 *   (WslCodeServerManager.claudeConfigDir)
 * @returns {string[] | null}
 */
function inboundSettingsFiles(folder, { home = os.homedir(), platform = process.platform, env = process.env, wslClaudeDir = () => null } = {}) {
  const wsl = parseWslPath(folder);
  if (wsl) {
    const config = wslClaudeDir(wsl.distro);
    if (!config) return null;
    return [windowsPath(wsl.distro, '/etc/claude-code/managed-settings.json'), windowsPath(wsl.distro, path.posix.join(config, 'settings.json')),
      path.win32.join(folder, '.claude', 'settings.json'), path.win32.join(folder, '.claude', 'settings.local.json')];
  }
  const managed = platform === 'win32' ? path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode', 'managed-settings.json')
    : platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : '/etc/claude-code/managed-settings.json';
  const config = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  return [managed, path.join(config, 'settings.json'),
    path.join(folder, '.claude', 'settings.json'), path.join(folder, '.claude', 'settings.local.json')];
}

/**
 * Whether every settings file that applies lets messages in: 'accept' when
 * none sets another value. Any other value, or a file that cannot be read
 * as JSON, keeps the review flow, since Worktabs could not tell a held
 * message from a lost one.
 * @param {string} folder
 * @param {{ files?: string[] | null, read?: (file: string) => Promise<string> }} [options] read: through the
 *   distribution's agent for a file in WSL while it runs (wsl-files.js)
 * @returns {Promise<'accept' | 'hold' | 'refuse' | 'unknown'>}
 */
async function inboundPolicy(folder, { files = inboundSettingsFiles(folder), read = file => readText(file) } = {}) {
  if (!files) return 'unknown';
  for (const file of files) {
    let text;
    try {
      text = await read(file);
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT' || /** @type {any} */ (error)?.code === 'ENOTDIR') continue;
      return 'unknown';
    }
    let value;
    try { value = JSON.parse(text)?.crossSessionInbound; } catch { return 'unknown'; }
    if (value === undefined || value === 'accept') continue;
    return value === 'hold' || value === 'refuse' ? value : 'unknown';
  }
  return 'accept';
}

/**
 * Use the home the receiving process actually inherited, even when another
 * account's settings on the same machine allow automatic delivery.
 * @param {{ folder: string, claudeDir?: string }} tab
 * @param {{ wslClaudeDir?: () => Promise<string | null>, read?: (file: string) => Promise<string> }} [options]
 */
async function tabInboundPolicy({ folder, claudeDir }, { wslClaudeDir, read } = {}) {
  const config = claudeDir || (parseWslPath(folder) && await wslClaudeDir?.());
  const files = inboundSettingsFiles(folder, {
    env: claudeDir ? { ...process.env, CLAUDE_CONFIG_DIR: claudeDir } : process.env,
    wslClaudeDir: () => config,
  });
  return inboundPolicy(folder, { files, read });
}

/**
 * The text a session receives. Claude Code adds that another session sent
 * it. The marker lets Worktabs find it in the transcript.
 * @param {{ source: string, client: string, message: string }} content
 * @param {string} marker
 */
function inboxText(content, marker) {
  return `Message from ${content.client} through Worktabs (${content.source}).\n\n${content.message}\n\n[worktabs-delivery ${marker}]`;
}

module.exports = { ClaudeInboxes, inboundPolicy, inboundSettingsFiles, tabInboundPolicy, inboxText };
