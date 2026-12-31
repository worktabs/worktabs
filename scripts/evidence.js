// Keeps what was checked for a pull request, and which content each check saw, so that a readiness
// report cannot name another commit than the one that was checked. See
// docs/agents/refactoring-verification.md#keep-the-evidence.
//
//   node scripts/evidence.js run <folder> <name> -- <command> [args]   runs it and keeps its output
//   node scripts/evidence.js add <folder> <name> <result>              notes a check made another way
//   node scripts/evidence.js table <folder> [base]                     the table for the report
//   node scripts/evidence.js check <folder> <report.md> [pr]           compares a report with it
//
// Run it in the task worktree. <folder> is outside it, such as .audit/issue<number> in the main one.
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** @typedef {{ name: string, result: string, ok: boolean, commit: string, tree: string, output?: string }} Entry */

// What makes a test behave differently on macOS: processes, signals, file modes and the system's name.
const SYSTEM = /\bprocess\.(execPath|platform)\b|child_process|\b(spawn|execFile|fork)(Sync)?\(|\.kill\(|\b(chmod|symlink)(Sync)?\(/;
// What a comment on a public pull request must not hold.
const PRIVATE = /[a-z]:[\\/]+users[\\/]|\/(?:users|home)\/\w|@codex/i;

/** @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
const git = (args, env = process.env) => execFileSync('git', args, { encoding: 'utf8', env, maxBuffer: 1 << 28 }).trimEnd();

/** The tree Git would commit now, with every change and new file, without touching the index. */
function contentNow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
  try {
    const index = path.join(dir, 'index');
    fs.copyFileSync(git(['rev-parse', '--path-format=absolute', '--git-path', 'index']), index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    git(['add', '-A', ':/'], env);
    return git(['write-tree'], env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {string} folder @returns {Entry[]} the last entry of each name, in the order they first came */
function read(folder) {
  const file = path.join(folder, 'evidence.jsonl');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  return [...new Map(lines.map((line) => JSON.parse(line)).map((entry) => [entry.name, entry])).values()];
}

/** @param {string} folder @param {Entry} entry */
function append(folder, entry) {
  fs.mkdirSync(folder, { recursive: true });
  fs.appendFileSync(path.join(folder, 'evidence.jsonl'), `${JSON.stringify(entry)}\n`);
}

/** The outcome in a few words: the counts of `node --test` if it printed any. @param {string} output @param {number} code */
function outcome(output, code) {
  const count = (/** @type {string} */ name) => Number([...output.matchAll(new RegExp(`^(?:ℹ|#) ${name} (\\d+)`, 'gm'))].at(-1)?.[1] ?? NaN);
  const counts = ['pass', 'fail', 'skipped'].map((name) => /** @type {[string, number]} */ ([name, count(name)]));
  if (counts.some(([, n]) => Number.isNaN(n))) return code === 0 ? 'passed' : `failed (exit ${code})`;
  return counts.map(([name, n]) => `${n} ${name}`).join(', ') + (code === 0 ? '' : ` (exit ${code})`);
}

/** @param {string} folder @param {string} name @param {string[]} command */
async function run(folder, name, [command, ...args]) {
  const [commit, tree] = [git(['rev-parse', 'HEAD']), contentNow()];
  fs.mkdirSync(folder, { recursive: true });
  const output = `${name.replace(/[^\w.-]+/g, '-')}-${tree.slice(0, 7)}-${Date.now()}.txt`;
  let text = '';
  // npm is a script on Windows, which only a shell starts.
  const child = process.platform === 'win32' && /^np[mx]$/.test(command)
    ? spawn([command, ...args].join(' '), { shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => { text += part; });
  const code = await new Promise((resolve, reject) => child.on('error', reject).on('close', (status) => resolve(status ?? 1)));
  fs.writeFileSync(path.join(folder, output), text);
  if (contentNow() !== tree) throw new Error('The files changed while it ran, so the result belongs to no content. Run it again.');
  const entry = { name, result: outcome(text, code), ok: code === 0, commit, tree, output };
  append(folder, entry);
  return entry;
}

/** @param {string} from @param {string} [to] @returns {string[] | null} the files that differ, or null when `from` is gone */
function changed(from, to = 'HEAD') {
  try {
    return git(['diff', '--name-only', '--no-renames', from, to]).split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

/** The changed tests with new lines that can behave differently on macOS. @param {string} base */
function systemTests(base) {
  const files = (changed(git(['merge-base', base, 'HEAD'])) || []).filter((file) => file.startsWith('test/'));
  return files.filter((file) => git(['diff', '-U0', `${base}...HEAD`, '--', file]).split('\n')
    .some((line) => /^\+(?!\+\+)/.test(line) && SYSTEM.test(line)));
}

/** @param {string} folder @param {string} base */
function report(folder, base) {
  const rows = read(folder).map((entry) => ({ ...entry, since: changed(entry.tree) }));
  const cell = (/** @type {string} */ text) => text.replace(/\s+/g, ' ').replaceAll('|', '\\|');
  const names = (/** @type {string[]} */ files) => files.slice(0, 4).map((file) => `\`${file}\``).join(', ') + (files.length > 4 ? ` and ${files.length - 4} more` : '');
  const table = ['| Check | Result | Ran on | Files changed since |', '| --- | --- | --- | --- |',
    ...rows.map(({ name, result, commit, tree, since }) => {
      const exact = changed(tree, commit)?.length === 0;
      const files = since === null ? 'Unknown' : since.length ? names(since) : 'None';
      return `| ${cell(name)} | ${cell(result)} | ${commit.slice(0, 7)}${exact ? '' : ' and uncommitted changes'} | ${files} |`;
    })];
  const problems = rows.filter((row) => !row.ok).map((row) => `${row.name}: ${row.result}`);
  const tests = systemTests(base);
  if (tests.length && !rows.some((row) => row.name === 'macOS' && row.since?.length === 0)) {
    problems.push(`macOS: ${names(tests)} can behave differently there. Run mac.yml on this head and add the result as "macOS".`);
  }
  // Not a problem by itself: whether a later change can alter the result is a judgment.
  const older = rows.filter((row) => row.since === null || row.since.length).map((row) => row.name);
  return { table, problems, older };
}

/** @param {string} folder @param {string} file @param {string} base @param {string} head the head of the pull request */
function check(folder, file, base, head) {
  const text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const { table, problems, older } = report(folder, base);
  if (!text.includes(table.join('\n'))) problems.push('The report does not have the table as it is now. Paste it again.');
  if (git(['rev-parse', 'HEAD']) !== head) problems.push(`The pull request is at ${head}, not at this worktree's commit.`);
  if (!text.includes(head)) problems.push(`The report does not name the full head ${head}.`);
  if (git(['status', '--porcelain'])) problems.push('The worktree has uncommitted changes.');
  text.split('\n').forEach((line, i) => { if (PRIVATE.test(line)) problems.push(`Line ${i + 1} has a local path or a review request.`); });
  return { table, problems, older };
}

async function main([action, folder, ...rest]) {
  if (action === 'run' && rest[1] === '--' && rest[2]) {
    const entry = await run(folder, rest[0], rest.slice(2));
    console.log(`${entry.name}: ${entry.result} (${entry.output})`);
    if (!entry.ok) process.exitCode = 1;
  } else if (action === 'add' && rest.length === 2) {
    append(folder, { name: rest[0], result: rest[1], ok: true, commit: git(['rev-parse', 'HEAD']), tree: contentNow() });
  } else if ((action === 'table' && folder) || (action === 'check' && rest.length)) {
    const [file, pr] = action === 'check' ? rest : [];
    const base = (action === 'table' && rest[0]) || 'origin/main';
    const head = pr ? execFileSync('gh', ['pr', 'view', pr, '--json', 'headRefOid', '-q', '.headRefOid'], { encoding: 'utf8' }).trim() : git(['rev-parse', 'HEAD']);
    const { table, problems, older } = file ? check(folder, file, base, head) : report(folder, base);
    if (!file) console.log(table.join('\n'));
    if (older.length) console.error(`Repeat these, or say in the report why the later changes cannot alter them: ${older.join(', ')}`);
    for (const problem of problems) console.error(`PROBLEM ${problem}`);
    if (file && problems.length) process.exitCode = 1;
  } else {
    console.error('Usage: node scripts/evidence.js run|add|table|check <folder> ...');
    process.exitCode = 2;
  }
}

if (require.main === module) main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
