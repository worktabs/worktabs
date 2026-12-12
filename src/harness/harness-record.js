// What the Claude Code sessions in each repository used, day by day: the first step of a view of
// the harness as it actually ran (#107). It keeps counts and names only, never tool inputs,
// prompts, or outputs, in <dataDir>/repos/<repository ID>/harness.json, next to the repository's
// shared VS Code settings (settings-sync.js).
//
// Two sources feed it: the hooks the app already receives for every conversation it starts
// (takeHook), and the attachments of the transcript, which the app already reads for titles
// (takeTranscript). The transcript is what shows the instruction files a session loaded and the
// hooks of every settings file, not only the ones the app adds.
//
// Runs no Electron code, so the tests can load it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { repoIdFor } = require('../code-server/settings-sync');
const { parseWslPath } = require('../wsl/wsl');

const FILE = 'harness.json';
const KEEP_DAYS = 30;
const VERSION = 1;
// What the record counts, each from when this version of the app first counted it in a record
// (`counting`): a count that began partway through a day or a period must not be read as if it
// covered all of it. Add a name here when adding a count.
const COUNTERS = ['sessions', 'turns', 'tools', 'hooks', 'instructions', 'loads', 'reads', 'subagentLoads'];
// The longest subagent transcript read for the instruction files it loaded. They come first.
const SUBAGENT_HEAD = 4 * 1024 * 1024;
// The tool a subagent hands its result back through: one per Agent call, not the agent's work.
const HANDBACK = 'SubagentHandback';

// The local date of a time, as YYYY-MM-DD: a day is what the user lived, not a UTC day.
function dayOf(time) {
  const date = new Date(time);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function bump(map, key, by = 1) {
  if (typeof key !== 'string' || !key) return;
  map[key] = (map[key] || 0) + by;
}

// A path as the record keeps it: relative to the worktree when inside it (so the worktrees of a
// repository count together), from ~ when in the home folder, else as it is. A tab in WSL has a
// \\wsl.localhost folder, while its transcript names Linux paths: those are compared with the
// folder's Linux path, and the home is the distribution user's (/home/<user> or /root).
function shownPath(file, folder, home = os.homedir(), platform = process.platform) {
  const wsl = parseWslPath(folder);
  if (wsl && file.startsWith('/')) {
    const rel = path.posix.relative(wsl.path, file);
    if (rel && !rel.startsWith('..') && !path.posix.isAbsolute(rel)) return rel;
    const inHome = /^\/(?:home\/[^/]+|root)\/(.+)$/.exec(path.posix.normalize(file));
    return inHome ? `~/${inHome[1]}` : file;
  }
  const inside = (base) => {
    if (!base) return null;
    const rel = path.relative(base, file);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
  };
  const inFolder = inside(folder);
  if (inFolder) return inFolder;
  const inHome = inside(home);
  if (!inHome) return file;
  // Claude Code names a project's folder after the working folder as it was typed, so on Windows
  // c:\repos and C:\repos give one folder two names. They are counted as one.
  const key = `~/${inHome}`;
  return platform === 'win32' ? key.replace(/^(~\/\.claude\/projects\/)([^/]+)/, (_, base, project) => base + project.toLowerCase()) : key;
}

// A hook's command as the record keeps it. The app's own HTTP hook listens on a new loopback
// port at every start, so the port is left out to count it as one hook.
function shownCommand(command) {
  return command.replace(/^(https?:\/\/(?:127\.0\.0\.1|localhost)):\d+\//, '$1:<port>/');
}

// Whether a path (as shownPath keeps it) is part of a harness: instruction files, what is under
// .claude/, and auto memory. Reads of these are kept by path; reads of anything else, such as
// the project's code, are counted by tool name only.
function isHarnessFile(key) {
  if (typeof key !== 'string') return false;
  if (/(^|\/)(CLAUDE|AGENTS|CLAUDE\.local)\.md$/i.test(key)) return true;
  if (/(^|\/)\.claude\/(skills|agents|commands|rules|hooks|output-styles)\//.test(key)) return true;
  if (/(^|\/)\.claude\/settings(\.local)?\.json$/.test(key)) return true;
  return /^~\/\.claude\/projects\/[^/]+\/memory\//.test(key);
}

// The first `limit` bytes of a file, or null when it cannot be read.
async function readHead(file, limit) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/** A record as harness.json holds it. */
function emptyRecord(repo) {
  return { version: VERSION, repo, days: {} };
}

// Adds the counts of `from` into `into`: numbers add up, maps merge, and a label (a file's
// memory type) keeps the one already there.
function addCounts(into, from) {
  for (const [key, value] of Object.entries(from || {})) {
    if (typeof value === 'number') into[key] = (typeof into[key] === 'number' ? into[key] : 0) + value;
    else if (value && typeof value === 'object') addCounts((into[key] && typeof into[key] === 'object' ? into[key] : (into[key] = {})), value);
    else if (!(key in into)) into[key] = value;
  }
  return into;
}

// The local midnight a YYYY-MM-DD day begins at.
function startOfDay(day) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date).getTime();
}

class HarnessRecord {
  /**
   * dataDir: where the records are kept, or null for one that is only built in memory (a rebuild).
   * rebuild: builds the days of a repository before `until` (ms) from its transcripts
   * (harness-rebuild.js); called once per repository, `rebuildDelay` ms after the record is first
   * used, one repository at a time.
   * @param {{ dataDir: string|null, now?: () => number, home?: string, delay?: number,
   *   schedule?: (fn: () => void, ms: number) => any, cancel?: (timer: any) => void,
   *   readHead?: (file: string, limit: number) => Promise<string|null>,
   *   rebuild?: ((repo: string, until: number) => Promise<Record<string, any>>) | null, rebuildDelay?: number,
   *   log?: (line: string) => void }} options
   */
  constructor({ dataDir, now = Date.now, home = os.homedir(), delay = 10 * 1000, schedule = setTimeout, cancel = clearTimeout,
    readHead: head = readHead, rebuild = null, rebuildDelay = 60 * 1000, log = () => {} }) {
    this.dataDir = dataDir;
    this.now = now;
    this.home = home;
    this.delay = delay;
    this.schedule = schedule;
    this.cancel = cancel;
    this.readHead = head;
    this.rebuild = rebuild;
    this.rebuildDelay = rebuildDelay;
    this.log = log;
    /** @type {Promise<void>} */
    this.rebuilding = Promise.resolve();
    /** @type {Set<Promise<void>>} */
    this.reading = new Set();
    // Transcript records from before the app started were counted by an earlier run, or never
    // seen live: the first read of a transcript is its tail, which can hold old ones.
    this.since = now();
    // By repository ID (repoIdFor), not by path: the side bar and the tabs may spell a folder
    // differently (case, slashes), and two entries for one file would write over each other.
    /** @type {Map<string, { file: string|null, record: any, dirty: boolean, until: number }>} */
    this.repos = new Map();
    this.timer = null;
  }

  // A repository's record, loaded on first use. Its first use also queues the rebuild of the days
  // before the record began, unless that was done before.
  entryFor(repo) {
    const id = repoIdFor(repo);
    let entry = this.repos.get(id);
    if (!entry) {
      const file = this.dataDir ? path.join(this.dataDir, 'repos', id, FILE) : null;
      entry = { file, ...this.load(file, repo), dirty: false };
      this.repos.set(id, entry);
      if (this.rebuild && !entry.record.rebuilt) this.queueRebuild(repo, entry);
    }
    return entry;
  }

  // A repository's record as it stands, with the counts not written yet, for the Harness view.
  recordOf(repo) {
    return this.entryFor(repo).record;
  }

  // A repository's entry if it has been used, without loading it.
  find(repo) {
    return this.repos.get(repoIdFor(repo));
  }

  // The tab's repository, and today's counts in its record.
  dayFor(tab) {
    const repo = tab?.repo || tab?.folder;
    if (!repo) return null;
    const entry = this.entryFor(repo);
    const day = dayOf(this.now());
    entry.record.days[day] ||= {};
    this.dirty(entry);
    return entry.record.days[day];
  }

  // The saved record, and `until`: when what it counted began, which is where a rebuild from the
  // transcripts has to stop. It is the earliest of this run's start, the counts' starts, and the
  // midnight of the first day kept (records from before `counting` began partway through it).
  load(file, repo) {
    let record = emptyRecord(repo);
    try {
      if (file) {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (saved?.version === VERSION && saved.days && typeof saved.days === 'object') record = { ...saved, repo };
      }
    } catch {}
    // A count this version adds starts now; one an older version kept started no later.
    const counting = record.counting && typeof record.counting === 'object' ? { ...record.counting } : {};
    const starts = [this.since, ...Object.values(counting).map((time) => Date.parse(time)),
      ...Object.keys(record.days).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day)).map(startOfDay)];
    const until = Math.min(...starts.filter(Number.isFinite));
    const now = new Date(this.now()).toISOString();
    for (const name of COUNTERS) counting[name] ||= now;
    return { record: { ...record, counting }, until };
  }

  // Rebuilds the days before the record began, after a delay (so as not to slow the app's start)
  // and after the rebuilds queued before it. A rebuild that fails is not marked done, and runs
  // again at the next start; one cut off by quitting leaves the record as it was.
  queueRebuild(repo, entry) {
    const run = async () => {
      await /** @type {Promise<void>} */ (new Promise((resolve) => this.schedule(() => resolve(), this.rebuildDelay)?.unref?.()));
      const days = await this.rebuild(repo, entry.until);
      this.merge(entry, days || {});
    };
    this.rebuilding = this.rebuilding.then(run).catch((error) => this.log(`harness rebuild ${repo}: ${error?.message || error}`));
  }

  // Adds rebuilt days into the record, and marks it as rebuilt up to where it began: `rebuilt`
  // tells a view which counts are inferred from transcripts rather than recorded as they happened.
  merge(entry, days) {
    const oldest = dayOf(this.now() - (KEEP_DAYS - 1) * 24 * 60 * 60 * 1000);
    for (const [day, counts] of Object.entries(days)) {
      if (day < oldest) continue;
      addCounts((entry.record.days[day] ||= {}), counts);
    }
    entry.record.rebuilt = { at: new Date(this.now()).toISOString(), until: new Date(entry.until).toISOString() };
    this.dirty(entry);
  }

  /**
   * A hook input from one of the tab's sessions. Paths in it are as the session saw them (Linux
   * paths in WSL), except `agent_transcript_path`, which hook-events.js makes readable here.
   * @param {any} tab @param {any} input
   */
  takeHook(tab, input) {
    const event = input?.hook_event_name;
    const counted = {
      SessionStart: ['startup', 'resume'].includes(input?.source),
      Stop: true,
      PreToolUse: Boolean(input?.tool_name) && input.tool_name !== HANDBACK,
      SubagentStart: true,
      SubagentStop: typeof input?.agent_transcript_path === 'string' && Boolean(input.agent_transcript_path),
      PermissionRequest: Boolean(input?.tool_name),
      PermissionDenied: Boolean(input?.tool_name),
      UserPromptSubmit: typeof input?.prompt === 'string' && /^\/[\w:.-]+/.test(input.prompt),
      InstructionsLoaded: typeof input?.file_path === 'string' && Boolean(input.file_path),
    };
    if (!counted[event]) return;
    if (event === 'SubagentStop') {
      this.takeSubagentTranscript(tab, input.agent_transcript_path);
      return;
    }
    const day = this.dayFor(tab);
    if (!day) return;
    const map = (name) => (day[name] ||= {});
    if (event === 'SessionStart') day.sessions = (day.sessions || 0) + 1;
    else if (event === 'Stop') day.turns = (day.turns || 0) + 1;
    else if (event === 'SubagentStart') bump(map('agents'), input.agent_type || 'general-purpose');
    else if (event === 'PermissionRequest') bump(map('permissions'), input.tool_name);
    else if (event === 'PermissionDenied') bump(map('denials'), input.tool_name);
    else if (event === 'UserPromptSubmit') bump(map('commands'), input.prompt.match(/^\/([\w:.-]+)/)[1]);
    else if (event === 'InstructionsLoaded') {
      // Why each file was loaded: at the start, imported (from which file), matched by a rule's
      // paths, found next to a file the agent touched, or loaded again after compaction. The file
      // that set off a path rule or a nested file is the project's own and is not kept.
      const entry = (map('loads')[shownPath(input.file_path, tab.folder, this.home)] ||= { type: '', reasons: {} });
      entry.type = input.memory_type || entry.type;
      bump(entry.reasons, input.load_reason || 'unknown');
      if (typeof input.parent_file_path === 'string' && input.parent_file_path) {
        bump((entry.from ||= {}), shownPath(input.parent_file_path, tab.folder, this.home));
      }
    } else if (event === 'PreToolUse') {
      bump(map('tools'), input.tool_name);
      if (input.tool_name === 'Skill') bump(map('skills'), input.tool_input?.skill);
      const mcp = /^mcp__(.+?)__/.exec(input.tool_name);
      if (mcp) bump(map('mcp'), mcp[1]);
      if (input.tool_name === 'Read' && typeof input.tool_input?.file_path === 'string') {
        const key = shownPath(input.tool_input.file_path, tab.folder, this.home);
        if (isHarnessFile(key)) bump(map('reads'), key);
      }
    }
  }

  // The instruction files a subagent loaded when it started. Claude Code sends no
  // InstructionsLoaded hook for them, but writes them into the subagent's own transcript, which
  // SubagentStop names: each subagent can load the whole of CLAUDE.md and its imports again.
  takeSubagentTranscript(tab, file) {
    const reading = this.readHead(file, SUBAGENT_HEAD).then((text) => {
      if (!text) return;
      const files = [];
      for (const line of text.split('\n')) {
        if (!/"attachment":\{"type":"(instructions|nested_memory)"/.test(line)) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        const { attachment } = record;
        if (attachment.type === 'instructions') files.push(...(attachment.files || []));
        else files.push({ path: attachment.path, type: 'Nested' });
      }
      this.takeSubagentLoads(tab, files);
    }, () => {}).finally(() => this.reading.delete(reading));
    this.reading.add(reading);
    return reading;
  }

  /**
   * The instruction files a subagent loaded, as its transcript lists them.
   * @param {any} tab @param {{ path?: string, type?: string }[]} files
   */
  takeSubagentLoads(tab, files) {
    if (!files.length) return;
    const day = this.dayFor(tab);
    if (!day) return;
    const loads = (day.subagentLoads ||= {});
    for (const loaded of files) {
      if (typeof loaded?.path !== 'string') continue;
      const entry = (loads[shownPath(loaded.path, tab.folder, this.home)] ||= { type: loaded.type || '', loads: 0 });
      entry.loads += 1;
    }
  }

  // Waits for the subagent transcripts still being read, for at most `timeout` ms: quitting calls
  // it before flush(), and a WSL distribution that does not answer cannot hold the quit.
  settle(timeout = 2000) {
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, timeout); });
    return Promise.race([Promise.all([...this.reading]), limit]).finally(() => clearTimeout(timer));
  }

  /**
   * Records from one of the tab's transcripts that claude-observer.js picks out: attachments,
   * and the summary of each turn's Stop hooks.
   *
   * Claude Code writes a `hook_*` attachment only for a hook that printed something or blocked:
   * a hook that succeeds silently leaves none. A blocking one keeps its command in
   * `blockingError`. Stop hooks are the exception: every turn's `stop_hook_summary` lists each
   * one that ran, with its time, and the errors of the ones that blocked.
   * @param {any} tab @param {any[]} records
   */
  takeTranscript(tab, records) {
    const fresh = records.filter((record) => Date.parse(record?.timestamp) >= this.since
      && ((record.type === 'attachment' && record.attachment) || (record.type === 'system' && record.subtype === 'stop_hook_summary')));
    if (!fresh.length) return;
    const day = this.dayFor(tab);
    if (!day) return;
    const hookRun = (event, command, ms, result) => {
      if (!event || typeof command !== 'string' || !command) return;
      const hooks = (day.hooks ||= {});
      const entry = (hooks[`${event}\t${shownCommand(command)}`] ||= { runs: 0, ms: 0, results: {} });
      entry.runs += 1;
      entry.ms += Number.isFinite(ms) ? ms : 0;
      bump(entry.results, result);
    };
    for (const record of fresh) {
      if (record.type === 'system') {
        const errors = Array.isArray(record.hookErrors) ? record.hookErrors.filter((error) => typeof error === 'string') : [];
        for (const info of record.hookInfos || []) {
          const blocked = errors.some((error) => error.startsWith(`[${info?.command}]`));
          hookRun('Stop', info?.command, info?.durationMs, blocked ? 'hook_blocking_error' : 'hook_success');
        }
        continue;
      }
      const { attachment } = record;
      if (attachment.type === 'instructions' || attachment.type === 'nested_memory') {
        // A nested CLAUDE.md, or a rule whose paths matched, comes as nested_memory, when the
        // agent first touches a file it covers.
        const instructions = (day.instructions ||= {});
        const files = attachment.type === 'instructions' ? attachment.files || [] : [{ path: attachment.path, type: 'Nested' }];
        for (const file of files) {
          if (typeof file?.path !== 'string') continue;
          const key = shownPath(file.path, tab.folder, this.home);
          const entry = (instructions[key] ||= { type: file.type || '', sessions: 0 });
          entry.sessions += 1;
        }
      } else if (/^hook_/.test(attachment.type) && attachment.hookEvent !== 'Stop') {
        // A Stop hook that printed or blocked has an attachment too; the summary counts it.
        const command = typeof attachment.command === 'string' ? attachment.command : attachment.blockingError?.command;
        hookRun(attachment.hookEvent, command, attachment.durationMs, attachment.type);
      }
    }
  }

  dirty(entry) {
    entry.dirty = true;
    if (this.timer) return;
    this.timer = this.schedule(() => {
      this.timer = null;
      this.flush();
    }, this.delay);
    this.timer?.unref?.();
  }

  // Writes the records that changed, without the days that are too old to keep.
  flush() {
    this.cancel(this.timer);
    this.timer = null;
    const oldest = dayOf(this.now() - (KEEP_DAYS - 1) * 24 * 60 * 60 * 1000);
    for (const entry of this.repos.values()) {
      if (!entry.dirty) continue;
      entry.dirty = false;
      for (const day of Object.keys(entry.record.days)) if (day < oldest) delete entry.record.days[day];
      if (!entry.file) continue;
      try {
        fs.mkdirSync(path.dirname(entry.file), { recursive: true });
        fs.writeFileSync(entry.file, `${JSON.stringify(entry.record, null, 2)}\n`);
      } catch {}
    }
  }
}

module.exports = { HarnessRecord, KEEP_DAYS, COUNTERS, dayOf, addCounts, shownPath, shownCommand, isHarnessFile };
