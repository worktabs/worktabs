// What the agent sessions in each repository used, day by day: the first step of a view of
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
const { replaceFileSync } = require('../replace-file');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { harnessAgents } = require('../agents/providers');
const { repoIdFor } = require('../code-server/settings-sync');
const { dayOf } = require('../local-date');
const { readSavedSync } = require('../read-saved');
const { parseLinuxPath } = require('../wsl/wsl');
const { readRange } = require('../wsl/wsl-files');

const FILE = 'harness.json';
const KEEP_DAYS = 30;
const VERSION = 1;
// What the record counts, each from when this version of the app first counted it in a record
// (`counting`): a count that began partway through a day or a period must not be read as if it
// covered all of it. Add a name here when adding a count.
const COUNTERS = ['sessions', 'turns', 'tools', 'hooks', 'instructions', 'loads', 'reads', 'subagentLoads', 'rereads', 'timings', 'codex', 'skillReads'];
// The longest subagent transcript read for the instruction files it loaded. They come first.
const SUBAGENT_HEAD = 4 * 1024 * 1024;
// The tool a subagent hands its result back through: one per Agent call, not the agent's work.
const HANDBACK = 'SubagentHandback';

function bump(map, key, by = 1) {
  if (typeof key !== 'string' || !key) return;
  map[key] = (map[key] || 0) + by;
}

// A path as the record keeps it: relative to the worktree when inside it (so the worktrees of a
// repository count together), from ~ when in the home folder, else as it is. A tab in WSL has a
// \\wsl.localhost folder, while its transcript names Linux paths: those are compared with the
// folder's Linux path, and the home is the distribution user's (/home/<user> or /root).
function shownPath(file, folder, home = os.homedir(), platform = process.platform) {
  const wsl = parseLinuxPath(folder);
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

// The first `limit` bytes of a file, or null when it cannot be read. A WSL or SSH transcript is
// read through its agent when one runs (wsl-files.js).
async function readHead(file, limit) {
  try {
    return (await readRange(file, 0, limit)).toString('utf8');
  } catch {
    return null;
  }
}

/** A record as harness.json holds it. */
function emptyRecord(repo) {
  return { version: VERSION, repo, days: {} };
}

// Keep this synchronous for the last flush during will-quit.
function saveRecord(file, record) {
  const contents = `${JSON.stringify(record, null, 2)}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFileSync(file, contents);
}

// Adds counts to counts of the same shape: numbers in objects, with a type here and there.
function addCounts(into, counts) {
  for (const [key, value] of Object.entries(counts)) {
    if (typeof value === 'number') into[key] = (into[key] || 0) + value;
    else if (value && typeof value === 'object') addCounts((into[key] ||= {}), value);
    else into[key] = value || into[key];
  }
}

class HarnessRecord {
  /**
   * @param {{ dataDir: string, now?: () => number, home?: string, delay?: number,
   *   schedule?: (fn: () => void, ms: number) => any, cancel?: (timer: any) => void,
   *   readHead?: (file: string, limit: number) => Promise<string|null>,
   * }} options
   */
  constructor({ dataDir, now = Date.now, home = os.homedir(), delay = 10 * 1000, schedule = setTimeout, cancel = clearTimeout,
    readHead: head = readHead }) {
    this.dataDir = dataDir;
    this.now = now;
    this.home = home;
    this.delay = delay;
    this.schedule = schedule;
    this.cancel = cancel;
    this.readHead = head;
    // Never persist session IDs. A bounded cache may miss a repeat, but cannot
    // turn two unrelated sessions into a duplicate read.
    this.sessionLoads = new Map();
    this.skillEvents = new Set();
    /** @type {Set<Promise<void>>} */
    this.reading = new Set();
    // Transcript records from before the app started were counted by an earlier run, or never
    // seen live: the first read of a transcript is its tail, which can hold old ones.
    this.since = now();
    // By repository ID (repoIdFor), not by path: the side bar and the tabs may spell a folder
    // differently (case, slashes), and two entries for one file would write over each other.
    // `unread`: the file could not be read, so nothing is written until it can (#772).
    /** @type {Map<string, { file: string, record: any, dirty: boolean, retry: boolean, unread: boolean }>} */
    this.repos = new Map();
    this.timer = null;
  }

  entryFor(repo) {
    const id = repoIdFor(repo);
    let entry = this.repos.get(id);
    if (!entry) {
      const file = path.join(this.dataDir, 'repos', id, FILE);
      entry = { file, record: this.parse(null, repo), dirty: false, retry: false, unread: false };
      this.load(entry);
      this.repos.set(id, entry);
    }
    return entry;
  }

  // A repository's record as it stands, with the counts not written yet, for the Harness view.
  recordOf(repo) {
    return this.entryFor(repo).record;
  }

  // The tab's repository, and today's counts in its record.
  dayFor(tab, provider = 'days') {
    const repo = tab?.repo || tab?.folder;
    if (!repo) return null;
    const entry = this.entryFor(repo);
    const day = dayOf(this.now());
    const days = (entry.record[provider] ||= {});
    this.dirty(entry);
    return (days[day] ||= {});
  }

  // Only aggregate definitions in the current worktree or the user's skill directories.
  // Never keep the original absolute path, command, output or tool ID in the record.
  skillKey(tab, file) {
    if (typeof file !== 'string' || !tab?.folder || !path.isAbsolute(file)) return;
    const key = shownPath(file, tab.folder, this.home);
    if (!/^(?:~\/)?\.(?:agents|claude|codex)\/skills\/[^/\\\r\n]+\/SKILL\.md$/.test(key)) return;
    return key;
  }

  skillRead(tab, file, provider) {
    const key = this.skillKey(tab, file);
    if (!key) return;
    const day = this.dayFor(tab, provider);
    if (day) bump((day.skillReads ||= {}), key);
  }

  takeCodex(tab, { kind, name, value, file = null, parts = null, turnTokens = null }) {
    if (kind === 'skillReads' && value === 1) return this.skillRead(tab, name, 'codexDays');
    const scalar = ['sessions', 'turns', 'tokens'].includes(kind);
    if (!Number.isSafeInteger(value) || value <= 0 || (kind !== 'tokens' && value !== 1)) return;
    if (!scalar && (!['tools', 'skills', 'agents', 'mcp', 'permissions', 'questions'].includes(kind)
      || typeof name !== 'string' || !/^[\w.-]{1,128}$/.test(name) || Object.hasOwn(Object.prototype, name))) return;
    const day = this.dayFor(tab, 'codexDays');
    if (!day) return;
    if (scalar) bump(day, kind, value);
    else bump((day[kind] ||= {}), name);
    if (kind === 'tokens' && parts) {
      const { cached, other, output } = parts;
      if ([cached, other, output].every((n) => Number.isSafeInteger(n) && n >= 0) && cached + other + output === value) {
        const breakdown = (day.tokenParts ||= {});
        bump(breakdown, 'cached', cached);
        bump(breakdown, 'other', other);
        bump(breakdown, 'output', output);
      }
    }
    // Keep live increments visible immediately. The completion supplies a
    // separate cross-check for unfinished turns, missing updates and midnight.
    if (kind === 'turns' && Number.isSafeInteger(turnTokens) && turnTokens > 0) {
      bump(day, 'coveredTurns', 1);
      bump(day, 'coveredTokens', turnTokens);
    }
    // A subset of the name total. Older events carry no file.
    const key = kind === 'skills' && this.skillKey(tab, file);
    if (key) bump(((day.skillFiles ||= {})[name] ||= {}), key);
  }

  // Takes the saved counts, with what was counted while they could not be read. Tries again with
  // each flush until they can.
  load(entry) {
    let text;
    try {
      text = readSavedSync(entry.file, entry.unread);
    } catch {
      entry.unread = true;
      this.scheduleFlush();
      return;
    }
    const counted = entry.record;
    const record = this.parse(text, counted.repo);
    for (const { daysKey } of harnessAgents()) if (counted[daysKey]) addCounts((record[daysKey] ||= {}), counted[daysKey]);
    for (const name of COUNTERS) if (counted.counting[name] < record.counting[name]) record.counting[name] = counted.counting[name];
    entry.record = record;
    entry.unread = false;
  }

  /** @param {string | null} text @param {string} repo */
  parse(text, repo) {
    let record = emptyRecord(repo);
    try {
      const saved = JSON.parse(text ?? 'null');
      if (saved?.version === VERSION && saved.days && typeof saved.days === 'object') record = { ...saved, repo };
    } catch {}
    // A count this version adds starts now; one an older version kept started no later.
    const counting = record.counting && typeof record.counting === 'object' ? { ...record.counting } : {};
    const now = new Date(this.now()).toISOString();
    for (const name of COUNTERS) counting[name] ||= now;
    return { ...record, counting };
  }

  sessionFiles(tab, input) {
    if (typeof input.session_id !== 'string' || !input.session_id || input.agent_id) return null;
    const key = JSON.stringify([tab.folder, input.session_id]);
    // InstructionsLoaded can arrive before SessionStart, including on resume.
    if (!this.sessionLoads.has(key)) {
      if (this.sessionLoads.size >= 256) this.sessionLoads.delete(this.sessionLoads.keys().next().value);
      this.sessionLoads.set(key, new Set());
    }
    return this.sessionLoads.get(key);
  }

  /**
   * A hook input from one of the tab's sessions. Paths in it are as the session saw them (Linux
   * paths in WSL), except `agent_transcript_path`, which hook-events.js makes readable here.
   * @param {any} tab @param {any} input
   */
  takeHook(tab, input) {
    const event = input?.hook_event_name;
    // A successful Read and a Skill call have stable IDs across hook retries.
    const read = event === 'PostToolUse' && input.tool_name === 'Read';
    if (read && (input.tool_response?.is_error || input.tool_response?.type === 'file_not_modified')) return;
    if (read || (event === 'PreToolUse' && input.tool_name === 'Skill')) {
      if (typeof input.tool_use_id === 'string' && input.tool_use_id) {
        const id = JSON.stringify([tab?.folder, input.session_id, event, input.tool_use_id]);
        if (this.skillEvents.has(id)) return;
        if (this.skillEvents.size >= 4096) this.skillEvents.delete(this.skillEvents.values().next().value);
        this.skillEvents.add(id);
      }
      if (read) return this.skillRead(tab, input.tool_input?.file_path, 'days');
    }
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
    const files = this.sessionFiles(tab, input);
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
      const file = shownPath(input.file_path, tab.folder, this.home);
      if (files && files.size < 512) files.add(file);
      const entry = (map('loads')[file] ||= { type: '', reasons: {} });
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
        if (isHarnessFile(key)) {
          bump(map('reads'), key);
          if (files?.has(key)) bump(map('rereads'), key);
        }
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
      if (Number.isFinite(ms) && ms >= 0) {
        entry.ms += ms;
        const timing = ((day.timings ||= {})[event + '\t' + shownCommand(command)] ||= { n: 0, ms: 0 });
        timing.n++;
        timing.ms += ms;
      }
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
    entry.retry = true;
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.timer) return;
    this.timer = this.schedule(() => {
      this.timer = null;
      this.flush(true);
    }, this.delay);
    this.timer?.unref?.();
  }

  // Writes the records that changed, without the days that are too old to keep.
  flush(scheduled = false) {
    this.cancel(this.timer);
    this.timer = null;
    // Calendar days, as the view counts them: a day that changes the clock is not 24 hours.
    const now = new Date(this.now());
    const oldest = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (KEEP_DAYS - 1)).getTime());
    for (const entry of this.repos.values()) {
      if (entry.unread) this.load(entry);
      if (entry.unread || !entry.dirty) continue;
      for (const { daysKey } of harnessAgents()) {
        const days = entry.record[daysKey] || {};
        for (const day of Object.keys(days)) if (day < oldest) delete days[day];
      }
      try {
        saveRecord(entry.file, entry.record);
        entry.dirty = false;
      } catch {
        // Retry a transient failure once. Further changes or quit flush pending records again.
        if (scheduled && entry.retry) {
          entry.retry = false;
          this.scheduleFlush();
        }
      }
    }
  }
}

module.exports = { HarnessRecord, KEEP_DAYS, dayOf, shownPath, shownCommand, isHarnessFile };
