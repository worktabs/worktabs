// Runs inside a WSL distribution for Worktabs, with code-server's node. The app starts one per
// distribution through wsl.exe and talks to it over standard input and output, one JSON message
// per line. It spares each command the half second wsl.exe takes, and does in the distribution
// what the app cannot do from Windows:
//   - runs commands (exec), with the user's shell environment when asked;
//   - reads, writes, lists and removes files, and watches folders (the tabs' VS Code settings,
//     which the tabs of a repository share);
//   - in WSL, keeps the port the browser opens for each tab bound across suspensions, and passes
//     its connections to the tab's code-server (openPort);
//   - starts code-server instances (start) and stops each with everything under it (stop).
//     Stopping wsl.exe from Windows leaves the processes in the distribution running, so the
//     agent also stops them all when its standard input closes: when the app stops it, quits,
//     or is gone. For persistent SSH, EOF detaches the bridge and the supervisor survives;
//   - receives the Claude Code hooks and the helper extension's requests on 127.0.0.1 and passes
//     them on to the app (with WSL's default NAT networking, Windows' 127.0.0.1 cannot be
//     reached from here), and tells the app when a claude process that sent hooks has ended;
//   - relays the agents' local MCP traffic, which needs an answer: a wrapper's request for its
//     agent's token, and the agent's requests to /mcp, which go on to the app's listener;
//   - in WSL, delivers the app's messages to Claude Code sessions: it keeps each session's
//     cross-session inbox and posts to it for the app, and asks the app whether a reviewed
//     message goes with a prompt being submitted. It also holds the Codex wrappers' delivery
//     streams open for the app and passes their receipts on.
//
//   node wsl-agent.js hook
//     Command hook for SessionStart, which cannot use an http hook: posts standard input to
//     WORKTABS_HOOK_URL with the headers the http hooks send. Prints nothing and always exits 0,
//     so it never blocks or decides anything.
//
//   node wsl-agent.js token <agent>
//     For the claude wrapper (wsl-claude-wrap.sh): asks for the agent's local MCP token as
//     claude-wrap.exe does, and prints the answer (the token, then one argument per line), or
//     nothing. Always exits 0: claude starts without access when there is none.
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const readline = require('readline');

const ROUTES = new Set(['/hook', '/codex', '/helper', '/explore', '/theme']);
// Requests the app answers (see ask): a wrapper's token request and release, and local MCP.
const TOKEN_ROUTES = new Set(['/agent-token', '/agent-token/release']);
// The largest MCP request the app's listener takes, and how long an MCP call may run: creating a
// worktree waits for git.
const MCP_LIMIT = 16 * 1024;
const MCP_TIMEOUT = 6 * 60 * 1000;
// code-server reads these as its own login secret; the app gives each instance its own.
const DROP_ENV = new Set(['PASSWORD', 'HASHED_PASSWORD']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// As jsonLine in util.js: readline would end a line at a raw U+2028 or U+2029.
function jsonLine(message) {
  return `${JSON.stringify(message).replace(/[\u2028\u2029]/g, (c) => (c === '\u2028' ? '\\u2028' : '\\u2029'))}\n`;
}

// Deliver asynchronous answers only to the bridge that made the request.
function send(message, stream = supervisor ? attachment : process.stdout) {
  stream?.write(jsonLine(message));
}

// ---- Processes ------------------------------------------------------------------------------

// Every process: pid -> { ppid, group, state }.
function processTable() {
  const table = new Map();
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      // "pid (name) state ppid ...": the name may hold spaces and parentheses.
      const [state, ppid, group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      table.set(Number(entry), { ppid: Number(ppid), group: Number(group), state });
    } catch {
      // Gone meanwhile.
    }
  }
  return table;
}

function descendants(pid, table = processTable()) {
  const found = [];
  const pending = [pid];
  while (pending.length) {
    const parent = pending.pop();
    for (const [child, { ppid }] of table) {
      if (ppid !== parent) continue;
      found.push(child);
      pending.push(child);
    }
  }
  return found;
}

// Whether the process runs: a zombie has ended, and only waits for its parent to notice.
function alive(pid) {
  try {
    return !/^Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop());
  } catch {
    return false;
  }
}

function signal(pids, name) {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {
      // Gone.
    }
  }
}

// Stops a process and everything under it. The tree is read first, since the processes under
// it move to init once their parent is gone; whatever is left after 3 seconds is killed.
async function killTree(pid) {
  const pids = [pid, ...descendants(pid)];
  signal(pids, 'SIGTERM');
  for (let i = 0; i < 30 && pids.some(alive); i++) await sleep(100);
  signal([...pids, ...descendants(pid)].filter(alive), 'SIGKILL');
}

// ---- Commands -------------------------------------------------------------------------------

let shellEnv = null;

// The environment the user's shell sets up as an interactive login shell, as VS Code's server
// resolves it for its extension host: commands installed in places that only the shell's start-up
// files put on PATH (by nvm, say) are found. Resolved once; the plain environment if the shell
// does not answer within 10 seconds.
function userShellEnv() {
  shellEnv ||= new Promise((resolve) => {
    const mark = crypto.randomBytes(8).toString('hex');
    const script = `'${process.execPath}' -e 'process.stdout.write("${mark}" + JSON.stringify(process.env) + "${mark}")'`;
    let out = '';
    let child;
    try {
      child = spawn(process.env.SHELL || '/bin/sh', ['-i', '-l', '-c', script], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, VSCODE_RESOLVING_ENVIRONMENT: '1' },
      });
    } catch {
      resolve(process.env);
      return;
    }
    const timer = setTimeout(() => signal([-child.pid], 'SIGKILL'), 10000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => (out += text));
    child.on('error', () => resolve(process.env));
    child.on('close', () => {
      clearTimeout(timer);
      const match = new RegExp(`${mark}(.*)${mark}`, 's').exec(out);
      try {
        const env = JSON.parse(match[1]);
        delete env.VSCODE_RESOLVING_ENVIRONMENT;
        resolve(env);
      } catch {
        resolve(process.env);
      }
    });
  });
  return shellEnv;
}

// Runs a command and answers its output and exit code; `input` goes to its standard input.
async function exec({ command, args = [], timeout = 15000, shellEnv: withShellEnv = false, input = null }) {
  const env = withShellEnv ? await userShellEnv() : process.env;
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(command, args, { env, cwd: os.homedir(), stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== null) {
      // A command that exits before reading it all breaks the pipe; its exit says what happened.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    const timer = timeout ? setTimeout(() => child.kill('SIGKILL'), timeout) : null;
    child.on('error', (error) => done({ code: 127, stdout: '', stderr: error.message }));
    child.on('close', (code, signalName) => done({
      code: code ?? signalName,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }));
  });
}

function readFile({ path: file }) {
  return { data: fs.readFileSync(file).toString('base64') };
}

// Writes whole or not at all: to a temporary file first, then renamed over the file.
function writeFile({ path: file, data, mode = 0o644 }) {
  if (privateState) mode &= 0o700;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: privateState ? 0o700 : 0o777 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, Buffer.from(data, 'base64'), { mode });
  fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, file);
  return {};
}

function removeFile({ path: file }) {
  fs.rmSync(file, { force: true });
  return {};
}

// The files (not folders) in a folder; none when it does not exist.
function listFiles({ path: dir }) {
  try {
    return { names: fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) };
  } catch (error) {
    if (error.code === 'ENOENT') return { names: [] };
    throw error;
  }
}

function statFile({ path: file }) {
  const { mtimeMs, size, birthtimeMs } = fs.statSync(file);
  return { mtimeMs, size, birthtimeMs };
}

// The files and folders in a folder, for the app to walk it (a harness's instruction files and
// skills) without going through \\wsl.localhost. Unlike list, a missing folder is an error, as
// fs.readdir has it.
function listEntries({ path: dir }) {
  const type = (e) => (e.isFile() ? 'file' : e.isDirectory() ? 'directory' : 'other');
  return { entries: fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, type: type(e) })) };
}

const watches = new Map(); // name -> [FSWatcher]

// Watches folders (creating them), and tells each change in one as a 'change' event.
function watch({ name, folders }) {
  unwatch({ name });
  const watchers = [];
  try {
    for (const folder of folders) {
      fs.mkdirSync(folder, { recursive: true, mode: privateState ? 0o700 : 0o777 });
      const watcher = fs.watch(folder, (_event, file) => send({ event: 'change', name, folder, file: file || '' }));
      watcher.on('error', () => {});
      watchers.push(watcher);
    }
  } catch (error) {
    for (const watcher of watchers) watcher.close();
    throw error;
  }
  watches.set(name, watchers);
  return {};
}

function unwatch({ name }) {
  for (const watcher of watches.get(name) || []) watcher.close();
  watches.delete(name);
  return {};
}

// ---- Instances ------------------------------------------------------------------------------

const instances = new Map(); // name -> child process

// A replacement SSH agent cannot see the first agent's instances. Lock the profile itself
// before preparing files, then pass the same open file description to the editor. Linux
// releases the lock when the last descriptor closes, even if the agent dies first.
const editorReservations = new Map();

async function reserveEditor({ name, dir }) {
  if (instances.has(name) || editorReservations.has(name)) throw new Error(`${name} is running`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const reservation = { dir, fd, ready: false };
  editorReservations.set(name, reservation);
  try {
    // A restart can overtake killTree's three-second grace period. Wait off the event
    // loop so that the old editor can finish stopping and other tabs stay responsive.
    const status = await new Promise((resolve, reject) => {
      const lock = spawn('flock', ['-w', '3.5', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      lock.once('error', reject);
      lock.once('exit', resolve);
    });
    if (status === 75) throw Object.assign(new Error('SSH editor profile is in use'), { code: 'EBUSY' });
    if (status !== 0) throw new Error(`flock exited with status ${status}`);
    if (editorReservations.get(name) !== reservation) throw new Error('Editor reservation cancelled');
    reservation.ready = true;
    return { reserved: true };
  } catch (error) {
    if (editorReservations.get(name) === reservation) releaseEditor({ name });
    throw error;
  }
}

function releaseEditor({ name }) {
  const reservation = editorReservations.get(name);
  if (reservation) {
    editorReservations.delete(name);
    fs.closeSync(reservation.fd);
  }
  return {};
}

// code-server's wrapper forks a server with IPC on fd 3. If the wrapper dies, that
// server can keep serving until it detects the loss. Keep our copy of the lock until
// its process group is empty. A normal exit needs no /proc scan.
const editorGroups = new Set();

function editorGroupMembers(pid) {
  try {
    process.kill(-pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return [];
  }
  const members = [];
  for (const [id, proc] of processTable()) {
    if (proc.group === pid && proc.state !== 'Z') members.push(id);
  }
  return members;
}

async function finishEditor(pid, fd, codex, browser) {
  // Keep the profile locked until its Codex server has released the account.
  await Promise.all([codex?.stop(), browser?.stop()]);
  while (pid) {
    const members = editorGroupMembers(pid);
    if (!members.length) break;
    // Check just the survivors, then look for any children they started before exiting.
    while (members.some(alive)) {
      if (stopping) signal([-pid], 'SIGKILL');
      await sleep(250);
    }
  }
  editorGroups.delete(pid);
  fs.closeSync(fd);
}

// Metadata lives only in the running supervisor. A reconnect must name the
// same tab, exact Linux folder and account-specific profile before receiving
// the original socket and session key.
const editors = new Map();
// Keep live processes out of the serializable editor descriptor.
const browsers = new Map();

async function hosted({ tabId, name, message }) {
  const editor = editors.get(tabId);
  const child = instances.get(name);
  if (!editor?.hosted || editor.name !== name || !child || child.stopping) throw new Error('Hosted editor unavailable');
  let browser = browsers.get(name);
  if (!message) {
    if (!browser) {
      const { HostedEditor } = require('./ssh-hosted');
      browser = new HostedEditor({ bindPort, killTree });
      browsers.set(name, browser);
    }
    await browser.start({ ...editor, tabId });
    return {};
  }
  if (!browser) throw new Error('Hosted editor not started');
  return { data: await browser.request(message) };
}

// A shell can outlive its editor. Keep its folder and profile binding until
// the last terminal exits or the user explicitly stops the tab.
const terminals = new Map();

// The wrapper can disappear from instances before the serving process
// releases its profile. Wait through killTree's grace period and the group
// scan, but keep the profile locked if a surviving process does not exit.
async function waitForEditorRelease(tabId, editor) {
  for (let i = 0; i < 90 && editors.get(tabId) === editor; i++) await sleep(50);
  if (editors.has(tabId)) throw new Error('SSH editor has not stopped yet');
  return {};
}

async function findEditor({ tabId, folder, dir }) {
  terminals.get(tabId)?.check(folder, dir);
  const editor = editors.get(tabId);
  if (!editor) return {};
  const child = instances.get(editor.name);
  if (!child || child.stopping) return waitForEditorRelease(tabId, editor);
  if (editor.folder !== folder || editor.dir !== dir) throw new Error('This SSH tab is running with another folder or profile');
  return { editor };
}

async function stopEditor({ tabId, folder }) {
  const editor = editors.get(tabId);
  const group = terminals.get(tabId);
  if ((editor && editor.folder !== folder) || (group && group.folder !== folder)) {
    throw new Error('This SSH tab is running with another folder');
  }
  if (group) {
    await group.stop();
    if (terminals.get(tabId) === group) terminals.delete(tabId);
  }
  if (!editor) return {};
  await stop({ name: editor.name });
  // The wrapper may already have exited when Close arrived.
  finishStoppedGroup(editor.pid);
  return waitForEditorRelease(tabId, editor);
}

function baseEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!DROP_ENV.has(key)) env[key] = value;
  return env;
}

// The editor profile pins the selected extension binary. The wrapper
// cannot supply an alternate executable or another tab's account.
function codexForEditor(editor, dir, env) {
  const launch = path.join(dir, 'codex', 'codex-launch.json');
  if (!fs.existsSync(launch)) return;
  const { binary } = JSON.parse(fs.readFileSync(launch, 'utf8'));
  if (!binary || !path.isAbsolute(binary)) return;
  const { SshCodex } = require('./ssh-codex');
  const account = env.CODEX_HOME ? { CODEX_HOME: env.CODEX_HOME } : {};
  return new SshCodex({ binary, folder: editor.folder, socket: editor.socket, killTree,
    env: userShellEnv().then(login => ({ ...login, ...account })) });
}

// Starts a process (a code-server) in a process group of its own, with its output passed on
// as 'output' events and its end as an 'exit' event.
function start({ name, command, args = [], env = {}, reader = false, editorDir, editor }) {
  if (editor && (!supervisor || !editorDir || editors.has(editor.tabId))) throw new Error('SSH editor already running');
  if (instances.has(name)) throw new Error(`${name} is running`);
  const reservation = editorReservations.get(name);
  if ((reservation || editorDir !== undefined) && (!reservation?.ready || reservation.dir !== editorDir)) {
    throw new Error('Missing editor reservation');
  }
  const codex = editor && codexForEditor(editor, editorDir, env);
  let group;
  if (editor?.terminals) {
    const { SshTerminals } = require('./ssh-terminals');
    group = terminals.get(editor.tabId) || new SshTerminals(editor.folder, editorDir, killTree, undefined, () => {
      if (terminals.get(editor.tabId) === group) terminals.delete(editor.tabId);
    });
    group.check(editor.folder, editorDir);
    terminals.set(editor.tabId, group);
    Object.assign(env, group.start(editor.socket, command, userShellEnv()));
  }
  if (codex) Object.assign(env, codex.start());
  const child = spawn(command, args, {
    env: { ...baseEnv(), ...env }, cwd: os.homedir(), detached: true,
    stdio: reservation ? ['ignore', 'pipe', 'pipe', reservation.fd] : [reader ? 'pipe' : 'ignore', 'pipe', reader ? 'ignore' : 'pipe'],
  });
  if (reservation) {
    editorReservations.delete(name);
    if (child.pid) editorGroups.add(child.pid);
  }
  if (editor && child.pid) editors.set(editor.tabId, { name, dir: editorDir, folder: editor.folder,
    socket: editor.socket, sessionKey: env['HASHED_PASSWORD'], pid: child.pid, hosted: editor.hosted === true });
  instances.set(name, child);
  child.stdin?.on('error', () => {});
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    stream.setEncoding('utf8');
    stream.on('data', (text) => send({ event: 'output', name, text }));
  }
  let ended = false;
  const end = (code) => {
    if (ended) return;
    ended = true;
    if (instances.get(name) === child) instances.delete(name);
    group?.detach();
    if (group && !group.jobs.size) terminals.delete(editor.tabId);
    if (reservation) void finishEditor(child.pid, reservation.fd, codex, browsers.get(name)).then(() => {
      browsers.delete(name);
      if (editor && editors.get(editor.tabId)?.name === name) editors.delete(editor.tabId);
    });
    send({ event: 'exit', name, code });
  };
  child.on('error', (error) => {
    send({ event: 'output', name, text: `${error.message}\n` });
    end(127);
  });
  child.on('exit', (code, signalName) => end(code ?? signalName));
  return { pid: child.pid };
}

// A serving process can fork a replacement while its wrapper is shutting
// down. Orphans still belong to the editor's group, but no longer appear
// under the original PID. Separate supervisor-owned shells are unaffected.
function finishStoppedGroup(pid) {
  if (editorGroups.has(pid) && editorGroupMembers(pid).length) signal([-pid], 'SIGKILL');
}

async function stop({ name }) {
  const child = instances.get(name);
  if (child?.pid) {
    child.stopping ||= killTree(child.pid);
    await child.stopping;
    finishStoppedGroup(child.pid);
  }
  return {};
}

// ---- Requests from the tabs -----------------------------------------------------------------

let token = null;
let server = null;
// The claude processes that sent hooks, watched so the app hears when one ends.
const watched = new Set();
// Requests waiting for the app's answer (op answer), by number.
const asks = new Map();
let nextAsk = 0;

// Passes a request to the app and resolves its answer ({ status, type, body }), or a 504 when
// the app does not answer in time.
function ask(request, timeout) {
  const number = ++nextAsk;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      asks.delete(number);
      resolve({ status: 504 });
    }, timeout);
    asks.set(number, (answer) => {
      clearTimeout(timer);
      resolve(answer);
    });
    send({ event: 'ask', ask: number, ...request });
  });
}

function answer({ ask: number, status, type, body }) {
  const resolve = asks.get(number);
  asks.delete(number);
  resolve?.({ status, type, body });
  return {};
}

// Reads a request body up to `limit` bytes; null past that.
function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => resolve(size <= limit ? Buffer.concat(chunks).toString('utf8') : null));
    req.on('error', () => resolve(null));
  });
}

// The agents' MCP requests, for the app's listener on Windows. Nothing here checks the bearer
// token: the listener does. Like the listener, refuse what a browser page could send.
async function relayMcp(req, res) {
  const port = server.address().port;
  const refuse = (status) => {
    res.writeHead(status, { Connection: 'close' });
    res.end();
    req.resume();
  };
  if (req.headers.origin !== undefined || req.headers.host !== `127.0.0.1:${port}`) return refuse(403);
  if (req.method !== 'POST') return refuse(405);
  const body = await readBody(req, MCP_LIMIT);
  if (body === null) return refuse(413);
  const pick = (name) => (typeof req.headers[name] === 'string' ? req.headers[name] : undefined);
  const reply = await ask({ route: 'mcp', headers: {
    authorization: pick('authorization'), 'content-type': pick('content-type'), 'mcp-protocol-version': pick('mcp-protocol-version'),
  }, body }, MCP_TIMEOUT);
  res.writeHead(reply.status, { 'Cache-Control': 'no-store', ...(reply.type ? { 'Content-Type': reply.type } : {}) });
  res.end(reply.body || '');
}

// A wrapper's request for its agent's token, or its release. The answer goes back to the wrapper
// only, never to the log.
async function relayToken(req, res) {
  const body = await readBody(req, 1024);
  const proc = /^\d+$/.test(/** @type {string} */ (req.headers['x-wrapper-proc'] || '')) ? Number(req.headers['x-wrapper-proc']) : null;
  // A token stops with its process: claude replaces its wrapper and never gives it back.
  if (proc) watched.add(proc);
  const reply = await ask({ route: req.url.slice(1), tab: req.headers['x-wrapper-tab'] || '', proc,
    key: typeof req.headers['x-agent-key'] === 'string' ? req.headers['x-agent-key'] : '', body: body ?? '' }, 5000);
  res.writeHead(reply.status === 200 ? 200 : 204, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(reply.status === 200 ? reply.body || '' : '');
}

// ---- Delivery to Claude Code ----------------------------------------------------------------
// For a WSL distribution (not an SSH host), the app delivers messages to the Claude Code sessions
// here. A session's cross-session inbox is a Unix socket in this system, which the app cannot
// open from Windows. Its token stays here: the app names an inbox by a handle and asks this agent
// to post to it (inboxPost).
let delivery = false;
// How long a prompt may wait for the app to say whether a reviewed message goes with it.
const PROMPT_TIMEOUT = 3000;
// handle -> { socket, token, proc }
const inboxes = new Map();

// Whether a hook body is a prompt being submitted, the only hook the app may answer.
function promptSubmit(raw) {
  if (!delivery || !raw.includes('"UserPromptSubmit"')) return false;
  try { return JSON.parse(raw)?.hook_event_name === 'UserPromptSubmit'; } catch { return false; }
}

// The inbox SessionStart passes (wsl-agent.js hook adds it, as claude-wrap does on Windows), kept
// under a new handle; null when there is none. The app takes an inbox from SessionStart only.
function keepInbox(headers, raw, proc) {
  if (!delivery || !raw.includes('"SessionStart"')) return null;
  try { if (JSON.parse(raw)?.hook_event_name !== 'SessionStart') return null; } catch { return null; }
  const socket = headers['x-claude-inbox'];
  const secret = headers['x-claude-inbox-token'];
  if (typeof socket !== 'string' || typeof secret !== 'string' || !socket.startsWith('/') || socket.length > 1024 ||
      !secret || secret.length > 512 || /[\x00-\x1f\x7f]/.test(socket + secret)) return null;
  const handle = crypto.randomBytes(16).toString('hex');
  inboxes.set(handle, { socket, token: secret, proc });
  if (inboxes.size > 1024) inboxes.delete(inboxes.keys().next().value);
  return handle;
}

// Writes the auth line and one message to an inbox, then closes, as ClaudeInboxes.post does on
// Windows. Resolves once both lines are flushed; rejects when they could not be written.
function inboxPost({ handle, text }) {
  const inbox = inboxes.get(handle);
  if (!inbox || typeof text !== 'string') throw Object.assign(new Error('No such inbox'), { code: 'ENOENT' });
  return new Promise((resolve, reject) => {
    const socket = net.connect(inbox.socket);
    let settled = false;
    const settle = (error) => {
      if (settled) return;
      settled = true;
      if (error) {
        socket.destroy();
        reject(error);
      } else resolve({});
    };
    socket.setTimeout(5000, () => settle(new Error('timeout')));
    socket.on('error', settle);
    socket.on('finish', () => settle(null));
    socket.on('connect', () => {
      socket.end(`${JSON.stringify({ type: 'auth', token: inbox.token })}\n${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    });
  });
}

// ---- Delivery to Codex ----------------------------------------------------------------------
// A Codex wrapper (codex-delivery.js connectDelivery) opens one long POST to /deliveries, reads
// the app's commands from it one JSON line at a time, and posts each receipt to /receipt. The app
// checks the wrapper's delivery key (DeliveryLinks); this agent only holds the stream, a "link",
// and writes to it what the app sends (linkWrite) until either side ends it (linkClose, or the
// link-close event).
const DELIVERY_ROUTES = new Set(['/deliveries', '/receipt']);
const LINK_TIMEOUT = 5000;
let nextLink = 0;
// link -> { res, open, queue }: lines the app sent before its answer opened the stream wait.
const links = new Map();

function relayDelivery(req, res) {
  req.resume();
  const refuse = (status = 404) => {
    res.writeHead(status);
    res.end();
  };
  const proc = /^\d+$/.test(/** @type {string} */ (req.headers['x-wrapper-proc'] || '')) ? Number(req.headers['x-wrapper-proc']) : null;
  const tab = req.headers['x-wrapper-tab'] || '';
  const key = req.headers['x-delivery-key'];
  if (!delivery || !proc || typeof key !== 'string' || !key) return refuse();
  if (req.url === '/receipt') {
    // Apart from the ask's own fields: a message with an id is an answer to the app.
    const receipt = Object.fromEntries(['id', 'status', 'turn', 'thread'].map((name) => [name, String(req.headers[`x-delivery-${name}`] || '')]));
    ask({ route: 'receipt', tab, proc, key, receipt }, LINK_TIMEOUT).then((reply) => refuse(reply.status === 204 ? 204 : 404));
    return;
  }
  const link = ++nextLink;
  const entry = { res, open: false, queue: [] };
  links.set(link, entry);
  res.once('close', () => {
    if (links.get(link) !== entry) return;
    links.delete(link);
    if (entry.open) send({ event: 'link-close', link });
  });
  ask({ route: 'deliveries', tab, proc, key, link }, LINK_TIMEOUT).then((reply) => {
    if (links.get(link) !== entry || res.destroyed) {
      // The wrapper left while the app opened its link: the app closes it again.
      links.delete(link);
      if (reply.status === 200) send({ event: 'link-close', link });
      return;
    }
    if (reply.status !== 200) {
      links.delete(link);
      return refuse(reply.status === 409 ? 409 : 404);
    }
    entry.open = true;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    res.flushHeaders();
    for (const line of entry.queue) res.write(line);
    entry.queue = [];
  });
}

// One of the app's commands to a wrapper's stream. Its deadline comes as the time left (ttl) and
// goes on in this system's clock, which can differ from Windows'. ENOENT tells the app the
// stream has ended.
function linkWrite({ link, command, ttl }) {
  const entry = links.get(link);
  if (!entry) throw Object.assign(new Error('No such link'), { code: 'ENOENT' });
  if (!command || typeof command !== 'object' || Array.isArray(command) || !Number.isFinite(ttl)) throw new Error('Bad command');
  const line = `${JSON.stringify({ ...command, until: Date.now() + Math.max(0, Math.min(ttl, 10000)) })}\n`;
  if (line.length > 1024 * 1024) throw new Error('Command too long');
  if (entry.open) entry.res.write(line);
  else entry.queue.push(line);
  return {};
}

function linkClose({ link }) {
  const entry = links.get(link);
  links.delete(link);
  entry?.res.end();
  return {};
}

// Only restrict Worktabs writes. A process-wide umask would also change
// permissions in the user's repositories and interactive terminals.
let privateState = false;
function listen({ token: given, privateState: restricted = false, delivery: deliver = false }) {
  privateState = restricted;
  token = given;
  delivery = deliver;
  if (server) return { hookPort: server.address().port };
  server = http.createServer((req, res) => {
    if (req.url === '/mcp') {
      relayMcp(req, res);
      return;
    }
    if (req.method === 'POST' && TOKEN_ROUTES.has(req.url) && req.headers['x-wrapper-token'] === token && req.headers.origin === undefined) {
      relayToken(req, res);
      return;
    }
    if (req.method === 'POST' && DELIVERY_ROUTES.has(req.url) && req.headers['x-wrapper-token'] === token && req.headers.origin === undefined) {
      relayDelivery(req, res);
      return;
    }
    if (req.method !== 'POST' || !ROUTES.has(req.url) || req.headers['x-wrapper-token'] !== token) {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', async () => {
      // Node joins repeated custom headers into one string, so only set-cookie is an array.
      const proc = /^\d+$/.test(/** @type {string} */ (req.headers['x-wrapper-proc'] || '')) ? Number(req.headers['x-wrapper-proc']) : null;
      const tab = req.headers['x-wrapper-tab'] || '';
      // A message the user attached to their next prompt goes with it as hook context, which only
      // the app knows of. Every other hook gets an empty 2xx: no decision, so permission prompts
      // stay with the extension's UI.
      const reply = req.url === '/hook' && proc && promptSubmit(raw) ? await ask({ route: 'prompt', tab, proc, body: raw }, PROMPT_TIMEOUT) : null;
      if (reply?.status === 200 && reply.type === 'application/json' && reply.body) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(reply.body);
      } else {
        res.writeHead(200);
        res.end();
      }
      if ((req.url === '/hook' || req.url === '/codex') && proc) watched.add(proc);
      const inbox = req.url === '/hook' && proc ? keepInbox(req.headers, raw, proc) : null;
      send({ event: 'request', route: req.url.slice(1), tab, proc, body: raw, ...(inbox ? { inbox } : {}) });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ hookPort: server.address().port }));
  });
}

setInterval(() => {
  for (const pid of watched) {
    if (alive(pid)) continue;
    watched.delete(pid);
    for (const [handle, inbox] of inboxes) if (inbox.proc === pid) inboxes.delete(handle);
    send({ event: 'proc-exit', proc: pid });
  }
}, 2000).unref();

// ---- Main -----------------------------------------------------------------------------------

// Keep the parent private even between starts. On a shared host another
// account must never be able to create the target of a tab's SSH tunnel or port.
let socketDir;
function editorSocket() {
  socketDir ??= fs.mkdtempSync('/tmp/worktabs-');
  return { socket: path.join(socketDir, crypto.randomBytes(16).toString('hex') + '.sock') };
}

// The ports the browser opens for the WSL tabs: tab -> { port, socket, server, bound, clients }.
// Windows drops its localhost forward up to a second after the last Linux listener on a port
// closes, and a tab that resumed before then had to move to another port, away from what VS Code
// saved for the old one. So the port stays bound here while a tab is suspended, and each launch
// only brings a new socket (editorSocket).
const ports = new Map();

// Sends the new connections of the tab's port to `socket`, binding the port first unless the tab
// has it already. A port of another tab or program fails with EADDRINUSE. Connections made
// before the code-server at `socket` listens are closed.
async function openPort({ tab, port, socket }) {
  if (!tab || !Number.isInteger(port) || port < 1 || port > 65535 || typeof socket !== 'string' || !path.isAbsolute(socket)) {
    throw new Error('Invalid port or socket');
  }
  let entry = ports.get(tab);
  if (entry?.port === port) entry.socket = socket;
  else {
    closePort({ tab });
    entry = bindPort(port, socket);
    ports.set(tab, entry);
  }
  try {
    await entry.bound;
  } catch (error) {
    if (ports.get(tab) === entry) ports.delete(tab);
    throw error;
  }
  return {};
}

function bindPort(port, socket) {
  const clients = new Set();
  const server = net.createServer({ allowHalfOpen: true, noDelay: true }, (client) => {
    const editor = net.connect({ path: entry.socket, allowHalfOpen: true });
    clients.add(client);
    // An error is followed by close, which ends the other side.
    client.on('error', () => {});
    editor.on('error', () => {});
    client.on('close', () => {
      clients.delete(client);
      editor.destroy();
    });
    // What code-server sent before it closed still goes out.
    editor.on('close', () => client.destroySoon());
    client.pipe(editor);
    editor.pipe(client);
  });
  const bound = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(undefined));
  });
  // Read by each new connection, as openPort changes the socket.
  const entry = { port, socket, server, bound, clients };
  return entry;
}

function closePort({ tab }) {
  const entry = ports.get(tab);
  ports.delete(tab);
  entry?.server.close();
  for (const client of entry?.clients || []) client.destroy();
  return {};
}

// The helper listens on the same machine as the extension host. Forward
// only its authenticated requests, keeping its port off the client network.
async function helper({ port, token: secret, route, body, timeout }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\/[a-z-]+$/.test(route)) throw new Error('Invalid helper endpoint');
  const response = await fetch('http://127.0.0.1:' + port + route, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', 'X-Helper-Token': secret },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
  });
  return { success: response.ok, text: await response.text() };
}

async function readRange({ path: file, start, end }) {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end < start ||
      end - start > 8 * 1024 * 1024) throw new Error('Invalid byte range');
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return { data: buffer.subarray(0, bytesRead).toString('base64') };
  } finally { await handle.close(); }
}

const OPS = {
  answer,
  inboxPost,
  linkWrite,
  linkClose,
  editorSocket,
  openPort,
  closePort,
  helper,
  readRange,
  init: listen,
  exec,
  read: readFile,
  write: writeFile,
  remove: removeFile,
  list: listFiles,
  entries: listEntries,
  stat: statFile,
  watch,
  unwatch,
  reserveEditor,
  releaseEditor,
  hasEditors: () => ({ active: editors.size > 0, terminalProfile: true }),
  announceHelper({ tabId, name }) {
    if (editors.get(tabId)?.name === name) terminals.get(tabId)?.send({ announce: true });
    return {};
  },
  findEditor: async params => ({ terminalProfile: true, hostedSupported: true, browserInstaller: true, hostedInteractions: true, ...await findEditor(params) }),
  // The user service can have a different PATH from an SSH login.
  hostedBrowser: () => require('./ssh-browser').browserStatus(process.env.PATH || ''),
  hosted,
  stopEditor,
  start,
  // Only the Team reader has a writable input pipe. The viewer can
  // request a transcript by provider key, never a file path.
  readerInput({ name, request }) {
    const input = instances.get(name)?.stdin;
    if (!input?.writable) throw new Error('Reader unavailable');
    input.write(JSON.stringify(request) + '\n');
    return {};
  },
  stop,
};

let stopping = false;

// Stops every instance with everything under it, then exits.
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  server?.close();
  await Promise.all([...terminals.values()].map(group => group.stop()));
  await Promise.all([...instances.values()].map((child) => killTree(child.pid)));
  while (editorGroups.size) await sleep(50);
  if (socketDir) {
    try { fs.rmSync(socketDir, { recursive: true, force: true }); } catch { /* best effort on exit */ }
  }
  process.exit(code);
}

/** @param {string} line @param {NodeJS.WritableStream} [stream] */
async function handle(line, stream = process.stdout) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, op, ...params } = message;
  try {
    if (!Object.hasOwn(OPS, op) || (supervisor && op === 'init')) throw new Error(`unknown op ${op}`);
    send({ id, ok: true, ...(await OPS[op](params)) }, stream);
  } catch (error) {
    send({ id, ok: false, error: error.message, code: error.code }, stream);
  }
}

// A systemd user service owns the editor processes. An SSH command only bridges
// stdio to this service. Keeping the socket under the user's private runtime
// directory also keeps its pathname below Linux's Unix socket length limit.
const supervisor = process.argv[2] === 'supervise';
const unit = 'worktabs-ssh-' + crypto.createHash('sha256').update(__filename).digest('hex').slice(0, 20);
let attachment = null;
let owner = null;

function controlSocket() {
  const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
  const stat = fs.lstatSync(runtime);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('A private systemd user runtime directory is required');
  }
  const file = path.join(runtime, unit + '.sock');
  if (Buffer.byteLength(file) > 107) throw new Error('SSH supervisor socket path is too long');
  return file;
}

function connectSupervisor(file) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(file);
    socket.once('error', reject);
    socket.once('connect', () => resolve(socket));
  });
}

async function probeSupervisor() {
  try {
    const socket = await connectSupervisor(controlSocket());
    socket.destroy();
    process.stdout.write('active');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
    process.stdout.write('inactive');
  }
}

async function bridge() {
  const file = controlSocket();
  let socket;
  try {
    socket = await connectSupervisor(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
    startSupervisor();
    for (let i = 0; i < 50 && !socket; i++) {
      await sleep(100);
      try { socket = await connectSupervisor(file); } catch { /* the listener starts asynchronously */ }
    }
    if (!socket) throw new Error('Could not start the SSH supervisor with systemd-run --user', { cause: error });
  }
  process.stdout.on('error', () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.on('close', () => process.exit());
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
}

function startSupervisor() {
  const options = { timeout: 8000, stdio: /** @type {const} */ ('pipe') };
  const linger = execFileSync('loginctl', ['show-user', String(process.getuid()), '-p', 'Linger', '--value'], options);
  if (linger.toString().trim() !== 'yes') throw new Error('Persistent SSH requires user lingering (Linger=yes). Worktabs does not change it.');
  // Two clients can race to start this one named unit. Only the service
  // manager elects the winner. Never replace a running service or its socket.
  try {
    execFileSync('systemd-run', ['--user', '--quiet', '--collect', '--unit=' + unit,
      '--property=KillMode=mixed', '--property=StandardOutput=null', '--property=StandardError=null',
      '--', process.execPath, __filename, 'supervise'], options);
  } catch { /* A concurrent start can also make the socket available. */ }
}

function supervise() {
  const file = controlSocket();
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(file);
  const listener = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(10000, () => socket.destroy());
    const lines = readline.createInterface({ input: socket });
    lines.on('error', () => socket.destroy());
    lines.once('line', async (line) => {
      let init;
      try { init = JSON.parse(line); } catch { socket.destroy(); return; }
      const reject = (error) => socket.end(JSON.stringify({ id: init?.id, ok: false, error }) + '\n');
      if (init?.op !== 'init' || typeof init.owner !== 'string' || !/^[a-f0-9]{64}$/.test(init.owner) ||
          (owner && owner !== init.owner)) return reject('This SSH service belongs to another Worktabs installation');
      if (attachment || stopping) return reject('This SSH service is already attached');
      socket.setTimeout(0);
      owner = init.owner;
      attachment = socket;
      socket.once('close', () => {
        if (attachment !== socket) return;
        attachment = null;
        for (const name of watches.keys()) unwatch({ name });
        for (const name of editorReservations.keys()) releaseEditor({ name });
      });
      try {
        // Git and repository lookups can queue commands behind init in the same read.
        lines.on('line', (request) => {
          if (attachment === socket && !stopping) handle(request, socket);
        });
        const { hookPort } = await listen({ token: token || init.token, privateState: true });
        if (attachment !== socket) return;
        send({ id: init.id, ok: true, hookPort, hookToken: token });
      } catch {
        reject('Could not initialize the SSH supervisor');
      }
    });
  });
  listener.listen(file, () => fs.chmodSync(file, 0o600));
  // A service with no client or jobs need not keep running after logout.
  setInterval(() => {
    if (!attachment && !instances.size && !editorGroups.size && !terminals.size) shutdown();
  }, 30000).unref();
}

function serve() {
  // The app being gone must not end the agent before it has stopped what it started.
  process.stdout.on('error', () => {});
  if (supervisor) supervise();
  else readline.createInterface({ input: process.stdin }).on('line', handle).on('close', () => shutdown());
  for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(name, () => shutdown());
  process.on('uncaughtException', (error) => {
    process.stderr.write(`${error.stack}\n`);
    shutdown(1);
  });
}

function postHook() {
  const chunks = [];
  // The session must never wait on the app.
  setTimeout(() => process.exit(0), 3000).unref();
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => {
    const { WORKTABS_HOOK_URL: url, WORKTABS_HOOK_TOKEN, WORKTABS_TAB_ID, WORKTABS_PROC_ID } = process.env;
    if (!url) process.exit(0);
    const body = Buffer.concat(chunks);
    const req = http.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'X-Wrapper-Token': WORKTABS_HOOK_TOKEN || '',
        'X-Wrapper-Tab': WORKTABS_TAB_ID || '',
        'X-Wrapper-Proc': WORKTABS_PROC_ID || '',
        // The session's cross-session inbox, which Claude Code exports only to hooks.
        ...(process.env.CLAUDE_CODE_MESSAGING_SOCKET && process.env.CLAUDE_CODE_MESSAGING_TOKEN ? {
          'X-Claude-Inbox': process.env.CLAUDE_CODE_MESSAGING_SOCKET,
          'X-Claude-Inbox-Token': process.env.CLAUDE_CODE_MESSAGING_TOKEN,
        } : {}),
      },
    }, (res) => {
      res.resume();
      res.on('end', () => process.exit(0));
    });
    req.on('error', () => process.exit(0));
    req.end(body);
  });
}

// The token wrapper's request, as codex-wrap.js agentToken sends it.
function printToken(agent) {
  setTimeout(() => process.exit(0), 5000).unref();
  const { WORKTABS_HOOK_URL: url, WORKTABS_HOOK_TOKEN, WORKTABS_TAB_ID, WORKTABS_PROC_ID } = process.env;
  const key = { claude: 'WORKTABS_CLAUDE_MCP_KEY', codex: 'WORKTABS_CODEX_MCP_KEY' }[agent];
  if (!url || !key || !process.env[key]) process.exit(0);
  const body = JSON.stringify({ agent });
  const req = http.request(new URL('agent-token', url), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'X-Wrapper-Token': WORKTABS_HOOK_TOKEN || '',
      'X-Wrapper-Tab': WORKTABS_TAB_ID || '',
      'X-Wrapper-Proc': WORKTABS_PROC_ID || '',
      'X-Agent-Key': process.env[key],
    },
  }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { if (text.length < 64 * 1024) text += chunk; });
    res.on('end', () => {
      if (res.statusCode === 200 && /^[0-9a-f]{64}\n/.test(text)) process.stdout.write(text);
      process.exit(0);
    });
  });
  req.on('error', () => process.exit(0));
  req.end(body);
}

if (process.argv[2] === 'hook') postHook();
else if (process.argv[2] === 'token') printToken(process.argv[3]);
else if (process.argv[2] === 'probe-supervisor') probeSupervisor();
else if (process.argv[2] === 'stop-supervisor') execFileSync('systemctl', ['--user', 'stop', unit]);
else if (process.argv[2] === 'bridge') bridge().catch((error) => {
  process.stderr.write(`Persistent SSH requires systemd user services: ${error.message}\n`);
  process.exit(1);
});
else serve();
