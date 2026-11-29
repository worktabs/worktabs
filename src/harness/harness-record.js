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
function shownPath(file, folder, home = os.homedir()) {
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
  return inHome ? `~/${inHome}` : file;
}

// A hook's command as the record keeps it. The app's own HTTP hook listens on a new loopback
// port at every start, so the port is left out to count it as one hook.
function shownCommand(command) {
  return command.replace(/^(https?:\/\/(?:127\.0\.0\.1|localhost)):\d+\//, '$1:<port>/');
}

/** A record as harness.json holds it. */
function emptyRecord(repo) {
  return { version: VERSION, repo, days: {} };
}

class HarnessRecord {
  /**
   * @param {{ dataDir: string, now?: () => number, home?: string, delay?: number,
   *   schedule?: (fn: () => void, ms: number) => any, cancel?: (timer: any) => void }} options
   */
  constructor({ dataDir, now = Date.now, home = os.homedir(), delay = 10 * 1000, schedule = setTimeout, cancel = clearTimeout }) {
    this.dataDir = dataDir;
    this.now = now;
    this.home = home;
    this.delay = delay;
    this.schedule = schedule;
    this.cancel = cancel;
    // Transcript records from before the app started were counted by an earlier run, or never
    // seen live: the first read of a transcript is its tail, which can hold old ones.
    this.since = now();
    /** @type {Map<string, { file: string, record: any, dirty: boolean }>} */
    this.repos = new Map();
    this.timer = null;
  }

  // The tab's repository, and today's counts in its record.
  dayFor(tab) {
    const repo = tab?.repo || tab?.folder;
    if (!repo) return null;
    let entry = this.repos.get(repo);
    if (!entry) {
      const file = path.join(this.dataDir, 'repos', repoIdFor(repo), FILE);
      entry = { file, record: this.load(file, repo), dirty: false };
      this.repos.set(repo, entry);
    }
    const day = dayOf(this.now());
    entry.record.days[day] ||= {};
    this.dirty(entry);
    return entry.record.days[day];
  }

  load(file, repo) {
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (record?.version === VERSION && record.days && typeof record.days === 'object') return { ...record, repo };
    } catch {}
    return emptyRecord(repo);
  }

  /** A hook input from one of the tab's sessions. @param {any} tab @param {any} input */
  takeHook(tab, input) {
    const event = input?.hook_event_name;
    const counted = {
      SessionStart: ['startup', 'resume'].includes(input?.source),
      Stop: true,
      PreToolUse: Boolean(input?.tool_name),
      SubagentStart: true,
      PermissionRequest: Boolean(input?.tool_name),
      PermissionDenied: Boolean(input?.tool_name),
      UserPromptSubmit: typeof input?.prompt === 'string' && /^\/[\w:.-]+/.test(input.prompt),
    };
    if (!counted[event]) return;
    const day = this.dayFor(tab);
    if (!day) return;
    const map = (name) => (day[name] ||= {});
    if (event === 'SessionStart') day.sessions = (day.sessions || 0) + 1;
    else if (event === 'Stop') day.turns = (day.turns || 0) + 1;
    else if (event === 'SubagentStart') bump(map('agents'), input.agent_type || 'general-purpose');
    else if (event === 'PermissionRequest') bump(map('permissions'), input.tool_name);
    else if (event === 'PermissionDenied') bump(map('denials'), input.tool_name);
    else if (event === 'UserPromptSubmit') bump(map('commands'), input.prompt.match(/^\/([\w:.-]+)/)[1]);
    else if (event === 'PreToolUse') {
      bump(map('tools'), input.tool_name);
      if (input.tool_name === 'Skill') bump(map('skills'), input.tool_input?.skill);
      const mcp = /^mcp__(.+?)__/.exec(input.tool_name);
      if (mcp) bump(map('mcp'), mcp[1]);
    }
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
      if (attachment.type === 'instructions') {
        const instructions = (day.instructions ||= {});
        for (const file of attachment.files || []) {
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
      try {
        fs.mkdirSync(path.dirname(entry.file), { recursive: true });
        fs.writeFileSync(entry.file, `${JSON.stringify(entry.record, null, 2)}\n`);
      } catch {}
    }
  }
}

module.exports = { HarnessRecord, KEEP_DAYS, dayOf, shownPath };
