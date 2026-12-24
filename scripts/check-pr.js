// Check the PR's own commits and tree, even when Actions checked out a synthetic merge.
const { execFileSync } = require('node:child_process');

const PREFIX = /^(feat|fix|perf|refactor|docs|test|build|ci|chore)(\([^)]+\))?!?: \S/;
const MANIFEST = 'helper-extension/package.json';

/**
 * @param {string} base
 * @param {string} head
 * @returns {string[]}
 */
function checkPullRequest(base, head) {
  /** @param {...string} args */
  function git(...args) {
    return execFileSync('git', args, { encoding: 'utf8' }).trimEnd();
  }

  const start = git('merge-base', base, head);
  const problems = [];
  const commits = git('log', '--no-merges', '--format=%h %s', `${base}..${head}`);
  for (const line of commits.split('\n')) {
    if (line && !PREFIX.test(line.slice(line.indexOf(' ') + 1))) {
      problems.push(`Missing Conventional Commits prefix in ${line}`);
    }
  }

  // Restrict the diff to the helper so moves out of the directory count as deletions.
  if (git('diff', '--name-only', '--no-renames', start, head, '--', 'helper-extension/')) {
    const before = JSON.parse(git('show', `${start}:${MANIFEST}`)).version;
    const after = JSON.parse(git('show', `${head}:${MANIFEST}`)).version;
    if (!after || before === after) {
      problems.push(`Bump version in ${MANIFEST} so tabs reinstall the changed helper.`);
    }
  }
  return problems;
}

if (require.main === module) {
  const problems = checkPullRequest(process.argv[2], process.argv[3]);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  }
}
