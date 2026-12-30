// Runs beside code-server in the SSH supervisor. Chromium's debugging pipe stays
// between parent and child. The bridge accepts only viewer input and JPEG requests.
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { browserPath } = require('./ssh-browser');

function number(value, max, min = 0) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error('Invalid viewer input');
  return value;
}

function string(value, length) {
  if (typeof value !== 'string' || value.length > length) throw new Error('Invalid viewer text');
  return value;
}

// Build a new parameter object for every command. No arbitrary DevTools
// methods, target ids or extra parameters may come from a viewer.
function inputCommand(msg) {
  const modifiers = number(msg.modifiers ?? 0, 15);
  if (msg.type === 'text') return { method: 'Input.insertText', params: { text: string(msg.text, 16384) } };
  if (msg.type === 'composition') {
    const text = string(msg.text, 16384);
    return { method: 'Input.imeSetComposition', params: { text, selectionStart: text.length, selectionEnd: text.length } };
  }
  if (msg.type === 'key' && ['keyDown', 'keyUp'].includes(msg.event)) {
    const key = string(msg.key, 64);
    const text = msg.event === 'keyDown' && !(modifiers & 7)
      ? (key === 'Enter' ? '\r' : [...key].length === 1 ? key : '') : '';
    return { method: 'Input.dispatchKeyEvent', params: { type: msg.event, key, code: string(msg.code, 64),
      windowsVirtualKeyCode: number(msg.keyCode, 255), modifiers, text, autoRepeat: msg.repeat === true } };
  }
  if (msg.type === 'mouse' && ['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'].includes(msg.event) &&
      ['none', 'left', 'middle', 'right'].includes(msg.button)) {
    const wheel = msg.event === 'mouseWheel';
    return { method: 'Input.dispatchMouseEvent', params: { type: msg.event, x: number(msg.x, 2559), y: number(msg.y, 1599),
      modifiers, button: msg.button, buttons: number(msg.buttons ?? 0, 7), clickCount: number(msg.clickCount ?? 0, 3),
      ...(wheel && { deltaX: number(msg.deltaX, 10000, -10000), deltaY: number(msg.deltaY, 10000, -10000) }) } };
  }
  throw new Error('Invalid viewer input');
}

// Runs in an isolated world. Only return geometry. An inaccessible webview
// keeps the candidate window at the viewer's last click.
function caretPosition(doc) {
  let x = 0, y = 0;
  for (let depth = 0; depth < 8; depth++) {
    const el = doc.activeElement;
    if (!el) return;
    if (el.tagName === 'IFRAME') {
      if (!el.contentDocument) return;
      const rect = el.getBoundingClientRect();
      x += rect.left + el.clientLeft;
      y += rect.top + el.clientTop;
      doc = el.contentDocument;
      continue;
    }
    const selection = doc.getSelection();
    if (!selection?.rangeCount || !el.contains(selection.focusNode)) return;
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(false);
    const rect = range.getBoundingClientRect();
    if (rect.height) return { x: x + rect.left, y: y + rect.top };
    return;
  }
}

// Runs in an isolated world of the workbench. Native editing commands reach
// focused webviews across origins and fire their real copy/paste handlers.
async function browserClipboard(action, value) {
  const { navigator, ClipboardItem, Blob, atob } = /** @type {any} */ (globalThis);
  if (action === 'read') {
    const text = await navigator.clipboard.readText();
    if (text.length > 1024 * 1024) throw new Error();
    return text;
  }
  if (action === 'png') {
    const raw = atob(value);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const image = new Blob([bytes], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })]);
  } else await navigator.clipboard.writeText(value);
}

class HostedEditor {
  constructor({ bindPort, killTree }) {
    this.bindPort = bindPort;
    this.killTree = killTree;
    this.ready = null;
    this.stopped = null;
    this.pending = new Map();
    this.seq = 0;
  }

  async start(editor) {
    if (this.stopped) throw new Error('Restart the SSH editor to reopen its browser');
    this.ready ??= this.launch(editor).catch(async error => {
      await this.stop();
      throw error;
    });
    return this.ready;
  }

  async launch({ socket, folder, tabId, sessionKey }) {
    const binary = browserPath(process.env.PATH || '');
    if (!binary) throw new Error('Chromium is missing on the SSH host. Reopen the tab to install it.');
    const listener = this.listener = this.bindPort(0, socket);
    await listener.bound;
    if (this.stopped) throw new Error('Editor stopped');
    // Cookies are scoped by hostname, so give each editor its own loopback hostname.
    const origin = this.origin = 'http://' + randomUUID() + '.localhost:' + listener.server.address().port;
    const profile = this.profile = fs.mkdtempSync(path.join(path.dirname(socket), 'browser-'));
    const child = this.child = spawn(binary, ['--headless', '--ozone-platform=headless', '--remote-debugging-pipe', '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--disable-extensions',
      '--disable-dev-shm-usage', '--user-data-dir=' + profile, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true });
    const closed = () => this.stop();
    child.once('error', closed);
    child.once('exit', closed);
    this.pipe = /** @type {import('node:stream').Writable} */ (child.stdio[3]);
    this.pipe.on('error', closed);
    const reader = /** @type {import('node:stream').Readable} */ (child.stdio[4]);
    reader.on('error', closed);
    reader.on('end', closed);
    let buffer = '';
    reader.setEncoding('utf8');
    reader.on('data', chunk => {
      const messages = (buffer + chunk).split('\0');
      buffer = messages.pop();
      if (buffer.length > 8 * 1024 * 1024) return closed();
      for (const message of messages) {
        try { this.receive(JSON.parse(message)); } catch { closed(); }
      }
    });
    const { targetId } = await this.call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.call('Target.attachToTarget', { targetId, flatten: true });
    this.sessionId = sessionId;
    const { success } = await this.call('Network.setCookie', {
      url: origin + '/', name: 'code-server-session-' + tabId, value: sessionKey, httpOnly: true, sameSite: 'Lax',
    });
    if (!success) throw new Error('Could not authenticate the hosted editor');
    await this.call('Page.enable');
    await this.call('Fetch.enable', { patterns: [{ resourceType: 'Document' }] });
    const { errorText } = await this.call('Page.navigate', { url: origin + '/?folder=' + encodeURIComponent(folder) });
    if (errorText) throw new Error('Could not open the hosted editor');
    await this.call('Page.bringToFront');
  }

  receive({ id, result, error, method, params, sessionId }) {
    if (id) {
      const job = this.pending.get(id);
      if (!job) return;
      this.pending.delete(id);
      clearTimeout(job.timer);
      if (error) job.reject(new Error('Hosted browser command failed'));
      else job.resolve(result);
    } else if (sessionId === this.sessionId && method === 'Fetch.requestPaused') {
      const { requestId, request } = params;
      const allowed = new URL(request.url).origin === this.origin;
      this.call(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest',
        allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(() => this.stop());
    } else if (sessionId === this.sessionId && method === 'Page.frameNavigated' && !params.frame.parentId) {
      // Also cover top-level navigations that never made a network request.
      if (new URL(params.frame.url).origin !== this.origin) void this.stop();
      this.rootFrame = params.frame.id;
    }
  }

  /** @returns {Promise<any>} */
  call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.stopped || this.pending.size >= 128) return reject(new Error('Hosted browser unavailable'));
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Hosted browser timed out'));
      }, 12000);
      this.pending.set(id, { resolve, reject, timer });
      this.pipe.write(JSON.stringify({ id, method, params, sessionId: this.sessionId }) + '\0');
    });
  }

  async caret() {
    if (!this.rootFrame) return;
    const { executionContextId } = await this.call('Page.createIsolatedWorld', {
      frameId: this.rootFrame, worldName: 'worktabs-ime',
    });
    const { result } = await this.call('Runtime.evaluate', {
      contextId: executionContextId, expression: '(' + caretPosition + ')(document)', returnByValue: true, timeout: 100,
    });
    const point = result.value;
    if (point && point.x >= 0 && point.x < this.width && point.y >= 0 && point.y < this.height) {
      return { x: point.x, y: point.y };
    }
  }

  async clipboard(message) {
    const copy = message.type === 'copy';
    const image = !copy && message.png !== undefined;
    let data = '';
    if (image) {
      data = string(message.png, 4 * Math.ceil(8 * 1024 * 1024 / 3));
      if (!data.startsWith('iVBORw0KGgo') || Buffer.byteLength(data, 'base64') > 8 * 1024 * 1024) {
        throw new Error('Invalid clipboard image');
      }
    } else if (!copy) data = string(message.text, 1024 * 1024);
    const { frameTree: { frame } } = await this.call('Page.getFrameTree');
    if (new URL(frame.url).origin !== this.origin) throw new Error('Invalid clipboard origin');
    const { executionContextId } = await this.call('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'Worktabs' });
    const access = async (action, value = '') => {
      const permission = { name: action === 'read' ? 'clipboard-read' : 'clipboard-write' };
      const set = setting => this.call('Browser.setPermission', { permission, setting, origin: this.origin });
      try {
        await set('granted');
        const { result, exceptionDetails } = await this.call('Runtime.callFunctionOn', {
          executionContextId, functionDeclaration: browserClipboard.toString(), userGesture: true, awaitPromise: true,
          arguments: [{ value: action }, { value }], returnByValue: true,
        });
        if (exceptionDetails) throw new Error('Clipboard unavailable');
        return result.value;
      } finally {
        await set('prompt');
      }
    };
    // The headless Ozone backend keeps this clipboard private to the editor.
    // Clear it first so an empty selection cannot return an old clipboard.
    await access(image ? 'png' : 'text', data);
    const key = copy ? { code: 'KeyC', key: 'c', windowsVirtualKeyCode: 67, modifiers: message.shift ? 10 : 2 } : {};
    await this.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key, commands: [copy ? 'Copy' : 'Paste'] });
    await this.call('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    if (copy) return access('read');
  }

  async request(message) {
    if (this.stopped || !this.sessionId) throw new Error('Restart the SSH editor to reopen its browser');
    if (message.type === 'chat') {
      const scripts = require(path.join(__dirname, 'ssh-chat.json'));
      if (typeof message.action !== 'string' || !Object.hasOwn(scripts, message.action)) throw new Error('Invalid chat action');
      const { result, exceptionDetails } = await this.call('Runtime.evaluate', {
        expression: scripts[message.action], returnByValue: true,
      });
      if (exceptionDetails) throw new Error('Could not read the hosted chat layout');
      return result.value;
    }
    if (message.type === 'paste' || message.type === 'copy') {
      if (this.transferring) throw new Error('Clipboard busy');
      this.transferring = true;
      try { return await this.clipboard(message); }
      finally { this.transferring = false; }
    }
    if (message.type !== 'frame') {
      const { method, params } = inputCommand(message);
      const first = message.type === 'composition' && message.text && !this.composing;
      if (message.type === 'composition' || message.type === 'text') {
        this.composing = message.type === 'composition' && !!message.text;
      }
      await this.call(method, params);
      if (first) return this.caret().catch(() => undefined);
      return;
    }
    // A new viewer can arrive while a capture for its predecessor is still
    // pending. Make it poll again instead of failing or sharing that response.
    if (this.capturing) return null;
    const view = message.view && string(message.view, 64);
    const width = number(message.width, 2560, 320);
    const height = number(message.height, 1600, 200);
    this.capturing = true;
    try {
      // Headless Linux defaults to light. Leave explicit editor themes alone.
      if (typeof message.dark === 'boolean' && this.dark !== message.dark) {
        await this.call('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: message.dark ? 'dark' : 'light' }],
        });
        this.dark = message.dark;
      }
      if (this.composing && view !== this.lastFrame?.view) {
        await this.request({ type: 'composition', text: '' });
      }
      if (width !== this.width || height !== this.height) {
        await this.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        this.width = width;
        this.height = height;
      }
      const { data } = await this.call('Page.captureScreenshot', { format: 'jpeg', quality: 80 });
      string(data, 8 * 1024 * 1024);
      // A fresh viewer always needs an image. An idle one only needs a
      // small acknowledgement over SSH while the same image is on screen.
      if (view) {
        const hash = createHash('sha256').update(data).digest('hex');
        if (this.lastFrame?.view === view && this.lastFrame.hash === hash) return '';
        this.lastFrame = { view, hash };
      }
      return data;
    } finally {
      this.capturing = false;
    }
  }

  stop() {
    return this.stopped ??= this.close();
  }

  async close() {
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('Hosted Chromium stopped. Check the shared libraries and sandbox on the SSH host or install system Chromium.'));
    }
    this.pending.clear();
    const child = this.child;
    if (child?.pid && child.exitCode == null && child.signalCode == null) await this.killTree(child.pid);
    this.listener?.server.close();
    for (const client of this.listener?.clients || []) client.destroy();
    if (this.profile) {
      try { fs.rmSync(this.profile, { recursive: true, force: true }); } catch { /* Private supervisor directory cleaned at exit. */ }
    }
  }
}

module.exports = { HostedEditor, inputCommand, browserPath };
