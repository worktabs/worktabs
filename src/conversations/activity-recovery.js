// Transcript evidence can move a display clock forward. It cannot start, end
// or settle work. Keep the provider's progress and decisions independent.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { progressAt } = require('./live-activity');
const { providerOf } = require('../agents/providers');
const QUIET_MS = 60 * 1000;
const RETRY_MS = 30 * 1000;
const TAIL_BYTES = 64 * 1024;
const PER_POLL = 4;

// Use the record's own time so that repeats, backlogs and rereads after
// truncation cannot make an old event look fresh.
function observe(session, record, now) {
  const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  if (at > progressAt(session) && at <= now) session.work.observedAt = at;
}

function claudeProgress(session, id, record, now) {
  if (!session.work || !session.turnId || record?.sessionId !== id || record.promptId !== session.turnId) return;
  if (record.agentId ? !session.children?.has(record.agentId) :
    record.isSidechain || ['done', 'error'].includes(session.parentState)) return;
  if (record.type !== 'assistant' && record.type !== 'progress') return;
  observe(session, record, now);
  // A child heard from after it went quiet is active again, and shown again if dismissed (#457).
  const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  if (record.agentId && at <= now && at > (session.childSeen?.get(record.agentId) ?? session.since)) {
    (session.childSeen ??= new Map()).set(record.agentId, at);
    session.dismissedChildren?.delete(record.agentId);
  }
}

function codexProgress(session, cursor, record, now) {
  const p = record?.payload;
  if (!p || typeof p !== 'object') return;
  if (record.type === 'turn_context' || (record.type === 'event_msg' && p.type === 'task_started')) {
    cursor.turn = p.turn_id;
    return;
  }
  if (record.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(p.type)) {
    cursor.turn = null;
    return;
  }
  if ((p.turn_id || cursor.turn) !== session.turnId) return;
  if ((record.type === 'response_item' && ['message', 'function_call', 'function_call_output', 'custom_tool_call',
    'custom_tool_call_output'].includes(p.type) && (p.type !== 'message' || p.role === 'assistant')) ||
    (record.type === 'event_msg' && ['agent_message', 'exec_command_end', 'patch_apply_end'].includes(p.type))) {
    observe(session, record, now);
  }
}

function localFile(session, root) {
  const file = session.rollout;
  const id = session.threadId;
  if (!file || !path.isAbsolute(file) || !/^\d+$/.test(session.owner) || !/^[\w-]+$/.test(id)) return;
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(file)) return;
  const parts = path.relative(root, file).split(path.sep);
  if (parts.length !== 4 || !/^\d{4}$/.test(parts[0]) || !/^\d{2}$/.test(parts[1]) || !/^\d{2}$/.test(parts[2])) return;
  return parts[3].startsWith('rollout-') && parts[3].endsWith(`-${id}.jsonl`);
}

// Never discover sessions by walking a directory. Use only a live thread's
// own local rollout, and reject links out of the expected session directory.
async function statRollout(file) {
  try {
    if (await fs.promises.realpath(file) !== file) return null;
    const stat = await fs.promises.stat(file);
    return stat.isFile() ? stat : null;
  } catch { return null; }
}

class RolloutProgress {
  constructor({ stat = statRollout, homeOf = (_tabId) => undefined,
    root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions') } = {}) {
    this.homeOf = homeOf;
    this.root = root;
    this.stat = stat;
    this.cursors = new WeakMap();
    this.next = 0;
  }

  clear() {
    this.cursors = new WeakMap();
  }

  async poll(store, range) {
    const now = store.now();
    const entries = [...store.sessions];
    const reads = [];
    for (let i = 0; i < entries.length && reads.length < PER_POLL; i++) {
      const [id, session] = entries[this.next++ % entries.length];
      // Only an agent that names a rollout file for a thread can be recovered from it.
      const file = providerOf(session.provider).conversations.rolloutOf?.(session);
      if (!file || !session.turnId || !session.work || session.state !== 'working' ||
        session.ephemeral || session.archived || now - progressAt(session) < QUIET_MS) continue;
      const home = this.homeOf(session.tabId);
      if (!localFile(session, home ? path.join(home, 'sessions') : this.root)) continue;
      const work = session.work;
      let cursor = this.cursors.get(work);
      if (cursor?.file !== file) {
        cursor = { file };
        this.cursors.set(work, cursor);
      }
      if (now < cursor.retry) continue;
      cursor.retry = now + RETRY_MS;
      const current = () => store.sessions.get(id) === session && session.work === work &&
        session.rollout === file && session.state === 'working' && this.cursors.get(work) === cursor;
      reads.push(this.read(session, cursor, current, range, now));
    }
    await Promise.all(reads);
  }

  async read(session, cursor, current, range, now) {
    try {
      const stat = await this.stat(cursor.file);
      if (!current() || !stat) return;
      const reset = cursor.offset == null || stat.ino !== cursor.ino || stat.size < cursor.offset ||
        (stat.size === cursor.offset && stat.mtimeMs !== cursor.mtime);
      if (!reset && stat.size === cursor.offset) return;
      const start = Math.max(reset ? 0 : cursor.offset, stat.size - TAIL_BYTES);
      const bytes = stat.size ? await range(cursor.file, start, stat.size) : Buffer.alloc(0);
      if (!current() || bytes.length !== stat.size - start) return;
      const gap = reset || start !== cursor.offset;
      if (gap) cursor.turn = null;
      const chunk = gap || !cursor.partial ? bytes : Buffer.concat([cursor.partial, bytes]);
      const end = chunk.lastIndexOf(10) + 1;
      const skip = gap ? start > 0 : cursor.skip;
      const from = skip ? chunk.indexOf(10) + 1 : 0;
      const overflow = chunk.length - end > TAIL_BYTES;
      if (overflow) cursor.turn = null;
      cursor.skip = overflow || (skip && !end);
      cursor.partial = cursor.skip ? null : Buffer.from(chunk.subarray(end));
      cursor.ino = stat.ino;
      cursor.mtime = stat.mtimeMs;
      cursor.offset = stat.size;
      for (const line of chunk.subarray(from, end).toString('utf8').split('\n')) {
        if (!line) continue;
        try { codexProgress(session, cursor, JSON.parse(line), now); }
        catch { cursor.turn = null; }
      }
    } catch { /* Unreadable evidence leaves the live turn unchanged. */ }
  }
}

module.exports = { claudeProgress, RolloutProgress, TAIL_BYTES };
