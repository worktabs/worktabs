const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { includeFiles, parseSshConfig, readSshHosts, words } = require('../src/wsl/ssh-config');

// A fake file system: POSIX paths to file contents; folders are implied by the paths.
function fakeFs(files) {
  return {
    readFile: (file) => {
      if (!(file in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files[file];
    },
    readdir: (dir) => {
      const names = new Set();
      for (const file of Object.keys(files)) if (file.startsWith(dir + '/')) names.add(file.slice(dir.length + 1).split('/')[0]);
      if (!names.size) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return [...names];
    },
  };
}

test('words splits as OpenSSH does: "=", quotes and comments', () => {
  assert.deepEqual(words('  Host=alpha beta'), ['Host', 'alpha', 'beta']);
  assert.deepEqual(words('Include "My Configs/*.conf" other # trailing'), ['Include', 'My Configs/*.conf', 'other']);
  assert.deepEqual(words('# Host commented'), []);
  assert.deepEqual(words('\tHost\t box'), ['Host', 'box']);
});

test('parseSshConfig keeps Host and Include lines in order, any case', () => {
  const text = 'host a b\n  HostName x\nINCLUDE conf.d/*\nMatch exec "true"\nHost c\n';
  assert.deepEqual(parseSshConfig(text), [
    { kind: 'host', values: ['a', 'b'] },
    { kind: 'include', values: ['conf.d/*'] },
    { kind: 'host', values: ['c'] },
  ]);
});

test('readSshHosts lists plain aliases, lowercase and once, following Include', () => {
  const files = {
    '/home/me/.ssh/config': [
      'Include conf.d/*.conf',
      'Host build-linux *.example.org !bastion',
      '  HostName build.example.org',
      'Host Wsl-Lab wsl-lab',
      'Host *',
      '  User me',
      'Host bad@name ok_2',
      'Include ~/extra/ssh',
    ].join('\n'),
    '/home/me/.ssh/conf.d/b.conf': 'Host from-b',
    '/home/me/.ssh/conf.d/a.conf': 'Host from-a\nHost build-linux',
    '/home/me/.ssh/conf.d/c.txt': 'Host skipped',
    '/home/me/extra/ssh': 'Host extra?x extra',
  };
  const hosts = readSshHosts({ home: '/home/me', platform: 'linux', ...fakeFs(files) });
  assert.deepEqual(hosts, ['from-a', 'build-linux', 'from-b', 'wsl-lab', 'ok_2', 'extra']);
});

test('readSshHosts gives nothing without a config, and stops an Include loop', () => {
  assert.deepEqual(readSshHosts({ home: '/home/me', platform: 'linux', ...fakeFs({}) }), []);
  const loop = { '/home/me/.ssh/config': 'Host one\nInclude config' };
  assert.deepEqual(readSshHosts({ home: '/home/me', platform: 'linux', ...fakeFs(loop) }), ['one']);
});

test('includeFiles resolves ~, folders under ~/.ssh and wildcards in any part', () => {
  const { readdir } = fakeFs({ '/home/me/.ssh/hosts/a/config': '', '/home/me/.ssh/hosts/b/config': '', '/home/me/.ssh/hosts/.hidden/config': '' });
  const deps = { home: '/home/me', readdir, api: path.posix };
  assert.deepEqual(includeFiles('hosts/*/config', deps), ['/home/me/.ssh/hosts/a/config', '/home/me/.ssh/hosts/b/config']);
  assert.deepEqual(includeFiles('hosts/[ab]/config', deps), ['/home/me/.ssh/hosts/a/config', '/home/me/.ssh/hosts/b/config']);
  assert.deepEqual(includeFiles('~/other', deps), ['/home/me/other']);
  assert.deepEqual(includeFiles('/etc/ssh/x', deps), ['/etc/ssh/x']);
});

test('readSshHosts reads Windows paths under the user profile', () => {
  const seen = [];
  const hosts = readSshHosts({
    home: 'C:\\Users\\me',
    platform: 'win32',
    readFile: (file) => {
      seen.push(file);
      return file.endsWith('config') ? 'Host box\nInclude more' : 'Host more-box';
    },
    readdir: () => [],
  });
  assert.deepEqual(hosts, ['box', 'more-box']);
  assert.deepEqual(seen, ['C:\\Users\\me\\.ssh\\config', 'C:\\Users\\me\\.ssh\\more']);
});
