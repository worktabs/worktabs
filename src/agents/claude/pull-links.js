// The pull requests that Claude Code links to a session, as those it made or commented on: a
// `pr-link` record in its transcript for each. The record is not documented, so any other form of it
// is ignored.
const MARK = Buffer.from('"type":"pr-link"');
const CHUNK_BYTES = 1024 * 1024;
// The record is a few hundred bytes, so the rest of a longer line is not kept between chunks.
const LINE_BYTES = 16 * 1024;

/** @param {any[]} records the transcript's records @returns {string[]} */
function pullLinks(records) {
  return records.filter((record) => record?.type === 'pr-link' && typeof record.prUrl === 'string').map((record) => record.prUrl);
}

/** @param {Buffer} lines whole lines of a transcript */
function linkRecords(lines) {
  const records = [];
  for (let at = lines.indexOf(MARK); at >= 0; at = lines.indexOf(MARK, at)) {
    const start = lines.lastIndexOf(10, at) + 1;
    const newline = lines.indexOf(10, at);
    const end = newline < 0 ? lines.length : newline;
    at = end;
    if (end - start > LINE_BYTES) continue;
    try { records.push(JSON.parse(lines.subarray(start, end).toString('utf8'))); } catch { /* A partial or malformed record. */ }
  }
  return records;
}

/**
 * The links in the part of a transcript before `end`, oldest first. The observer reads only the end
 * of a transcript it sees for the first time, and a long session's links are mostly before that.
 * @param {(file: string, start: number, end: number) => Promise<Buffer>} range
 * @param {string} file
 * @param {number} end
 * @param {() => boolean} wanted asked before each chunk
 * @returns {Promise<string[]>}
 */
async function earlierPullLinks(range, file, end, wanted) {
  const found = [];
  let rest = Buffer.alloc(0);
  for (let start = 0; start < end && wanted(); start += CHUNK_BYTES) {
    const chunk = Buffer.concat([rest, await range(file, start, Math.min(end, start + CHUNK_BYTES))]);
    const cut = chunk.lastIndexOf(10) + 1;
    found.push(...pullLinks(linkRecords(chunk.subarray(0, cut))));
    // Copied, so that a short rest does not keep its whole chunk.
    rest = Buffer.from(chunk.subarray(Math.max(cut, chunk.length - LINE_BYTES)));
  }
  return found;
}

module.exports = { pullLinks, earlierPullLinks };
