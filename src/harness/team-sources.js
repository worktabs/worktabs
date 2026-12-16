// Team runs the full viewer locally. WSL readers use only an existing
// agent pipe, including during retries. No UNC access or wsl.exe fallback.
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { bridgeArgs, teamLines, startWeb, viewerRuntime } = require('./visualizer-tools');

// SSH managers share the registry with direct WSL connections. Never
// install or run a Team reader on an SSH host, even on reconnect.
function connected(manager) {
  return manager && !manager.host && manager.wsl.agent && manager.codeServerDir;
}

function teamSources(registry) {
  const local = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  return [local, ...[...registry.wsl.values()]
    .filter(connected)
    .map((manager) => 'WSL · ' + manager.wsl.name)];
}

function startReader(manager, dir, privacy, update, lost) {
  const wsl = manager.wsl;
  const connection = wsl.agent;
  const name = 'team-' + randomUUID();
  let closed = false;
  let started = false;

  const current = () => !closed && connection && wsl.agent === connection;
  const gone = () => { if (!closed) lost(); };
  const ended = (key) => { if (key === name) gone(); };
  const consume = teamLines((message) => { if (current()) update(message); });
  const output = (key, text) => { if (key === name) consume(text); };
  wsl.on('output', output);
  wsl.on('instance-exit', ended);
  wsl.on('agent-exit', gone);

  async function start() {
    if (!current()) return gone();
    const logs = await viewerRuntime(manager);
    if (!current()) return gone();
    // Copy only the pinned watcher's CommonJS dependencies. A separate
    // folder cannot masquerade as a complete viewer installation.
    const target = path.posix.join(manager.base, 'team-readers', path.basename(dir));
    const args = bridgeArgs(manager, { tool: 'office', reader: 'WSL · ' + wsl.name, privacy, dir: target, logs });
    for (const file of ['clients', 'external', 'hook', 'magpie', 'omp', 'parsers', 'transcript', 'watcher']) {
      const data = await fs.promises.readFile(path.join(dir, 'src', file + '.js'));
      if (!current()) return gone();
      await wsl.writeFile(target + '/src/' + file + '.js', data);
    }
    if (!current()) return gone();
    started = true;
    await wsl.request({ op: 'start', name, reader: true, command: '/usr/bin/env',
      args: ['-i', 'HOME=' + manager.home, manager.nodeExe, ...args] });
  }
  start().catch(gone);

  return {
    request(id, key) {
      if (!current() || privacy) return;
      wsl.request({ op: 'readerInput', name, request: { id, key } }, 5000).catch(gone);
    },
    stop() {
      if (closed) return;
      closed = true;
      wsl.off('output', output);
      wsl.off('instance-exit', ended);
      wsl.off('agent-exit', gone);
      if (started && wsl.agent === connection) wsl.request({ op: 'stop', name }).catch(() => {});
    },
  };
}

function startTeam(registry, { sources, logs, dir, privacy = true }, ready, exit, report,
  { web = startWeb, reader = startReader } = {}) {
  const slots = sources.slice(1).map((name, i) => ({
    name, index: i + 1, manager: registry.wsl.get(name.slice('WSL · '.length).toLowerCase()),
    active: null, online: false,
  }));
  let stopped = false;
  let timer;
  const unavailable = () => report(slots.filter((slot) => !slot.online).map((slot) => slot.name));
  const local = { name: sources[0] };
  const question = ({ id, index, key }) => {
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(id) || typeof key !== 'string') return;
    const slot = slots[index - 1];
    if (!stopped && !privacy && slot?.online) slot.active.reader.request(id, key);
  };
  const viewer = web(registry.local(), '', { tool: 'office', dir, logs, privacy, local, question }, ready,
    (failed) => { if (!stopped) { close(); exit(failed); } });

  function connect(slot) {
    if (stopped || slot.active || !connected(slot.manager)) return;
    const active = slot.active = { reader: null };
    const { name, index } = slot;
    const lost = () => {
      if (stopped || slot.active !== active) return;
      slot.active = null;
      active.reader?.stop();
      slot.online = false;
      viewer.send({ index, source: null });
      unavailable();
    };
    active.reader = reader(slot.manager, dir, privacy, (message) => {
      if (stopped || slot.active !== active) return;
      if (Array.isArray(message.rows) && message.roots) {
        viewer.send({ index, source: { name, roots: message.roots, rows: message.rows } });
        if (!slot.online) {
          slot.online = true;
          unavailable();
        }
      } else if (!privacy && message.id) viewer.send({ index, id: message.id, messages: message.messages });
    }, lost);
  }

  function close() {
    stopped = true;
    clearInterval(timer);
    for (const slot of slots) slot.active?.reader.stop();
  }
  if (slots.length) {
    unavailable();
    slots.forEach(connect);
    timer = setInterval(() => slots.forEach(connect), 5000);
  }
  return { stop() { close(); viewer.stop(); } };
}

module.exports = { teamSources, startTeam, startReader };
