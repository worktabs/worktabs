// SSH hosts are opt-in. A cached tab, a path from a hook, or a repository
// name must never be enough to start a connection to a new host.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { t } = require('../i18n');

const ALIAS = /^[a-z0-9][a-z0-9._-]*$/i;
const hosts = new Set();

function sshHost(name) {
  if (typeof name !== 'string' || !/^ssh:/i.test(name)) return null;
  const alias = name.slice(4);
  if (!ALIAS.test(alias)) throw new Error(t('Invalid SSH host name'));
  return alias.toLowerCase();
}

// Store the Linux path literally, including spaces and #. Never translate
// /mnt/c into a local drive, even for a WSL server on this machine.
function checkedPath(host, folder) {
  if (typeof host !== 'string' || !ALIAS.test(host) || !folder.startsWith('/') || /[\\\x00-\x1f]/.test(folder)) {
    throw new Error(t('Invalid SSH folder'));
  }
  return path.posix.normalize(folder).replace(/(.)\/$/, '$1');
}

function sshPath(host, folder) {
  return 'ssh://' + host.toLowerCase() + checkedPath(host, folder);
}

function parseSshPath(folder) {
  if (typeof folder !== 'string' || !/^ssh:/i.test(folder)) return null;
  const match = /^ssh:\/\/([^/]+)(\/.*)$/i.exec(folder);
  if (!match) throw new Error(t('Use ssh://host/absolute/path for an SSH repository.'));
  const [, host, remote] = match;
  return { distro: 'ssh:' + host.toLowerCase(), path: checkedPath(host, remote) };
}

function configureSsh({ repos, repoSources }) {
  hosts.clear();
  // The catalog reports invalid entries individually. One typo must not
  // prevent the app from starting or block the other configured hosts.
  for (const source of repoSources) {
    if (typeof source === 'string' && /^ssh:/i.test(source) && ALIAS.test(source.slice(4))) hosts.add(source.slice(4).toLowerCase());
  }
  for (const repo of repos) {
    try {
      const remote = parseSshPath(repo);
      if (remote) hosts.add(sshHost(remote.distro));
    } catch { /* Invalid paths do not authorize SSH. */ }
  }
}

function configuredFolder(folder) {
  try {
    const remote = parseSshPath(folder);
    return !remote || hosts.has(sshHost(remote.distro));
  } catch { return false; }
}

function sshOptions(host) {
  if (!hosts.has(host)) throw new Error(t('SSH host {host} is not configured.', { host }));
  return ['-T', '-a', '-x', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
}

// Restrict the SSH subtree before the first upload, including profiles
// created by older builds. Leave the direct WSL tree and project files alone.
// Never follow links out of a profile or chmod a file shared by hard link.
async function prepareSshState(wsl, base) {
  const script = `umask 077
root=$(dirname "$1")
for dir in "$root" "$1" "$1/instances"; do
  test ! -L "$dir"
  mkdir -p "$dir"
  chmod 700 "$dir"
done
find "$1" -maxdepth 1 -type f -links 1 -perm /077 -exec chmod go-rwx {} +
find "$1/instances" -type d -perm /077 -exec chmod go-rwx {} + -o -type f -links 1 -perm /077 -exec chmod go-rwx {} +`;
  await wsl.execDirect('sh', ['-ec', script, 'sh', base], { timeout: 60000 });
}

// Wait for a remote acknowledgement before probing the HTTP endpoint. In
// particular, a failed bind must never send a tab cookie to an unrelated port.
function forward(host, port, socket, lost, launch = spawn) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t('Invalid SSH server port'));
  if (typeof socket !== 'string' || !/^\/tmp\/worktabs-[a-zA-Z0-9]{6}\/[a-f0-9]{32}\.sock$/.test(socket)) {
    throw new Error(t('Invalid SSH editor socket'));
  }
  const args = [...sshOptions(host), '-o', 'ExitOnForwardFailure=yes',
    '-L', '127.0.0.1:' + port + ':' + socket, '--', host,
    'echo WORKTABS_READY; exec cat >/dev/null'];
  const child = launch('ssh', args, { windowsHide: true, stdio: 'pipe' });
  child.stdin.on('error', () => {});
  let closed = false;
  let ready = false;
  let output = '';
  let error = '';
  const stop = () => {
    closed = true;
    child.stdin.end();
    child.kill();
  };
  const started = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error(t('SSH port forwarding timed out.')));
    }, 20000);
    child.stderr.on('data', (data) => { error = (error + data).slice(-2048); });
    child.stdout.on('data', (data) => {
      output = (output + data).slice(-1024);
      if (closed || ready || !output.includes('WORKTABS_READY\n')) return;
      ready = true;
      clearTimeout(timer);
      resolve(true);
    });
    function ended(reason) {
      clearTimeout(timer);
      if (!ready) reject(new Error(t('SSH port forwarding failed: {reason}', { reason: error.trim() || reason })));
      else if (!closed) lost();
      closed = true;
    }
    child.once('error', (err) => ended(err.message));
    child.once('close', (code) => ended(String(code)));
  });
  return { started, stop };
}

module.exports = { prepareSshState, configureSsh, configuredFolder, parseSshPath, sshPath, sshHost, sshOptions, forward };
