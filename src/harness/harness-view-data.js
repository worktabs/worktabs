// What the Harness view (src/harness-view/) is sent for a repository: its record, its design read
// from the files now, the day each of its hooks was added, the agents it counts, and the other
// repositories with a record to switch to. Runs no Electron code, so the tests can load it.
const fs = require('fs');
const path = require('path');
const { harnessAgents } = require('../agents/providers');
const { mapLimit } = require('../util');
const { readDesign } = require('./harness-design');
const { fileStat } = require('../wsl/wsl-files');

// A repository's name as the view shows it: its last two folders (owner/name under ghq).
function repoLabel(repo) {
  return repo.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
}

const pad = (n) => String(n).padStart(2, '0');
const localDay = (time) => `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;

// When a settings file last changed, through the distribution's agent for a WSL folder when one
// runs (wsl-files.js).
const settingsStat = async (/** @type {string} */ file) => ({ mtime: new Date((await fileStat(file)).mtimeMs) });

/**
 * The day each repository hook was added: the first commit that put its command in its settings
 * file, else (not committed yet) the day the file last changed. "Should have run" counts only the
 * days since.
 * @param {string} folder
 * @param {{ nodes: any[] }} design
 * @param {{ runGit: (folder: string, args: string[], timeout?: number) => Promise<string>, stat?: (file: string) => Promise<{ mtime: Date }> }} io
 */
async function hookSince(folder, design, { runGit, stat = settingsStat }) {
  const since = {};
  for (const node of design.nodes.filter((n) => n.lane === 'hooks' && n.scope !== 'user')) {
    const file = ['.claude', node.scope === 'local' ? 'settings.local.json' : 'settings.json'];
    let day = '';
    try {
      // The file holds the command as JSON writes it (quotes and backslashes escaped), and -S
      // searches the text as it is.
      const written = JSON.stringify(node.command).slice(1, -1);
      const out = await runGit(folder, ['log', '--format=%cs', '--reverse', `-S${written}`, '--', file.join('/')], 15000);
      day = out.split('\n')[0].trim();
    } catch {}
    if (!day) {
      try {
        day = localDay((await stat(path.join(folder, ...file))).mtime);
      } catch {}
    }
    if (day) since[node.id] = day;
  }
  return since;
}

/**
 * The repositories with a record, newest day first, from the records in `dataDir`.
 * @param {string} dataDir
 * @returns {Promise<{ repo: string, label: string, last: string }[]>}
 */
async function recordedRepos(dataDir) {
  const dir = path.join(dataDir, 'repos');
  const found = [];
  let ids;
  try {
    ids = await fs.promises.readdir(dir);
  } catch {
    return found;
  }
  await mapLimit(ids, 4, async (id) => {
    try {
      const record = JSON.parse(await fs.promises.readFile(path.join(dir, id, 'harness.json'), 'utf8'));
      const days = harnessAgents().flatMap(({ daysKey }) => Object.keys(record?.[daysKey] || {})).sort();
      if (typeof record?.repo === 'string' && days.length) found.push({ repo: record.repo, label: repoLabel(record.repo), last: days.at(-1) });
    } catch {}
  });
  return found.sort((a, b) => b.last.localeCompare(a.last) || a.label.localeCompare(b.label));
}

// Older versions mixed reconstructed and live Claude counts on the cutoff
// day. Filter a copy once for the whole report, leaving disk and Codex alone.
// Remove after 2027-01-14, with excludedDays in harness-view/model.js and its UI
// strings: `rebuilt` is from v0.15.0-v0.18.0, every such day is before about
// 2026-12-14, and harness.json and the views keep at most 30 days. See #485.
function reportData(record) {
  const until = Date.parse(record.rebuilt?.until);
  if (!Number.isFinite(until)) return { record, excludedDays: [] };
  const observed = { ...record, days: { ...record.days } };
  delete observed.rebuilt;
  const excludedDays = Object.keys(observed.days).filter((day) => new Date(day + 'T00:00:00').getTime() < until);
  for (const day of excludedDays) delete observed.days[day];
  return { record: observed, excludedDays };
}

/**
 * The data the view draws for `repo`. `record`: the record as the app holds it now, with the
 * counts not written yet.
 * @param {{ repo: string, folder?: string, record: any, home: string, runGit: (folder: string, args: string[], timeout?: number) => Promise<string>,
 *   stat?: (file: string) => Promise<{ mtime: Date }> }} options
 */
async function harnessViewData({ repo, folder = repo, record, home, runGit, stat }) {
  const design = await readDesign(folder, { home });
  const [since, changes] = await Promise.all([hookSince(folder, design, { runGit, stat }), harnessChanges(folder, runGit)]);
  return { repo, label: repoLabel(repo), ...reportData(record), design, hookSince: since, changes, agents: harnessAgents() };
}

// Only send commit IDs and local dates. Subjects can contain user content.
async function harnessChanges(folder, runGit) {
  try {
    const log = await runGit(folder, ['log', '-40', '--since=31.days.ago', '--format=%h %ct', '--',
      'CLAUDE.md', 'AGENTS.md', '.mcp.json', '.claude', '.agents/skills', ':(glob)**/CLAUDE.md', ':(glob)**/AGENTS.md'], 5000);
    return log.split(/\r?\n/).flatMap((line) => {
      const match = /^([a-f0-9]+) (\d{9,11})$/.exec(line);
      return match ? [{ sha: match[1], day: localDay(new Date(Number(match[2]) * 1000)) }] : [];
    });
  } catch {
    return null;
  }
}

// Include repositories with no record yet so their design can be read without opening a tab.
function harnessRepos(records, folders) {
  const repos = [...records];
  const seen = new Set(records.map(({ repo }) => path.resolve(repo)));
  for (const folder of folders) {
    if (!folder || seen.has(path.resolve(folder))) continue;
    seen.add(path.resolve(folder));
    repos.push({ repo: folder, label: repoLabel(folder) });
  }
  return repos;
}

module.exports = { harnessViewData, harnessRepos, hookSince, recordedRepos, repoLabel };
