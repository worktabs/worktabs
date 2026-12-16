// Embedded alongside visualizer-server.js in the restricted Node processes.
// Send only the fields consumed by the pinned snapshot builder. In private
// mode even the pipe from a distribution must not carry conversation text.
function teamRecords(watcher, privacy) {
  return watcher.sessions().filter((s) => s.agent === 'claude' || s.agent === 'codex').map((s) => ({
    agent: s.agent, id: s.id, parentId: s.parentId, subagent: s.subagent,
    cwd: s.cwd, model: s.model, status: s.status, explicitLifecycle: s.explicitLifecycle,
    context: s.context, contextWindow: s.contextWindow, daily: s.daily,
    lastEventAt: s.lastEventAt, mtime: s.mtime, startedAt: s.startedAt, turnStartedAt: s.turnStartedAt,
    ...(!privacy ? { title: s.title, prompt: s.prompt, reply: s.reply, activity: s.activity, error: s.error } : {}),
  }));
}

// A Linux home belongs to its own distribution. Drive mounts can refer
// to the same logs from Windows and several WSL environments.
function sourceRoots(name, logs, realpath = require('node:fs').realpathSync.native) {
  const path = require('node:path');
  function key(folder) {
    // Resolve only the granted directories inside the reader. A WSL
    // symlink may point to the same Windows sessions as a drive mount.
    try { folder = realpath(folder); } catch { /* A provider may not have any logs yet. */ }
    const mounted = /^\/mnt\/([a-z])(?:\/|$)/i.exec(folder);
    if (mounted) folder = mounted[1] + ':/' + folder.slice(mounted[0].length);
    if (/^[a-z]:[\\/]/i.test(folder)) return path.win32.normalize(folder).replace(/\\+$/, '').toLowerCase();
    return JSON.stringify([name, path.posix.normalize(folder)]);
  }
  return { claude: key(logs.claude + '/projects'), codex: key(logs.codex + '/sessions') };
}

// The provider ID is still needed for resume. Only viewer keys and links
// between rows carry the source prefix. Never choose a reader by project.
function teamSnapshot(sources, snapshot, privacy, now) {
  const roots = new Set();
  const routes = new Map();
  const records = [];
  for (const [index, source] of sources.entries()) {
    if (!source) continue;
    const providers = new Set();
    for (const agent of ['claude', 'codex']) {
      const root = agent + ':' + source.roots[agent];
      if (roots.has(root)) continue;
      providers.add(agent);
      roots.add(root);
    }
    for (const row of source.rows) {
      const time = row.lastEventAt || row.mtime;
      if (!providers.has(row.agent) || !(time > now - 86400000)) continue;
      const key = row.agent + ':' + index + ':' + row.id;
      if (routes.has(key)) continue;
      routes.set(key, { index, key: row.agent + ':' + row.id, id: row.id });
      records.push({ ...row, id: index + ':' + row.id });
    }
  }
  const data = snapshot({ sessions: () => records }, { privacy });
  const projects = Object.create(null);
  for (const row of data.sessions) {
    const route = routes.get(row.key);
    row.id = route.id;
    if (row.parentId) row.parentId = row.agent + ':' + route.index + ':' + row.parentId;
    row.project = [sources[route.index].name, row.project].filter(Boolean).join(' · ');
    if (row.today) projects[row.project] = (projects[row.project] || 0) + row.today.turns;
  }
  data.summary.projects = projects;
  return { data, routes };
}

function serveTeam({ watcher, snapshot, privacy, local, send, receive }) {
  const clients = new Set();
  const pending = new Map();
  const sources = [local];
  let sequence = 0;
  let previous = '';

  function read() {
    local.rows = teamRecords(watcher, privacy);
    return teamSnapshot(sources, snapshot, privacy, Date.now());
  }

  function push() {
    if (!clients.size) return;
    const body = JSON.stringify(read().data);
    // The upstream snapshot starts with a clock, which changes on every poll.
    const signature = body.replace(/^\{"now":\d+,/, '{');
    if (signature === previous) return;
    previous = signature;
    for (const client of clients) client.write('data: ' + body + '\n\n');
  }

  function answer(res, messages) {
    if (res.destroyed) return;
    res.writeHead(messages ? 200 : privacy ? 403 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(messages ? { messages } : { messages: [], private: privacy }));
  }

  function finish(id, messages = null) {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    answer(entry.res, messages);
  }

  receive(({ index, source, id, messages }) => {
    if (!Number.isSafeInteger(index) || index <= 0) return;
    if (id) {
      if (!privacy && pending.get(id)?.index === index) finish(id, messages);
      return;
    }
    if (!source) {
      for (const [request, entry] of pending) if (entry.index === index) finish(request);
    }
    sources[index] = source;
    push();
  });
  watcher.on('change', push);
  const timer = setInterval(push, 5000);
  timer.unref();

  // Handle data endpoints inside the same authenticated origin. Static
  // files, scene selection, rendering and credits remain upstream.
  return (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    switch (url.pathname) {
      case '/api/sessions':
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(read().data));
        return true;
      case '/events':
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
        res.write('data: ' + JSON.stringify(read().data) + '\n\n');
        previous = '';
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return true;
      case '/api/transcript': {
        const key = url.searchParams.get('key') || '';
        const route = !privacy && key.length <= 600 && read().routes.get(key);
        if (!route) answer(res, null);
        else if (!route.index) answer(res, watcher.transcript(route.key));
        else {
          const id = ++sequence;
          pending.set(id, { index: route.index, res, timer: setTimeout(() => finish(id), 10000) });
          send({ id, index: route.index, key: route.key });
        }
        return true;
      }
      default: return false;
    }
  };
}

module.exports = { sourceRoots, teamRecords, teamSnapshot, serveTeam };
