// Rebuilds a repository's harness record (harness-record.js) for the days before the app began
// recording it, from the transcripts Claude Code keeps in ~/.claude/projects/. Without it, the
// record of a repository starts empty on the day the app is updated, and a view of the harness
// has nothing to show for weeks.
//
// A transcript holds most of what the hooks would have sent: the tool calls (PreToolUse), the
// Agent calls (SubagentStart), the turns (each has a Stop hook summary), the commands typed, and
// the instruction files each session and subagent loaded. Each is fed to a HarnessRecord built in
// memory, as the hook would have been, so the counts mean the same. What the transcript does not
// keep is inferred or left out:
//
// - Why a file loaded: imports are told from the files loaded at the start by their order (the
//   files after a CLAUDE.md come from it), and a file loaded after a compaction is counted as
//   loaded again. Prompts for permission are not kept, so neither are they counted.
//
// Runs no Electron code, so the tests can load it.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { HarnessRecord, KEEP_DAYS } = require('./harness-record');
const { userHomeFor } = require('./harness-design');
const { parseWslPath } = require('../wsl/wsl');

// The lines of a transcript that can matter, found before parsing: most of a transcript is text
// and tool output, and parsing every line of a month of them would take seconds.
const WANTED = /"attachment":\{"type":"(?:instructions|nested_memory|hook_)|"subtype":"(?:stop_hook_summary|compact_boundary)"|"type":"tool_use"|<command-name>|"isMeta":true/;
const RULE = /[\\/]\.claude[\\/]rules[\\/]/;

// A folder's entries, or none when it is not there. Any other failure (a WSL distribution that
// does not answer, a folder that cannot be read) is thrown, so the rebuild fails and runs again
// at the next start rather than mark the record rebuilt without those transcripts.
async function entriesOf(dir) {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
}

// The name Claude Code gives a project's folder: its working folder (a Linux path in WSL) with
// every character other than a letter or a digit made '-'.
function projectSlug(folder) {
  const wsl = parseWslPath(folder);
  return (wsl ? wsl.path : folder).replace(/[^a-zA-Z0-9]/g, '-');
}

// Whether a session's working folder is the folder or inside it. A WSL folder is compared by
// its Linux path, which is what the session saw; a Windows one without case. A mac volume can be
// case-sensitive, so elsewhere case counts. (Project folders are matched without case only to
// find the candidates.)
function within(folder, cwd, platform = process.platform) {
  const wsl = parseWslPath(folder);
  if (wsl) return cwd === wsl.path || cwd.startsWith(`${wsl.path.replace(/\/$/, '')}/`);
  if (parseWslPath(cwd) || cwd.startsWith('/') !== folder.startsWith('/')) return false;
  const fold = (value) => (platform === 'win32' ? value.toLowerCase() : value);
  const rel = path.relative(fold(folder), fold(cwd));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The transcripts of the sessions run in the folders (a repository's worktrees), changed since
 * `since` (ms). A session started in a subfolder has a project folder of its own, whose name
 * starts with the worktree's; the session's working folder tells it from a folder whose name
 * only begins the same way (the worktree `app` and the repository `app-site`).
 * @param {string[]} folders @param {{ home: string, since: number }} options
 * @returns {Promise<string[]>}
 */
async function transcriptsOf(folders, { home, since }) {
  /** @type {Map<string, Set<string>>} */
  const slugs = new Map();
  for (const folder of folders) {
    const dir = path.join(userHomeFor(folder, home), '.claude', 'projects');
    if (!slugs.has(dir)) slugs.set(dir, new Set());
    slugs.get(dir)?.add(projectSlug(folder).toLowerCase());
  }
  const files = [];
  for (const [dir, names] of slugs) {
    const entries = await entriesOf(dir);
    for (const entry of entries) {
      const name = entry.name.toLowerCase();
      if (!entry.isDirectory() || ![...names].some((slug) => name === slug || name.startsWith(`${slug}-`))) continue;
      const inside = await entriesOf(path.join(dir, entry.name));
      for (const file of inside) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
        const full = path.join(dir, entry.name, file.name);
        // A session removed since the folder was listed is skipped.
        const stat = await fs.promises.stat(full).catch((error) => { if (error?.code === 'ENOENT') return null; throw error; });
        if (stat && stat.mtimeMs >= since) files.push(full);
      }
    }
  }
  return files.sort();
}

// The subagent transcripts of a session: <session>/subagents/agent-*.jsonl beside <session>.jsonl.
async function subagentsOf(file) {
  const dir = path.join(file.slice(0, -'.jsonl'.length), 'subagents');
  return (await entriesOf(dir)).filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => path.join(dir, entry.name)).sort();
}

/**
 * The records of a transcript that WANTED picks out, and every record while `all()` is true.
 * @param {string} file @param {() => boolean} [all]
 */
async function* records(file, all = () => false) {
  const input = fs.createReadStream(file);
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!WANTED.test(line) && !all()) continue;
      try { yield JSON.parse(line); } catch {}
    }
  } finally {
    // Closing readline leaves the file open when the reading stopped early (at `until`).
    lines.close();
    input.destroy();
  }
}

// The text of a user record's message, whether a string or a list of parts.
function messageText(record) {
  const content = record.message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('') : '';
}

/**
 * Feeds one transcript, up to `until`, to `record` as the hooks and the transcript reader would
 * have. Returns the tab the session ran in (the repository and the worktree holding its working
 * folder), or null when the session is not in any of them or began after `until`.
 * @param {InstanceType<typeof HarnessRecord>} record @param {string} file
 * @param {{ repo: string, folders: string[], until: number, clock: { now: number },
 *   tab?: { repo: string, folder: string }|null }} options  tab: given for a subagent's transcript
 */
async function feed(record, file, { repo, folders, until, clock, tab = null }) {
  const subagent = Boolean(tab);
  // The instruction files a subagent loaded before `until`, counted as SubagentStop would have.
  const subagentFiles = [];
  let compacted = false;
  let command = null;
  // The time of the record being fed, which the day it counts on comes from: none until the
  // first record that has one.
  clock.now = Number.NaN;
  // Until the session's working folder is known, every record is read: a session of plain
  // messages has none of the records picked out, and starts on the day of its first record.
  for await (const entry of records(file, () => !tab)) {
    const time = Date.parse(entry.timestamp);
    if (Number.isFinite(time)) {
      // Transcripts are in time order: the rest was recorded live.
      if (time >= until) break;
      clock.now = time;
    }
    if (!Number.isFinite(clock.now)) continue;
    if (!tab) {
      if (typeof entry.cwd !== 'string') continue;
      const folder = folders.filter((candidate) => within(candidate, entry.cwd)).sort((a, b) => b.length - a.length)[0];
      if (!folder) return null;
      tab = { repo, folder };
      record.takeHook(tab, { hook_event_name: 'SessionStart', source: 'startup' });
    }
    const hook = (input) => record.takeHook(tab, input);
    if (entry.type === 'attachment' && entry.attachment) {
      if (subagent) {
        const { attachment } = entry;
        if (attachment.type === 'instructions') subagentFiles.push(...(attachment.files || []));
        else if (attachment.type === 'nested_memory') subagentFiles.push({ path: attachment.path, type: 'Nested' });
        continue;
      }
      record.takeTranscript(tab, [entry]);
      const { attachment } = entry;
      if (attachment.type === 'instructions') {
        const files = (attachment.files || []).filter((loaded) => typeof loaded?.path === 'string');
        const root = files.find((loaded) => loaded.type === 'Project' && /CLAUDE\.md$/i.test(loaded.path));
        for (const loaded of files) {
          // Claude Code sends no InstructionsLoaded for auto memory (MEMORY.md), though the
          // transcript lists it with the other files: the live record never has it in `loads`.
          if (loaded.type === 'AutoMem') continue;
          const imported = !compacted && root && loaded !== root && loaded.type === 'Project' && !RULE.test(loaded.path);
          hook({ hook_event_name: 'InstructionsLoaded', file_path: loaded.path, memory_type: loaded.type,
            load_reason: compacted ? 'compact' : imported ? 'include' : 'session_start', parent_file_path: imported ? root.path : undefined });
        }
      } else if (attachment.type === 'nested_memory' && typeof attachment.path === 'string') {
        hook({ hook_event_name: 'InstructionsLoaded', file_path: attachment.path, memory_type: 'Project',
          load_reason: RULE.test(attachment.path) ? 'path_glob_match' : 'nested_traversal' });
      }
    } else if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      compacted = true;
    } else if (entry.type === 'system' && entry.subtype === 'stop_hook_summary') {
      if (subagent) continue;
      record.takeTranscript(tab, [entry]);
      hook({ hook_event_name: 'Stop' });
    } else if (entry.type === 'assistant' && Array.isArray(entry.message?.content)) {
      for (const part of entry.message.content) {
        if (part?.type !== 'tool_use' || typeof part.name !== 'string') continue;
        hook({ hook_event_name: 'PreToolUse', tool_name: part.name, tool_input: part.input || {} });
        if (part.name === 'Agent' || part.name === 'Task') hook({ hook_event_name: 'SubagentStart', agent_type: part.input?.subagent_type || 'general-purpose' });
      }
    } else if (entry.type === 'user' && !subagent) {
      // A command the user typed is a record naming it, followed by the prompt it expands to.
      // Built-in commands (/context, /compact) expand to nothing and do not reach the hook.
      const text = messageText(entry);
      if (entry.isMeta) {
        if (command && !text.startsWith('<local-command')) hook({ hook_event_name: 'UserPromptSubmit', prompt: `/${command}` });
        command = null;
      } else {
        command = /<command-name>\/([\w:.-]+)<\/command-name>/.exec(text)?.[1] || null;
      }
    }
  }
  // On the day of its last record before `until`.
  if (subagent && Number.isFinite(clock.now)) record.takeSubagentLoads(tab, subagentFiles);
  return tab;
}

/**
 * The days of a repository's record before `until` (ms), rebuilt from the transcripts of the
 * sessions run in its worktrees, keyed by day like the record's.
 * @param {{ repo: string, folders: string[], until: number, home: string, now?: () => number }} options
 * @returns {Promise<Record<string, any>>}
 */
async function rebuildDays({ repo, folders, until, home, now = Date.now }) {
  const since = now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  const clock = { now: Number.NaN };
  const record = new HarnessRecord({ dataDir: null, now: () => clock.now, home, schedule: () => null, cancel: () => {} });
  // Every transcript record is new to this record.
  record.since = 0;
  for (const file of await transcriptsOf(folders, { home, since })) {
    const tab = await feed(record, file, { repo, folders, until, clock });
    if (!tab) continue;
    for (const subagent of await subagentsOf(file)) await feed(record, subagent, { repo, folders, until, clock, tab });
  }
  return record.repos.get(repo)?.record.days || {};
}

module.exports = { rebuildDays, transcriptsOf, projectSlug, within };
