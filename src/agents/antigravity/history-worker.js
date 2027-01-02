// Google's SQLite history is updated in place. Read generation metadata off the UI thread.
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');

// Read only selected fields of the protobuf messages in agy 1.6.7. Never decode
// the nested request or response in gen_metadata as text.
function fields(bytes, wanted) {
  let at = 0;
  function integer() {
    let value = 0;
    for (let shift = 0; shift < 70 && at < bytes.length; shift += 7) {
      const b = bytes[at++];
      value += (b & 127) * 2 ** shift;
      if (b < 128) return value;
    }
    throw new Error('Invalid integer');
  }
  const result = {};
  while (at < bytes.length) {
    const tag = integer();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (!field || ![0, 1, 2, 5].includes(wire)) throw new Error('Invalid field');
    if (wire === 0) {
      const value = integer();
      if (wanted.includes(field)) result[field] = value;
    } else {
      const length = wire === 2 ? integer() : wire === 1 ? 8 : 4;
      if (at + length > bytes.length) throw new Error('Truncated field');
      if (wire === 2 && wanted.includes(field)) result[field] = bytes.subarray(at, at + length);
      at += length;
    }
  }
  return result;
}

function workspace(uris) {
  try {
    const folders = JSON.parse(uris);
    if (Array.isArray(folders) && folders.length === 1 && typeof folders[0] === 'string') {
      const url = new URL(folders[0]);
      if (url.protocol === 'file:' && !url.host) return fileURLToPath(url);
    }
  } catch {}
  return '';
}

function generation(bytes) {
  if (!bytes) return '';
  const request = fields(bytes, [1])[1];
  if (!(request instanceof Uint8Array)) return '';
  const name = fields(request, [19])[19];
  return name instanceof Uint8Array && name.length <= 128 ? Buffer.from(name).toString() : '';
}

function step(metadata, since) {
  const data = fields(metadata, [1, 9, 20]);
  if (!(data[9] instanceof Uint8Array) || !(data[1] instanceof Uint8Array)) return null;
  const seconds = fields(data[1], [1])[1];
  if (!Number.isSafeInteger(seconds)) return null;
  const time = seconds * 1000;
  if (!Number.isSafeInteger(time) || time < since || time > Date.now() + 3600000) return null;
  const usage = fields(data[9], [2, 3, 4, 5, 11]);
  const counts = [2, 3, 4, 5].map(n => usage[n] ?? 0);
  if (!counts.some(Boolean) || counts.some(n => !Number.isSafeInteger(n) || n < 0)) return null;
  const [input, output, cacheWrite, cacheRead] = counts;
  const index = data[20] ? fields(data[20], [3])[3] ?? 0 : null;
  const response = usage[11] instanceof Uint8Array ? Buffer.from(usage[11]).toString('hex') : '';
  return { time, index, response, input, output, cacheRead, cacheWrite };
}

function readConversation(file, id, cwd, since, calls) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const model = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'gen_metadata'").get()
      ? db.prepare('SELECT data FROM gen_metadata WHERE idx = ? AND length(data) <= 8388608') : null;
    const steps = db.prepare('SELECT idx, metadata FROM steps WHERE length(metadata) <= 1048576 ORDER BY idx');
    for (const { idx, metadata } of steps.iterate()) {
      let parsed;
      try {
        parsed = step(metadata, since);
      } catch {
        continue;
      }
      if (!parsed) continue;
      const { index, response, ...usage } = parsed;
      const bytes = Number.isSafeInteger(index) ? model?.get(index)?.data : undefined;
      let name = '';
      try { name = generation(bytes); } catch {}
      calls.push({ ...usage, cwd, branch: '', model: name, key: 'antigravity:' + (response || id + ':' + idx) });
    }
  } finally {
    db.close();
  }
}

function readHome(root, since, calls, failed) {
  const summary = path.join(root, 'conversation_summaries.db');
  if (!fs.lstatSync(summary, { throwIfNoEntry: false })?.isFile()) return;
  const db = new DatabaseSync(summary, { readOnly: true });
  try {
    const rows = db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all();
    for (const { conversation_id: id, workspace_uris: uris } of rows) {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) continue;
      const file = path.join(root, 'conversations', id + '.db');
      try {
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        readConversation(file, id, workspace(uris), since, calls);
      } catch {
        failed.push(file);
      }
    }
  } finally {
    db.close();
  }
}

const calls = [];
const failed = [];
for (const folder of ['antigravity', 'antigravity-cli']) {
  const root = path.join(workerData.home, '.gemini', folder);
  try {
    readHome(root, workerData.since, calls, failed);
  } catch {
    failed.push(root);
  }
}
parentPort?.postMessage({ calls, failed });
