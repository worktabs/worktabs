const assert = require('node:assert/strict');
const test = require('node:test');
const { cloneUrlKey, parseCloneUrl } = require('../src/repos/clone-url');

const pick = ({ url, host, path, owner, name, key, ssh }) => ({ url, host, path, owner, name, key, ssh });

test('parseCloneUrl takes https URLs and keeps them as typed', () => {
  assert.deepEqual(pick(parseCloneUrl(' https://github.com/octocat/Hello-World ')), {
    url: 'https://github.com/octocat/Hello-World',
    host: 'github.com',
    path: ['octocat', 'Hello-World'],
    owner: 'octocat',
    name: 'Hello-World',
    key: 'github.com/octocat/hello-world',
    ssh: false,
  });
  const git = parseCloneUrl('https://GitHub.com/Octocat/Spoon-Knife.git/');
  assert.equal(git.url, 'https://github.com/Octocat/Spoon-Knife.git');
  assert.equal(git.name, 'Spoon-Knife');
  assert.equal(git.key, 'github.com/octocat/spoon-knife');
});

test('parseCloneUrl takes the scp-like form and ssh:// over SSH', () => {
  const scp = parseCloneUrl('git@github.com:octocat/linguist.git');
  assert.equal(scp.url, 'git@github.com:octocat/linguist.git');
  assert.deepEqual([scp.host, scp.owner, scp.name, scp.ssh], ['github.com', 'octocat', 'linguist', true]);
  // A path from the root of the host keeps its leading slash; its folders are the same.
  const absolute = parseCloneUrl('git@git.example.com:/srv/git/team/project.git');
  assert.equal(absolute.url, 'git@git.example.com:/srv/git/team/project.git');
  assert.deepEqual(absolute.path, ['srv', 'git', 'team', 'project']);
  const ssh = parseCloneUrl('ssh://git@example.com:2222/grp/sub/repo.git');
  assert.equal(ssh.url, 'ssh://git@example.com:2222/grp/sub/repo.git');
  // ghq names the folder by the host without its port.
  assert.deepEqual([ssh.host, ssh.owner, ssh.name, ssh.key, ssh.ssh], ['example.com', 'grp/sub', 'repo', 'example.com/grp/sub/repo', true]);
});

test('parseCloneUrl keeps GitLab subgroups as folders, as ghq does', () => {
  const lab = parseCloneUrl('https://gitlab.com/gitlab-org/ci-cd/codequality');
  assert.deepEqual(lab.path, ['gitlab-org', 'ci-cd', 'codequality']);
  assert.equal(lab.owner, 'gitlab-org/ci-cd');
  assert.equal(lab.key, 'gitlab.com/gitlab-org/ci-cd/codequality');
});

test('parseCloneUrl clones the repository of a page on GitHub or GitLab', () => {
  assert.equal(parseCloneUrl('https://github.com/octocat/git-consortium/tree/master').url, 'https://github.com/octocat/git-consortium');
  assert.equal(parseCloneUrl('https://github.com/o/r/pull/1?x=1#top').key, 'github.com/o/r');
  assert.equal(parseCloneUrl('https://ghe.example.com/o/r/issues', { githubHosts: ['ghe.example.com'] }).url, 'https://ghe.example.com/o/r');
  // Not a GitHub host: the folders are kept.
  assert.equal(parseCloneUrl('https://ghe.example.com/o/r/issues').key, 'ghe.example.com/o/r/issues');
  assert.equal(parseCloneUrl('https://gitlab.com/g/sub/p/-/tree/main').url, 'https://gitlab.com/g/sub/p');
});

test('parseCloneUrl tells ssh.github.com repositories by github.com', () => {
  const over443 = parseCloneUrl('ssh://git@ssh.github.com:443/o/r.git');
  assert.equal(over443.host, 'ssh.github.com');
  assert.equal(over443.key, 'github.com/o/r');
});

test('parseCloneUrl refuses other forms', () => {
  for (const text of [
    'owner/repo',
    'github.com/owner/repo',
    'http://github.com/o/r',
    'git://github.com/o/r',
    'file:///C:/repos/r',
    'C:\\repos\\r',
    'C:repos/r',
    'https://github.com/onlyowner',
    'git@github.com:repo',
    'https://github.com/o/r b',
    'https://example.com/o/../r',
    'https://example.com/o/r%3Ab',
    'https://exa_mple.com/o/r',
    // Folders that would leave the root once decoded.
    'https://evil.example/o/..%2F..%2F..%2F..%2Ftmp/payload',
    'https://evil.example/o/a%2Fb',
    'https://evil.example/o/a%5Cb',
    'https://evil.example/%2e%2e/%2e%2e/r',
    'git@evil.example:o/..%2F..%2Fr',
    'git@evil.example:../../r',
    // Windows drops the dots and spaces a name ends with: '.. ' is '..' there.
    'https://evil.example/o/..%20/..%20/payload',
    'https://evil.example/o/r.',
    'https://evil.example/o/%20r',
    // An option to ghq, or to ssh as its user.
    '-oProxyCommand=calc@evil.example:o/r',
  ]) {
    assert.ok(parseCloneUrl(text).error, text);
  }
  assert.match(parseCloneUrl('').error, /Enter the URL/);
  assert.match(parseCloneUrl('https://me:token@github.com/o/r').error, /password/);
  // A user name alone is kept.
  assert.equal(parseCloneUrl('https://me@example.com/o/r').url, 'https://me@example.com/o/r');
});

test('parseCloneUrl says where the repository is, and the URL git matches settings by', () => {
  const scp = parseCloneUrl('git@github.com:o/r.git');
  assert.deepEqual([scp.matchUrl, scp.provider, scp.github], ['ssh://git@github.com/o/r.git', 'github', 'https://github.com/o/r']);
  const lab = parseCloneUrl('https://gitlab.com/g/sub/p');
  assert.deepEqual([lab.matchUrl, lab.provider, lab.github], ['https://gitlab.com/g/sub/p', 'gitlab', null]);
  assert.equal(parseCloneUrl('https://git.example.com/o/r', { githubHosts: ['git.example.com'] }).github, 'https://git.example.com/o/r');
});

test('cloneUrlKey takes an SSH host for the host it stands for', () => {
  const alias = parseCloneUrl('git@github-work:Octo/Hello.git');
  assert.equal(alias.key, 'github-work/octo/hello');
  assert.equal(cloneUrlKey(alias, 'github.com'), 'github.com/octo/hello');
  // An https URL names its host itself.
  assert.equal(cloneUrlKey(parseCloneUrl('https://example.com/o/r'), 'other.example.com'), 'example.com/o/r');
});
