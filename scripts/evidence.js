// Records each check of a pull request with the content that it saw, for the readiness report. See
// docs/agents/refactoring-verification.md#keep-the-evidence.
//
//   node scripts/evidence.js run <folder> <name> -- <command> [args]   runs it and keeps its output
//   node scripts/evidence.js fails <folder> <name> -- <command> [args] the same for one that should fail
//   node scripts/evidence.js add <folder> <name> <commit> <result>     notes a check made another way
//   node scripts/evidence.js table <folder> [base]                     the table for the report
//   node scripts/evidence.js check <folder> <report.md> <pr>           compares a report with it
//
// Run it in the task worktree. <folder> is outside, because cleanup deletes that worktree.
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * `clean`: the content was the commit's own. `command`: what ran, for the reader of the report.
 * @typedef {{ name: string, result: string, ok: boolean, commit: string, tree: string, clean: boolean, command?: string[], output?: string }} Entry
 */

// Calls in a test that often behave differently on macOS.
const SYSTEM = /\bprocess\.(execPath|platform)\b|child_process|\b(spawn|execFile|fork)(Sync)?\(|\.kill\(|\b(chmod|symlink)(Sync)?\(/;
// What a comment on a public pull request must not hold.
const PRIVATE = /[\\/](?:users|home)[\\/]\w|@codex/i;
const REQUIRED_STEPS = ['deslop', 'no-comments', 'blast-radius', 'Independent verdict'];
const PLAYBOOK = path.join(__dirname, '..', '.agents', 'playbooks', 'refactoring-round.md');

/** @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
const git = (args, env = process.env) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { encoding: 'utf8', env, maxBuffer: 1 << 28 }).trimEnd();

/** The tree Git would commit now, with every change and new file, without touching the index. */
function contentNow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
  try {
    const index = path.join(dir, 'index');
    const own = git(['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    fs.copyFileSync(own, index);
    // With a later time, Git would trust a file that changed in the same second as the index.
    fs.utimesSync(index, fs.statSync(own).atime, fs.statSync(own).mtime);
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
  /** @type {Entry[]} */
  const all = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  return [...new Map(all.map((entry) => [entry.name, entry])).values()].map((entry) => {
    // A pass after a failure on the same content is worth a look, so it does not hide the failure.
    const failed = all.filter((other) => other !== entry && other.name === entry.name && other.tree === entry.tree && !other.ok).length;
    return failed ? { ...entry, result: `${entry.result}, after ${failed} without a pass` } : entry;
  });
}

/** @param {string} folder @param {Entry} entry */
function append(folder, entry) {
  // The line before may have been cut off.
  fs.appendFileSync(path.join(folder, 'evidence.jsonl'), `\n${JSON.stringify(entry)}\n`);
}

/** The outcome in a few words: the counts of `node --test` if it printed any. @param {string} output @param {number | null} code */
function outcome(output, code) {
  const count = (/** @type {string} */ name) => Number([...output.matchAll(new RegExp(`^(?:ℹ|#) ${name} (\\d+)`, 'gm'))].at(-1)?.[1] ?? NaN);
  const counts = ['pass', 'fail', 'skipped'].map((name) => [name, count(name)]);
  if (counts.some(([, n]) => Number.isNaN(n))) return code === 0 ? 'passed' : `failed (exit ${code})`;
  return counts.map(([name, n]) => `${n} ${name}`).join(', ') + (code === 0 ? '' : ` (exit ${code})`);
}

/** @param {string} folder @param {string} name @param {string[]} command @param {boolean} shouldFail */
async function run(folder, name, command, shouldFail) {
  const [commit, tree] = [git(['rev-parse', 'HEAD']), contentNow()];
  const output = `${name.replace(/[^\w.-]+/g, '-')}-${tree.slice(0, 7)}-${Date.now()}.txt`;
  let text = '';
  // npm is a script on Windows, which only a shell starts.
  const shell = process.platform === 'win32' && /^np[mx]$/.test(command[0]);
  const code = await new Promise((resolve, reject) => {
    const child = spawn(shell ? command.join(' ') : command[0], shell ? [] : command.slice(1), { shell, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => { text += part; });
    child.on('error', reject).on('close', (status) => resolve(status ?? 1));
  }).catch((error) => { text += error.message; return null; });
  fs.writeFileSync(path.join(folder, output), text);
  /** @type {Entry} */
  const entry = { name, result: outcome(text, code), ok: (code === 0) !== shouldFail, commit, tree, clean: tree === git(['rev-parse', `${commit}^{tree}`]), command, output };
  if (shouldFail && entry.ok) entry.result += ', as it should';
  // Kept as well, or an earlier pass would still stand.
  if (code === null) Object.assign(entry, { ok: false, result: 'did not start' });
  else if (contentNow() !== tree) Object.assign(entry, { ok: false, result: 'no result, because the files changed while it ran' });
  append(folder, entry);
  return entry;
}

/** @param {string} from @returns {string[] | null} the files that differ from it now, or null when it is gone */
function changed(from) {
  try {
    return git(['diff', '--name-only', '--no-renames', from, 'HEAD']).split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

/** The changed tests with new lines that can behave differently on macOS. @param {string} base */
function systemTests(base) {
  return git(['diff', '-U0', '--no-prefix', '--no-ext-diff', '--no-color', `${base}...HEAD`, '--', ':/test/']).split(/^diff --git .*$/m)
    .filter((part) => part.split('\n').some((line) => /^\+(?!\+\+)/.test(line) && SYSTEM.test(line)))
    .map((part) => (/^\+\+\+ (.+?)\t?$/m.exec(part) || [])[1]);
}

/** @param {string} folder @param {string} base */
function report(folder, base) {
  const rows = read(folder).map((entry) => ({ ...entry, since: changed(entry.tree) }));
  const cell = (/** @type {string} */ text) => text.replace(/\s+/g, ' ').replaceAll('|', '\\|');
  const names = (/** @type {string[]} */ files) => files.slice(0, 4).map((file) => `\`${file}\``).join(', ') + (files.length > 4 ? ` and ${files.length - 4} more` : '');
  const table = ['| Check | Result | Ran on | Files changed since |', '| --- | --- | --- | --- |',
    ...rows.map(({ name, result, commit, clean, since }) => {
      const files = since === null ? 'Unknown' : since.length ? names(since) : 'None';
      return `| ${cell(name)} | ${cell(result)} | ${commit.slice(0, 7)}${clean ? '' : ' and uncommitted changes'} | ${files} |`;
    })];
  const problems = rows.filter((row) => !row.ok).map((row) => `${row.name}: ${row.result}`);
  if (!rows.length) problems.push(`There is no evidence in ${folder}.`);
  const mac = rows.find((row) => row.name === 'macOS');
  const tests = systemTests(base).filter((file) => !mac?.since || mac.since.includes(file));
  if (tests.length) problems.push(`macOS: ${tests.join(', ')} can behave differently there. Run mac.yml and add its result as "macOS".`);
  // Not a problem by itself: whether a later change can alter the result is a judgment.
  const older = rows.filter((row) => row.since === null || row.since.length).map((row) => `${row.name} (${row.since?.join(', ') || 'unknown'})`);
  return { table, problems, older };
}

/** @param {string} folder @param {string} file @param {string} base @param {string} head the head of the pull request */
function check(folder, file, base, head) {
  const text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const { table, problems, older } = report(folder, base);
  const names = read(folder).map((entry) => entry.name);
  for (const step of REQUIRED_STEPS) if (!names.includes(step)) problems.push(`${step}: there is no entry of this name.`);
  if (!text.includes(table.join('\n'))) problems.push('The report does not have the table as it is now. Paste it again.');
  if (git(['rev-parse', 'HEAD']) !== head) problems.push(`The pull request is at ${head || 'no known commit'}, not at this worktree's commit.`);
  if (!text.includes(head)) problems.push(`The report does not name the full head ${head}.`);
  const form = fs.readFileSync(PLAYBOOK, 'utf8').split('```md')[1].split('```')[0];
  for (const heading of form.match(/\*\*.+?\*\*/g) || []) if (!text.includes(heading)) problems.push(`The report has no ${heading}`);
  for (const blank of form.match(/<.+?>/g) || []) if (text.includes(blank)) problems.push(`The report still has ${blank}`);
  if (git(['status', '--porcelain'])) problems.push('The worktree has uncommitted changes.');
  text.split('\n').forEach((line, i) => { if (PRIVATE.test(line)) problems.push(`Line ${i + 1} has a local path or a review request.`); });
  return { table, problems, older };
}

async function main([action, folder, ...rest]) {
  if (['run', 'fails', 'add'].includes(action) && folder) {
    const inside = path.relative(git(['rev-parse', '--show-toplevel']), path.resolve(folder));
    if (!inside.startsWith('..') && !path.isAbsolute(inside)) throw new Error('Keep the evidence outside this worktree, because cleanup deletes it.');
    fs.mkdirSync(folder, { recursive: true });
  }
  if (['run', 'fails'].includes(action) && rest[1] === '--' && rest[2]) {
    const entry = await run(folder, rest[0], rest.slice(2), action === 'fails');
    console.log(`${entry.name}: ${entry.result} (${entry.output})`);
    if (!entry.ok) process.exitCode = 1;
  } else if (action === 'add' && rest.length === 3) {
    const [name, commit, result] = rest;
    if (/^(skipped)?[\s\p{P}]*$/iu.test(result)) throw new Error('Say what the check found, or why it was skipped.');
    // A macOS run that never ends is `cancelled`, not a failure.
    const ok = name === 'macOS' ? /^success\b/i.test(result)
      : name === 'Independent verdict' ? /^PASS\b/i.test(result)
      : !/^fail(ed|ure)?\b/i.test(result);
    append(folder, { name, result, ok, commit: git(['rev-parse', '--verify', `${commit}^{commit}`]), tree: git(['rev-parse', `${commit}^{tree}`]), clean: true });
  } else if ((action === 'table' && folder) || (action === 'check' && rest.length === 2)) {
    const [file, pr] = action === 'check' ? rest : [];
    const { table, problems, older } = file
      ? check(folder, file, 'origin/main', git(['ls-remote', 'origin', `refs/pull/${pr}/head`]).split('\t')[0])
      : report(folder, rest[0] || 'origin/main');
    if (!file) console.log(table.join('\n'));
    if (older.length) console.error(`Repeat these, or say in the report why the later changes cannot alter them:\n  ${older.join('\n  ')}`);
    for (const problem of problems) console.error(`PROBLEM ${problem}`);
    if (file && problems.length) process.exitCode = 1;
  } else {
    console.error('Usage: node scripts/evidence.js run|fails|add|table|check <folder> ...');
    process.exitCode = 2;
  }
}

if (require.main === module) main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
